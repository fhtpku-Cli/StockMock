import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { definitions } from "../routes.ts";

test("真实 SQLite 账本的维护、导入回滚、行号、鉴权和恢复", async (t) => {
  const keys = Object.fromEntries(
    ["PAPER_PASSWORD", "STOCKMOCK_MAINTENANCE_KEY", "STOCKMOCK_BACKUP_KEY", "STOCKMOCK_IMPORT_KEY"].map(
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
    modules: true,
    script: 'export default {fetch(r,e){return e.LEDGER.getByName("test-account").fetch(r);}}',
    durableObjects: { LEDGER: { className: "Ledger", scriptName: "ledger", useSQLite: true } },
  };
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      workers: [gateway, ledger].map((w) => ({ ...w, compatibilityDate: "2026-11-01" })),
    }),
  );
  t.after(() => runtime.dispose());

  let cookie = "";
  async function request(method, path, status, body, key) {
    const headers = { "Content-Type": "application/json", "CF-Connecting-IP": "127.0.0.1", cookie };
    if (key) headers.Authorization = "Bearer " + keys[key];
    const response = await runtime.dispatchFetch("https://account.test" + path, { method, headers, body });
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
  const seed = await load();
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

  const protectedRoutes = definitions.filter(([, path]) => !path.startsWith("/api/auth/"));
  assert.equal(protectedRoutes.length, 64);
  for (const [method, template] of protectedRoutes) {
    const path = template.replace(/\{[^}]+\}/g, "00000000-0000-4000-8000-000000000001");
    await request(method, path, 401);
  }
  const credentials = JSON.stringify({ password: keys.PAPER_PASSWORD });
  await request("POST", "/api/auth/login", 200, credentials);
  assert.equal(JSON.parse(await request("GET", "/api/auth/session", 200)).authenticated, true);
  await request("GET", "/api/orders", 200);
  await mode("enable");
  await request("POST", "/api/journal", 503, JSON.stringify({ text: "维护中" }));
  await request("GET", "/api/rounds", 200);
  await request("POST", "/api/auth/logout", 200);
  assert.equal(JSON.parse(await request("GET", "/api/auth/session", 200)).authenticated, false);
  for (let i = 0; i < 10; i++)
    await request("POST", "/api/auth/login", 401, JSON.stringify({ password: "incorrect" }));
  await request("POST", "/api/auth/login", 429, credentials);
});
