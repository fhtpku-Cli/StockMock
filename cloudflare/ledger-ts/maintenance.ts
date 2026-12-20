import { digest, secretMatches } from "./auth";
import { exportLedger, restorePayload } from "./transfer";
import type { LedgerConnection, LedgerStore } from "./store";
import type { LedgerActivity } from "./activity";

export interface LedgerEnv {
  PAPER_PASSWORD: string;
  STOCKMOCK_MAINTENANCE_KEY?: string;
  STOCKMOCK_BACKUP_KEY?: string;
  STOCKMOCK_SUMMARY_KEY?: string;
  STOCKMOCK_IMPORT_KEY?: string;
  DAILY_BACKUP?: string;
  BACKUP_PREFIX?: string;
  HOLD_WRITES?: string;
  PAPER_PAUSED_SYMBOLS?: string;
  BACKUPS?: R2Bucket;
  MARKETDATA: Fetcher;
}

const routes = {
  status: ["GET", "STOCKMOCK_MAINTENANCE_KEY"],
  enable: ["POST", "STOCKMOCK_MAINTENANCE_KEY"],
  disable: ["POST", "STOCKMOCK_MAINTENANCE_KEY"],
  export: ["GET", "STOCKMOCK_BACKUP_KEY"],
  import: ["POST", "STOCKMOCK_IMPORT_KEY"],
} as const;
function message(status: number, detail: string): Response {
  return Response.json({ detail }, { status, headers: { "Cache-Control": "no-store" } });
}
export function setting(store: LedgerStore, name: string): string | null {
  return store.snapshot(
    (c) => c.all<{ value: string }>("SELECT value FROM cloud_settings WHERE name=?", name)[0]?.value ?? null,
  );
}
export function saveSetting(c: LedgerConnection, name: string, value: string): void {
  c.run(
    "INSERT INTO cloud_settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
    name,
    value,
  );
}
export class SizeLimit extends Error {}
export async function bodyBytes(request: Request, limit: number): Promise<Uint8Array> {
  if (Number(request.headers.get("Content-Length")) > limit) throw new SizeLimit();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const pieces: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new SizeLimit();
      }
      pieces.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (pieces.length === 1) return pieces[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of pieces) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
export class Maintenance {
  constructor(
    private store: LedgerStore,
    private storage: DurableObjectStorage,
    private env: LedgerEnv,
    private activity: LedgerActivity,
    private reload: () => void,
  ) {}
  get held(): boolean {
    return this.env.HOLD_WRITES === "1" || setting(this.store, "mode") !== "active";
  }
  async handle(request: Request, path: string): Promise<Response> {
    const route = path.slice("/_maintenance/".length);
    if (!Object.hasOwn(routes, route)) return message(404, "未找到");
    const key = route as keyof typeof routes;
    const [method, name] = routes[key];
    const secret = this.env[name];
    if (!secret || !(await secretMatches(request.headers.get("Authorization") ?? "", "Bearer " + secret)))
      return message(401, "维护凭据无效");
    if (request.method !== method) return message(405, "请求方法不支持");
    const execute = () => this.action(request, key, secret);
    return method === "GET" ? this.activity.business(execute) : this.activity.exclusive(execute);
  }
  private async action(request: Request, key: keyof typeof routes, secret: string): Promise<Response> {
    switch (key) {
      case "status":
        return Response.json({ maintenance: this.held, alarm: await this.storage.getAlarm() });
      case "enable": {
        const revoke = this.env.HOLD_WRITES === "1";
        const importId =
          revoke && this.env.STOCKMOCK_IMPORT_KEY ? await digest(this.env.STOCKMOCK_IMPORT_KEY) : null;
        this.store.atomic((c) => {
          saveSetting(c, "mode", "maintenance");
          if (revoke) c.run("DELETE FROM runtime_sessions");
          if (importId) saveSetting(c, "import:" + importId, "used");
        });
        this.reload();
        await this.storage.deleteAlarm();
        return message(200, "维护已开启");
      }
      case "disable":
        if (this.env.HOLD_WRITES === "1") return message(409, "恢复期间已停写");
        await this.storage.setAlarm(Date.now() + 60000);
        this.store.atomic((c) => saveSetting(c, "mode", "active"));
        return message(200, "账户已开放");
      case "export":
        return new Response(exportLedger(this.store), {
          headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
        });
      case "import": {
        if (!this.held || this.env.HOLD_WRITES === "1")
          return message(409, "导入需要维护状态，时间点恢复期间暂停导入");
        const marker = "import:" + (await digest(secret));
        if (setting(this.store, marker) !== null) return message(409, "导入凭据已使用");
        try {
          const payload = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            await bodyBytes(request, 4 * 1024 * 1024),
          );
          this.store.atomic((c) => {
            restorePayload(c, payload);
            for (const table of ["runtime_sessions", "runtime_attempts", "runtime_state"])
              c.run("DELETE FROM " + table);
            saveSetting(c, marker, "used");
          });
        } catch (err) {
          if (err instanceof SizeLimit) return message(413, "当前导入接口一次最多接收 4 MiB，请保留原账本");
          if (
            err instanceof TypeError ||
            err instanceof SyntaxError ||
            (err instanceof Error && /constraint|SQLITE_CONSTRAINT/i.test(err.message))
          )
            return message(422, "账本内容或结构不符，导入已撤销");
          throw err;
        }
        this.reload();
        return message(200, "导入完成");
      }
    }
  }
  async backupIfDue(): Promise<void> {
    const day = new Date(Date.now() + 8 * 3600000).toISOString();
    if (this.env.DAILY_BACKUP === "off" || Number(day.slice(11, 13)) < 3) return;
    const date = day.slice(0, 10);
    if (setting(this.store, "backup_day") === date) return;
    if (!this.env.BACKUPS) throw new Error("缺少每日备份存储桶");
    const prefix = this.env.BACKUP_PREFIX ?? "ledger/";
    await this.env.BACKUPS.put(prefix + date + ".jsonl", exportLedger(this.store));
    this.store.atomic((c) => {
      saveSetting(c, "backup_day", date);
      c.run("DELETE FROM cloud_settings WHERE name='backup_failed_at'");
    });
  }
}
