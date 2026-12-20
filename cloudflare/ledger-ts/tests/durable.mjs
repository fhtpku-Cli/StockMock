import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { definitions } from "../routes.ts";

test("真实 SQLite 账本的维护、导入回滚、行号、鉴权和恢复", async (t) => {
  const keys = Object.fromEntries(
    ["PAPER_PASSWORD", "STOCKMOCK_MAINTENANCE_KEY", "STOCKMOCK_BACKUP_KEY", "STOCKMOCK_IMPORT_KEY", "STOCKMOCK_SUMMARY_KEY"].map(
      (name) => [name, randomBytes(24).toString("hex")],
    ),
  );
  const entryPoint = fileURLToPath(new URL("../index.ts", import.meta.url));
  const bundle = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    external: ["cloudflare:workers"],
    write: false,
    target: "es2023",
  });
  const ledger = {
    name: "ledger",
    modules: true,
    script: bundle.outputFiles[0].text,
    bindings: { ...keys, DAILY_BACKUP: "off" },
    durableObjects: { LEDGER: { className: "Ledger", useSQLite: true } },
  };
  const gateway = {
    name: "gateway",
    modules: [
      { type: "ESModule", path: "gateway.mjs", contents: `
        import entry from "./entry.mjs";
        export default { fetch(request, env) {
          const copy = new Request(request);
          copy.headers.set("Host", new URL(request.url).host);
          return entry.fetch(copy, env);
        } };
      ` },
      { type: "ESModule", path: "entry.mjs", contents: await readFile(new URL("../../entry/index.mjs", import.meta.url), "utf8") },
    ],
    bindings: { PUBLIC_ORIGIN: "https://account.test" },
    durableObjects: { LEDGER: { className: "Ledger", scriptName: "ledger", useSQLite: true } },
  };
  const options = (bindings) => convertV4MiniflareOptions({
    workers: [gateway, { ...ledger, bindings }].map((w) => ({ ...w, compatibilityDate: "2026-11-01" })),
  });
  const runtime = new Miniflare(options(ledger.bindings));
  t.after(() => runtime.dispose());

  const entry = await runtime.getWorker("gateway");
  let cookie = "";
  async function request(method, path, status, body, key) {
    const headers = { "Content-Type": "application/json", "CF-Connecting-IP": "127.0.0.1", cookie };
    if (key) headers.Authorization = "Bearer " + keys[key];
    const response = await entry.fetch("https://account.test" + path, { method, headers, body });
    assert.equal(response.status, status, method + " " + path);
    if (response.headers.has("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
    return response.text();
  }
  const load = () => request("GET", "/_maintenance/export", 200, undefined, "STOCKMOCK_BACKUP_KEY");
  const restore = (data, status) =>
    request("POST", "/_maintenance/import", status, data, "STOCKMOCK_IMPORT_KEY");
  const mode = (action) =>
    request("POST", "/_maintenance/" + action, 200, undefined, "STOCKMOCK_MAINTENANCE_KEY");
  const tables = (payload) => payload.trimEnd().split("\n").slice(1);
  const heartbeat = async () => JSON.parse(await request("GET", "/api/heartbeat", 200));
  assert.deepEqual(await heartbeat(), {
    status: "maintenance", heartbeat_age_seconds: null, backup_status: "off", gap_count_7d: 0,
  });
  const seed = await load();
  const summaryKey = "STOCKMOCK_SUMMARY_KEY";
  assert.deepEqual(JSON.parse(await request("GET", "/api/summary", 503, undefined, summaryKey)), {
    error: "maintenance_mode",
  });
  assert.equal(tables(seed).length, 12);
  const lines = seed.trimEnd().split("\n");
  const broken = lines.with(-1, "{}").join("\n");
  await restore(broken, 422);
  assert.deepEqual(tables(await load()), tables(seed));
  const rounds = JSON.parse(lines[1]);
  assert.equal(rounds.table, "rounds");
  assert.equal(rounds.rows.length, 1);
  lines[1] = lines[1].replace('"rows":[[1,', '"rows":[[9223372036854775807,');
  assert.notEqual(lines[1], JSON.stringify(rounds));
  const migrated = lines.join("\n") + "\n";
  await restore(migrated, 200);
  assert.deepEqual(tables(await load()), tables(migrated));
  await restore(migrated, 409);
  await mode("disable");
  assert.deepEqual(await heartbeat(), {
    status: "stale", heartbeat_age_seconds: null, backup_status: "off", gap_count_7d: 0,
  });

  const protectedRoutes = definitions.filter(([, path]) => !path.startsWith("/api/auth/"));
  assert.equal(protectedRoutes.length, 64);
  const namespace = await runtime.getDurableObjectNamespace("LEDGER", "gateway");
  const account = namespace.get(namespace.idFromName("account"));
  for (const [method, template] of protectedRoutes) {
    const path = template.replace(/\{[^}]+\}/g, "00000000-0000-4000-8000-000000000001");
    await request(method, path, 401);
    const direct = await account.fetch("https://account.test" + path, { method });
    assert.equal(direct.status, 401, method + " " + path);
    await direct.body?.cancel();
  }
  const before = await load();
  const unauthorized = async (key) => {
    assert.deepEqual(JSON.parse(await request("GET", "/api/summary", 401, undefined, key)), {
      error: "unauthorized",
    });
  };
  await unauthorized();
  for (const key of ["PAPER_PASSWORD", "STOCKMOCK_MAINTENANCE_KEY", "STOCKMOCK_BACKUP_KEY", "STOCKMOCK_IMPORT_KEY"])
    await unauthorized(key);
  const credentials = JSON.stringify({ password: keys.PAPER_PASSWORD });
  await request("POST", "/api/auth/login", 200, credentials);
  assert.equal(JSON.parse(await request("GET", "/api/auth/session", 200)).authenticated, true);
  await request("GET", "/api/orders", 200);
  await unauthorized();
  const wrong = randomBytes(32).toString("hex");
  async function probe(token, ip, status, retry) {
    const response = await entry.fetch("https://account.test/api/summary", {
      headers: { Authorization: "Bearer " + token, "CF-Connecting-IP": ip, Accept: "application/json" },
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Retry-After"), retry);
    const body = await response.json();
    if (status === 429) assert.deepEqual(body, { error: "summary_rate_limited" });
    if (status === 401) assert.deepEqual(body, { error: "unauthorized" });
    return body;
  }
  for (let i = 0; i < 10; i++) await probe(wrong, "192.0.2.1", 401, null);
  await probe(wrong, "192.0.2.1", 429, "300");
  const result = await probe(keys[summaryKey], "192.0.2.1", 200, null);
  assert.deepEqual(Object.keys(result).sort(), [
    "as_of", "currency", "daily_change_cny", "daily_change_pct", "daily_change_since", "market_status",
    "pnl_cny", "pnl_pct", "position_count", "sampled_at", "total_assets_cny", "valuation_status",
  ]);
  assert.equal(result.valuation_status, "complete");
  assert.equal(result.position_count, 0);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /paper_|stockmock_|password|cookie|round_id|composition|symbol|warnings|issues/i);
  assert.equal(Object.values(keys).some((value) => serialized.includes(value)), false);
  for (let i = 1; i < 30; i++) await probe(keys[summaryKey], "192.0.2.1", 200, null);
  await probe(keys[summaryKey], "192.0.2.1", 429, "60");
  await probe(keys[summaryKey], "192.0.2.2", 200, null);
  const after = await load();
  assert.equal(JSON.parse(after.split("\n")[0]).version, 1);
  assert.deepEqual(tables(after), tables(before));
  assert.deepEqual(JSON.parse(await request("GET", "/api/health", 200)).backup, { last_date: null, status: "off" });
  await mode("enable");
  await request("POST", "/api/journal", 503, JSON.stringify({ text: "维护中" }));
  await request("GET", "/api/rounds", 200);
  await request("POST", "/api/auth/logout", 200);
  assert.equal(JSON.parse(await request("GET", "/api/auth/session", 200)).authenticated, false);
  for (let i = 0; i < 10; i++)
    await request("POST", "/api/auth/login", 401, JSON.stringify({ password: "incorrect" }));
  await request("POST", "/api/auth/login", 429, credentials);
  await mode("disable");
  for (const invalid of [undefined, wrong.slice(0, 31), wrong + " invalid", keys.PAPER_PASSWORD]) {
    const bindings = { ...ledger.bindings, [summaryKey]: invalid };
    if (invalid === undefined) delete bindings[summaryKey];
    await runtime.setOptions(options(bindings));
    const gatewayWorker = await runtime.getWorker("gateway");
    for (let i = 0; i < 15; i++) {
      const response = await gatewayWorker.fetch("https://account.test/api/summary", {
        headers: { Authorization: "Bearer " + (invalid ?? wrong), "CF-Connecting-IP": "192.0.2.9" },
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "unauthorized" });
    }
  }
  await runtime.setOptions(options(ledger.bindings));
  const restored = await runtime.getWorker("gateway");
  for (let i = 1; i <= 11; i++) {
    const response = await restored.fetch("https://account.test/api/summary", {
      headers: { Authorization: "Bearer " + wrong, "CF-Connecting-IP": "192.0.2.9" },
    });
    assert.equal(response.status, i <= 10 ? 401 : 429);
    await response.body?.cancel();
  }
});

test("摘要读取异常只记录事件和类型，不向入口抛出账本内容", async (t) => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
        import { Ledger } from "./index.ts";
        export class TestLedger extends Ledger {
          async exercise() {
            const sql = this.ctx.storage.sql;
            sql.exec("INSERT INTO cloud_settings VALUES('mode','active')");
            sql.exec("UPDATE rounds SET data='private malformed data' WHERE active=1");
            const logs = [], original = console.error;
            console.error = (...args) => logs.push(args);
            try {
              const result = await this.summary("Bearer " + this.env.STOCKMOCK_SUMMARY_KEY, "192.0.2.1");
              return { result, logs };
            } finally {
              console.error = original;
            }
          }
        }
        export default { async fetch(r, env) {
          return Response.json(await env.LEDGER.getByName("local").exercise());
        } };
      `,
    },
    bundle: true, format: "esm", external: ["cloudflare:workers"], write: false, target: "es2023",
  });
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-11-01",
    bindings: { STOCKMOCK_SUMMARY_KEY: randomBytes(32).toString("hex") },
    durableObjects: { LEDGER: { className: "TestLedger", useSQLite: true } },
  }));
  t.after(() => runtime.dispose());
  const response = await runtime.dispatchFetch("https://account.test/");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    result: { error: "valuation_busy" },
    logs: [[JSON.stringify({ event: "summary_failed", error_type: "SyntaxError" })]],
  });
});

test("备份失败保留一分钟闹钟并记录时间，下一轮成功后清除，日志只含错误类型", async (t) => {
  // 在独立 workerd 中控制时钟和存储桶，执行原闹钟并从 SQLite 回读结果。
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
        import { Ledger } from "./index.ts";
        export class TestLedger extends Ledger {
          constructor(ctx, env) {
            let attempts = 0;
            super(ctx, { ...env, BACKUPS: { async put(key, data) {
              if (++attempts === 1) throw new TypeError("TEST999 12345.67");
              return env.BUCKET.put(key, data);
            } } });
          }
          async exercise() {
            const sql = this.ctx.storage.sql;
            sql.exec("INSERT INTO cloud_settings VALUES('mode','active')");
            const logs = [];
            const original = console.error, clock = Date.now;
            let now = Date.parse("2099-01-01T20:00:00Z");
            Date.now = () => now;
            console.error = (...args) => logs.push(args);
            const results = [];
            try {
              for (let i = 0; i < 2; i++) {
                await this.alarm();
                results.push({
                  delay: (await this.ctx.storage.getAlarm()) - now,
                  settings: Object.fromEntries(sql.exec("SELECT name,value FROM cloud_settings WHERE name LIKE 'backup_%'").raw()),
                  heartbeat: sql.exec("SELECT COUNT(*) AS n FROM worker_heartbeat").one().n,
                });
                now += 60000;
              }
              return { results, logs };
            } finally {
              console.error = original;
              Date.now = clock;
            }
          }
        }
        export default { async fetch(r, env) {
          return Response.json(await env.LEDGER.getByName("local").exercise());
        } };
      `,
    },
    bundle: true, format: "esm", external: ["cloudflare:workers"], write: false, target: "es2023",
  });
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-11-01",
    durableObjects: { LEDGER: { className: "TestLedger", useSQLite: true } },
    r2Buckets: ["BUCKET"],
  }));
  t.after(() => runtime.dispose());
  const response = await runtime.dispatchFetch("https://account.test/");
  assert.equal(response.status, 200, response.ok ? undefined : await response.text());
  const { results, logs } = await response.json();
  assert.deepEqual(results, [
    { delay: 60000, settings: { backup_failed_at: "2099-01-01T20:00:00.000Z" }, heartbeat: 1 },
    { delay: 60000, settings: { backup_day: "2099-01-02" }, heartbeat: 1 },
  ]);
  assert.deepEqual(logs, [[JSON.stringify({ event: "backup_failed", error_type: "TypeError" })]]);
  const bucket = await runtime.getR2Bucket("BUCKET");
  assert.ok(await bucket.head("ledger/2099-01-02.jsonl"));
});
