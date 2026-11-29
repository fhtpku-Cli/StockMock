import { schema, tableNames, type TableName } from "./schema";
import type { LedgerConnection, LedgerStore } from "./store";

type LedgerCell = string | number | bigint | null;
type CopiedRow = LedgerCell[];

function invalid(message: string): never {
  throw new TypeError(message);
}

function readIntegers(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, ctx?: { source?: string }) => {
    if (typeof value !== "number") return value;
    const source = ctx?.source;
    if (!source || !/^-?(?:0|[1-9]\d*)$/.test(source)) invalid("账本整数格式不符");
    if (Number.isSafeInteger(value)) return value;
    const n = BigInt(source);
    if (n < -(1n << 63n) || n >= 1n << 63n) invalid("整数超出 SQLite 范围");
    return n;
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isTable(value: unknown): value is TableName {
  return typeof value === "string" && Object.hasOwn(schema, value);
}
function quoted(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}
function metadata(conn: LedgerConnection, name: TableName) {
  const result = conn.all<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
    name,
  );
  if (!result.length) invalid("缺少业务表");
  const indexes = conn.all<{ name: string; sql: string }>(
    "SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name",
    name,
  );
  const normal = (sql: string) => sql.trim().split(/\s+/).join(" ");
  const columns = conn
    .all<{ name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid", name)
    .map((c) => c.name);
  return {
    table: name,
    definition: normal(result[0].sql),
    columns,
    indexes: Object.fromEntries(indexes.map((i) => [i.name, normal(i.sql)])),
  };
}

function* rows(conn: LedgerConnection, name: TableName): Generator<string> {
  const fields = schema[name].columns.map(quoted).join(",");
  const query =
    "SELECT CAST(rowid AS TEXT) AS position,json_array(rowid," + fields + ") AS cells FROM " + quoted(name);
  let position: string | null = null;
  for (;;) {
    const page: { position: string; cells: string }[] =
      position === null
        ? conn.all(query + " ORDER BY rowid LIMIT 32")
        : conn.all(query + " WHERE rowid>CAST(? AS INTEGER) ORDER BY rowid LIMIT 32", position);
    if (!page.length) break;
    for (const row of page) yield row.cells;
    position = page[page.length - 1].position;
  }
}

export function exportLedger(store: LedgerStore): string {
  return store.snapshot((conn) => {
    const parts = [JSON.stringify({ version: 1, exported_at: new Date().toISOString() }), "\n"];
    for (const name of tableNames) {
      parts.push(JSON.stringify(metadata(conn, name)).slice(0, -1), ',"rows":[');
      let count = 0;
      for (const cells of rows(conn, name)) {
        if (count++) parts.push(",");
        parts.push(cells);
      }
      parts.push('],"count":', String(count), "}\n");
    }
    return parts.join("");
  });
}

function checkRow(value: unknown, width: number): asserts value is CopiedRow {
  if (!Array.isArray(value) || value.length !== width || !["bigint", "number"].includes(typeof value[0]))
    invalid("列数或行号不符");
  if (!value.every((cell) => cell === null || ["number", "string", "bigint"].includes(typeof cell)))
    invalid("账本单元格类型不符");
}

export function restorePayload(conn: LedgerConnection, payload: string): void {
  const lines = payload.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const header = readIntegers(lines.shift() || "");
  if (!object(header) || header.version !== 1 || lines.length !== tableNames.length)
    invalid("导出版本或业务表数量不符");
  const seen = new Set<TableName>();
  for (const line of lines) {
    const t = readIntegers(line);
    if (!object(t) || !isTable(t.table) || seen.has(t.table)) invalid("业务表未知或重复");
    const name = t.table;
    const meta = metadata(conn, name);
    if (
      Object.keys(t).length !== 6 ||
      t.definition !== meta.definition ||
      JSON.stringify(t.columns) !== JSON.stringify(meta.columns) ||
      !object(t.indexes)
    )
      invalid("业务表结构不符");
    const indexes = t.indexes;
    if (
      Object.keys(indexes).length !== Object.keys(meta.indexes).length ||
      !Object.entries(meta.indexes).every(([k, v]) => indexes[k] === v)
    )
      invalid("索引不符");
    if (!Array.isArray(t.rows) || t.rows.length !== t.count) invalid("行数不符");
    seen.add(name);
    conn.run("DELETE FROM " + quoted(name));
    const fields = ["rowid", ...meta.columns];
    const insert =
      "INSERT INTO " +
      quoted(name) +
      " (" +
      fields.map(quoted).join(",") +
      ") VALUES (" +
      fields.map(() => "?").join(",") +
      ")";
    for (const row of t.rows) {
      checkRow(row, fields.length);
      conn.run(insert, ...row.map((v) => (typeof v === "bigint" ? v.toString() : v)));
    }
    let index = 0;
    for (const json of rows(conn, name)) {
      const actual = readIntegers(json);
      const expected: unknown = t.rows[index++];
      if (
        !Array.isArray(actual) ||
        !Array.isArray(expected) ||
        actual.length !== expected.length ||
        !actual.every((v, i) => v === expected[i])
      )
        invalid("恢复后逐行核对失败");
    }
    if (index !== t.count) invalid("恢复后行数不符");
  }
  if (conn.all("SELECT id FROM rounds WHERE active=1").length !== 1) invalid("必须有且仅有一个活动轮次");
}
