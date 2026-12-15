import { InvalidBody, readInput } from "./input";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { LedgerActivity } from "./activity";
import { LedgerAuth } from "./auth";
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
