import { InvalidBody, readInput } from "./input";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { LedgerActivity } from "./activity";
import { digest, LedgerAuth, secretMatches } from "./auth";
import { DomainError, logFailure } from "./errors";
import { InstrumentRegistry } from "./instruments";
import { Maintenance, saveSetting, type LedgerEnv } from "./maintenance";
import * as calendar from "./market/calendar";
import { createMarketClients, MarketDataError, tickSize } from "./market";
import { knownRoute } from "./routes";
import { LedgerStore } from "./store";
import { TradingEngine, routeTrading, healthRuntime, runTradeTick } from "./trading";
import { routeViews } from "./views";
import { pollPlans } from "./views/alerts";
import { heartbeat } from "./views/health";
import { summary } from "./views/portfolio";
import { capture } from "./views/sampling";

function assemble(store: LedgerStore, env: LedgerEnv) {
  const registry = new InstrumentRegistry(store, env.PAPER_PAUSED_SYMBOLS ?? "");
  const clients = createMarketClients(env.MARKETDATA, (symbol) => registry.rule(symbol));
  const engine = new TradingEngine(store, clients.trade, () => registry.catalog(), { ...calendar, tickSize });
  engine.paused = registry.paused;
  const viewContext = () => ({
    catalog: registry.catalog(),
    calendar: engine.calendar,
    market: clients.trade,
    display: clients.display,
    worker: healthRuntime(engine).trade_worker,
    dailyBackup: env.DAILY_BACKUP,
    paused: engine.paused,
    failures: engine.checkpoint().failed_since,
  });
  return { registry, clients, engine, viewContext };
}

function heldRead(method: string, path: string): boolean {
  if (method === "POST") return path === "/api/auth/login" || path === "/api/auth/logout";
  return (
    method === "GET" &&
    (["/api/auth/session", "/api/orders", "/api/rounds"].includes(path) ||
      /^\/api\/rounds\/[\da-f-]{36}$/i.test(path))
  );
}
function errorResponse(error: unknown): Response {
  if (error instanceof DomainError) {
    return Response.json({ detail: { code: error.code, message: error.message } }, { status: error.status });
  }
  if (error instanceof MarketDataError) {
    return Response.json(
      { detail: { code: error.code, message: "外部行情暂不可用，未使用替代假数据" } },
      { status: 503 },
    );
  }
  if (error instanceof z.ZodError) {
    return Response.json(
      { detail: error.issues.map((i) => ({ loc: i.path, msg: i.message, type: i.code })) },
      { status: 422 },
    );
  }
  if (error instanceof InvalidBody)
    return Response.json({ detail: error.detail }, { status: error.status });
  throw error;
}

export class Ledger extends DurableObject<LedgerEnv> {
  private readonly summaryCalls = new Map<string, number[]>();
  private readonly store = new LedgerStore(this.ctx.storage);
  private readonly activity = new LedgerActivity();
  private readonly auth = new LedgerAuth(this.store, this.env.PAPER_PASSWORD ?? "");
  private runtime?: ReturnType<typeof assemble>;
  private readonly maintenance = new Maintenance(
    this.store,
    this.ctx.storage,
    this.env,
    this.activity,
    () => {
      this.runtime = undefined;
    },
  );
  private app() {
    return (this.runtime ??= assemble(this.store, this.env));
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/_maintenance/")) return this.maintenance.handle(request, path);
    return this.activity.business(async () => {
      if (this.env.HOLD_WRITES === "1") return Response.json({ detail: "账户恢复中" }, { status: 503 });
      if (this.maintenance.held && !heldRead(request.method, path)) {
        return Response.json({ detail: "账户维护中，请稍后重试" }, { status: 503 });
      }
      if (!knownRoute(request.method, path)) {
        return ["GET", "HEAD"].includes(request.method)
          ? Response.json({ detail: "Not Found" }, { status: 404 })
          : Response.json({ detail: "Method Not Allowed" }, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      try {
        if (path === "/api/auth/login") {
          const { password } = z.strictObject({ password: z.string() }).parse(await readInput(request));
          return await this.auth.login(request, password);
        }
        if (path === "/api/auth/logout") return await this.auth.logout(request);
        const authenticated = await this.auth.valid(request);
        if (path === "/api/auth/session")
          return Response.json({ authenticated, configured: this.auth.configured });
        if (!authenticated) throw new DomainError("login_required", "请先登录个人账户", 401);
        const { engine, registry, clients, viewContext } = this.app();
        const result =
          (await routeTrading(request, engine)) ??
          (await registry.route(request, clients.display)) ??
          (await routeViews(request, this.store, viewContext()));
        if (!result) throw new Error("已注册接口缺少处理程序");
        return result;
      } catch (error) {
        return errorResponse(error);
      }
    });
  }

  heartbeat() {
    return heartbeat(this.store, new Date().toISOString(), this.maintenance.held, this.env.DAILY_BACKUP);
  }
  private failedSummaryAttempt(host: string) {
    return this.store.atomic((c) => {
      const now = Date.now() / 1000;
      c.run("DELETE FROM runtime_attempts WHERE at<=?", now - 300);
      if (c.all("SELECT 1 FROM runtime_attempts WHERE host=? LIMIT 1 OFFSET 9", host).length)
        return { error: "summary_rate_limited", retryAfter: 300 };
      c.run("INSERT INTO runtime_attempts VALUES(?,?)", host, now);
      return { error: "unauthorized" };
    });
  }
  private allowSummary(ip: string) {
    const now = Date.now();
    for (const [host, calls] of this.summaryCalls) {
      if (calls[calls.length - 1] <= now - 60_000) this.summaryCalls.delete(host);
    }
    const calls = (this.summaryCalls.get(ip) ?? []).filter((time) => time > now - 60_000);
    if (calls.length >= 30) return false;
    this.summaryCalls.set(ip, [...calls, now]);
    return true;
  }
  async summary(authHeader: string | null, clientIp: string) {
    return this.activity.business(async () => {
      if (this.maintenance.held) return { error: "maintenance_mode" };
      const key = this.env.STOCKMOCK_SUMMARY_KEY;
      const { PAPER_PASSWORD, STOCKMOCK_MAINTENANCE_KEY, STOCKMOCK_BACKUP_KEY, STOCKMOCK_IMPORT_KEY } = this.env;
      if (!key || !/^[A-Za-z0-9._~+/-]+=*$/.test(key) || key.length < 32 ||
          [PAPER_PASSWORD, STOCKMOCK_MAINTENANCE_KEY, STOCKMOCK_BACKUP_KEY, STOCKMOCK_IMPORT_KEY].includes(key)) {
        return { error: "unauthorized" };
      }
      if (!(await secretMatches(authHeader ?? "", "Bearer " + key))) {
        return this.failedSummaryAttempt(await digest("summary:" + clientIp));
      }
      if (!this.allowSummary(clientIp)) return { error: "summary_rate_limited", retryAfter: 60 };
      return summary(this.store, this.app().viewContext(), new Date().toISOString());
    }).catch((error: unknown) => {
      if (!(error instanceof DomainError && error.code === "valuation_busy")) {
        const error_type = error instanceof Error ? error.constructor.name : "Unknown";
        console.error(JSON.stringify({ event: "summary_failed", error_type }));
      }
      return { error: "valuation_busy" };
    });
  }
  async ensure_alarm() {
    await this.activity.business(async () => {
      if (!this.maintenance.held && (await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      }
    });
  }
  async poll_plans() {
    await this.activity.business(async () => {
      if (this.maintenance.held) return;
      try {
        const { registry, clients } = this.app();
        await pollPlans(this.store, registry.catalog(), clients.plan, registry.paused);
      } catch (error) {
        logFailure("poll_plans_failed", error);
        throw new Error("poll_plans_failed");
      }
    });
  }
  async alarm() {
    await this.activity.business(async () => {
      if (this.maintenance.held) return;
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      const { engine, viewContext } = this.app();
      await runTradeTick(engine, (_engine, now) => capture(this.store, viewContext(), now));
      try {
        await this.maintenance.backupIfDue();
      } catch (error) {
        logFailure("backup_failed", error);
        this.store.atomic((c) => saveSetting(c, "backup_failed_at", new Date(Date.now()).toISOString()));
      }
    });
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
