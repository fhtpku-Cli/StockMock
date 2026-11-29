import { DomainError } from "./errors";
import { schema, tableNames } from "./schema";
import { ledgerState, type LedgerState } from "./state";

export type Cell = string | number | null | ArrayBuffer;
export type Row = Record<string, Cell>;
export interface SqlDriver {
  exec<T extends Row>(sql: string, ...params: Cell[]): Iterable<T>;
}
export interface StorageDriver {
  sql: SqlDriver;
  transactionSync<T>(callback: () => T): T;
}

export class LedgerConnection {
  private open = true;
  constructor(
    private readonly sql: SqlDriver,
    private readonly writable: boolean,
  ) {}
  close(): void {
    this.open = false;
  }
  private check(): void {
    if (!this.open) throw new Error("账本回调已结束");
  }
  all<T extends Row = Row>(sql: string, ...params: Cell[]): T[] {
    this.check();
    if (!/^\s*SELECT\s/i.test(sql) || sql.includes(";")) throw new Error("查询须为单条只读语句");
    return Array.from(this.sql.exec<T>(sql, ...params));
  }
  run(sql: string, ...params: Cell[]): void {
    this.check();
    if (!this.writable) throw new Error("只读快照禁止写入");
    if (sql.includes(";")) throw new Error("每次只能执行一条账本语句");
    Array.from(this.sql.exec(sql, ...params));
  }
  state(): LedgerState {
    const rows = this.all<{ data: string }>("SELECT data FROM rounds WHERE active=1");
    if (rows.length !== 1) throw new DomainError("missing_round", "账户数据库缺少活动轮次", 500);
    return ledgerState.parse(JSON.parse(rows[0].data));
  }
  save(state: LedgerState): void {
    const checked = ledgerState.parse(state);
    this.run(
      "INSERT INTO rounds VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active,data=excluded.data",
      checked.id,
      checked.archived_at === null ? 1 : 0,
      JSON.stringify(checked),
    );
  }
}

export class LedgerStore {
  constructor(private readonly storage: StorageDriver) {
    this.atomic((conn) => {
      for (const table of tableNames) {
        const def = schema[table];
        conn.run(def.definition.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
        for (const index of Object.values(def.indexes))
          conn.run(index.replace("INDEX ", "INDEX IF NOT EXISTS "));
      }
      conn.run("CREATE TABLE IF NOT EXISTS cloud_settings(name TEXT PRIMARY KEY,value TEXT NOT NULL)");
      conn.run("CREATE TABLE IF NOT EXISTS runtime_state(name TEXT PRIMARY KEY,value TEXT NOT NULL)");
      conn.run("CREATE TABLE IF NOT EXISTS runtime_sessions(token TEXT PRIMARY KEY,expires REAL NOT NULL)");
      conn.run("CREATE TABLE IF NOT EXISTS runtime_attempts(host TEXT NOT NULL,at REAL NOT NULL)");
      conn.run("CREATE INDEX IF NOT EXISTS runtime_attempt_host ON runtime_attempts(host,at)");
      if (!conn.all("SELECT id FROM rounds WHERE active=1").length) {
        conn.save(ledgerState.parse({ id: crypto.randomUUID(), created_at: new Date().toISOString() }));
      }
    });
  }
  private call<T>(writable: boolean, fn: (conn: LedgerConnection) => T): T {
    const conn = new LedgerConnection(this.storage.sql, writable);
    try {
      const result = fn(conn);
      if (result && typeof result === "object" && "then" in result) {
        throw new Error("账本回调必须同步完成");
      }
      return result;
    } finally {
      conn.close();
    }
  }
  atomic<T>(fn: (conn: LedgerConnection) => T): T {
    return this.storage.transactionSync(() => this.call(true, fn));
  }
  snapshot<T>(fn: (conn: LedgerConnection) => T): T {
    return this.call(false, fn);
  }
}
