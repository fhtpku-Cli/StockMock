const fs = require("fs"),
  path = require("path"),
  readline = require("readline"),
  assert = require("assert/strict");
const pkg = path.resolve(__dirname, "../../cloudflare/ledger-ts");
const { buildSync } = require(pkg + "/node_modules/esbuild"),
  { Miniflare, convertV4MiniflareOptions } = require(pkg + "/node_modules/miniflare");
const output = fs.realpathSync(process.env.ROUTE_EVIDENCE);
const source = buildSync({
  entryPoints: [__dirname + "/routes.ts"],
  format: "esm",
  bundle: true,
  external: ["cloudflare:workers"],
  write: false,
}).outputFiles[0].text;
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: "probe",
    modules: true,
    script: source,
    durableObjects: { BOOK: { className: "Check", useSQLite: true } },
    bindings: { PAPER_PASSWORD: "only-synthetic-compare", DAILY_BACKUP: "off" },
    compatibilityDate: "2026-11-01",
  }),
);
function canon(v, stock, ids, k) {
  if (Array.isArray(v)) return v.map((x) => canon(x, stock, ids, k));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canon(x, stock, ids, k)]),
    );
  if (typeof v !== "string") return v;
  if (k === "note" && v.startsWith("调整 ")) {
    // 流水审计说明引用刚生成的同一个调整编号。关联必须与前面的单独 ID 字段一致。
    return v.replace(/^调整 ([0-9a-f-]{36}) /, (original, id) =>
      !stock.has(id) && ids.has(id) ? "调整 [新编号" + ids.get(id) + "] " : original,
    );
  }
  if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(v) && !stock.has(v)) {
    if (!ids.has(v)) ids.set(v, ids.size);
    return { newId: ids.get(v) };
  }
  if (/^\d{4}-\d\d-\d\dT/.test(v) && !["note", "text", "reason"].includes(k)) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms))
      return {
        utcMicros: ms * 1000 + Number((v.match(/\.(\d+)/) || ["", ""])[1].padEnd(6, "0").slice(3, 6)),
      };
  }
  return v;
}
function object(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
function tables(raw) {
  return raw
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line))
    .map((t) => ({
      ...t,
      rows: t.rows.map((row) => row.map((x) => (typeof x === "string" && /^[{[]/.test(x) ? object(x) : x))),
    }));
}
(async () => {
  const name = process.argv[2] ?? "native",
    out = fs.createWriteStream(output + "/" + name + "-result.jsonl");
  let n = 0,
    match = 0,
    hostPolicy = 0;
  try {
    for await (const line of readline.createInterface({
      input: fs.createReadStream(output + "/" + name + ".jsonl"),
    })) {
      const { final, response, status, test, ...input } = JSON.parse(line);
      n++;
      input.archivedOnly = !tables(input.seed)
        .find((t) => t.table === "rounds")
        .rows.some((r) => r[2] === 1);
      let actual;
      const diff = {},
        report = { n, test, method: input.method, route: input.route, status };
      try {
        const r = await mf.dispatchFetch("https://isolated.test/", {
          method: "POST",
          body: JSON.stringify(input),
        });
        if (r.status !== 200) throw Error("workerd 错误 " + r.status + " " + (await r.text()).slice(0, 160));
        actual = await r.json();
        const stock = new Set(
            JSON.stringify([
              input.seed,
              input.body,
              input.path,
              input.transactions,
              input.tape.map((e) => e.boundary),
            ]).match(/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/gi),
          ),
          x = new Map(),
          y = new Map();
        const a = canon({ response: object(actual.response), tables: tables(actual.final) }, stock, x),
          b = canon({ response: object(response), tables: tables(final) }, stock, y);
        for (const [field, left, right] of [
          ["status", actual.status, status],
          ["response", a.response, b.response],
          ["ledger", a.tables, b.tables],
          ["tape", actual.remaining, []],
        ]) {
          try {
            assert.deepEqual(left, right);
          } catch (e) {
            diff[field] = String(e).slice(0, 1000);
          }
        }
      } catch (e) {
        diff.runtime = String(e);
      }
      if (Object.keys(diff).length) {
        report.diff = diff;
        if (actual) report.actual = actual.response;
        if (
          input.rejectedHost &&
          status === 400 &&
          response === "Invalid host header" &&
          actual?.status === 403 &&
          object(actual.response)?.detail?.code === "host_rejected" &&
          Object.keys(diff).every((k) => k === "status" || k === "response")
        ) {
          hostPolicy++;
          report.platformDifference = true;
        }
      } else match++;
      out.write(JSON.stringify(report) + "\n");
    }
    console.log(
      JSON.stringify({ requests: n, matched: match, hostPolicy, unexpected: n - match - hostPolicy }),
    );
    if (!n || n !== match + hostPolicy) process.exitCode = 1;
  } finally {
    await mf.dispose();
    out.end();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
