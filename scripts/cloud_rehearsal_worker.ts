// 只由本机演练脚本构建；正式 Worker 不导入本入口。
import { secretMatches } from "../cloudflare/ledger-ts/auth";
import { DurableObject } from "cloudflare:workers";
import { LedgerStore } from "../cloudflare/ledger-ts/store";
import { exportLedger, restorePayload } from "../cloudflare/ledger-ts/transfer";
import * as market from "../cloudflare/ledger-ts/market";
import { TradingEngine } from "../cloudflare/ledger-ts/trading/engine";
import { runTradeTick } from "../cloudflare/ledger-ts/trading/worker";
import { micros } from "../cloudflare/ledger-ts/trading/types";
import { roundPlans } from "../cloudflare/ledger-ts/views/plans";
import { pollPlans, alerts, planHealth } from "../cloudflare/ledger-ts/views/alerts";
import { capture } from "../cloudflare/ledger-ts/views/sampling";

interface Configuration {
  rules: unknown[];
  paused: string[];
}
interface Point {
  body?: string;
  error?: [string, string];
  retrieved_at: string;
}
interface Frame {
  at: string;
  records: Record<string, Point>;
}
interface Env {
  REPLAY_ADMIN_KEY: string;
  REPLAY: DurableObjectNamespace<Rehearsal>;
}
const denied = () => new Response(null, { status: 403 });
const allowed = async (env: Env, r: Request) =>
  !!env.REPLAY_ADMIN_KEY &&
  (await secretMatches(r.headers.get("Authorization") ?? "", "Bearer " + env.REPLAY_ADMIN_KEY));

class Tape extends market.MarketClient {
  missing = false;
  private sequence = 0;
  constructor(
    private frame: Frame,
    resolve: (symbol: string) => market.InstrumentRule,
  ) {
    super(
      {
        async fetch() {
          throw new Error("回放禁止访问网络");
        },
      },
      () => Date.parse(frame.at),
      resolve,
    );
  }
  override async read(
    url: string,
    _ttl: number,
    limit: 1_000_000 | 2_000_000 = 1_000_000,
    boundary?: string,
  ) {
    const point = this.frame.records[url];
    if (!point) {
      this.missing = true;
      throw new market.MarketDataError("replay_input_missing", "本轮缺少行情");
    }
    const received = micros(point.retrieved_at);
    if (
      !Number.isFinite(received) ||
      received > micros(this.frame.at) ||
      (boundary && received < micros(boundary))
    ) {
      this.missing = true;
      throw new Error("行情取得时间不在输入窗口");
    }
    if (point.error) throw new market.MarketDataError(...point.error);
    if (typeof point.body !== "string") {
      this.missing = true;
      throw new Error("行情响应缺失");
    }
    const bytes = Uint8Array.from(atob(point.body), (c) => c.charCodeAt(0));
    if (bytes.length > limit) {
      this.missing = true;
      throw new Error("行情响应超过来源上限");
    }
    return { bytes, id: ++this.sequence, retrieved_at: point.retrieved_at };
  }
}
export class Rehearsal extends DurableObject<Env> {
  async fetch(req: Request): Promise<Response> {
    if (!(await allowed(this.env, req))) return denied();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const op = new URL(req.url).pathname;
        if (op === "/stop") {
          await this.ctx.storage.deleteAll();
          return new Response(null, { status: 204 });
        }
        const config = await this.ctx.storage.get<Configuration>("configuration");
        if (op === "/init") {
          if (config) return new Response(null, { status: 409 });
          const { initial, configuration } = await req.json<{
            initial: string;
            configuration: Configuration;
          }>();
          const store = new LedgerStore(this.ctx.storage);
          store.atomic((c) => restorePayload(c, initial));
          await this.ctx.storage.put("configuration", configuration);
          return new Response(null, { status: 204 });
        }
        if (op === "/initial-export") {
          if (!config || (await this.ctx.storage.get("last")) !== undefined)
            return new Response(null, { status: 409 });
          return new Response(exportLedger(new LedgerStore(this.ctx.storage)), {
            headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
          });
        }
        if (op !== "/frame" || !config) return new Response(null, { status: 409 });
        const frame = await req.json<Frame>(),
          at = micros(frame.at),
          last = await this.ctx.storage.get<number>("last");
        if (!Number.isFinite(at) || (last !== undefined && last >= at)) throw new Error("时钟无效");
        const store = new LedgerStore(this.ctx.storage);
        const rules = new Map(
          config.rules.map((v) => {
            const r = market.validateRule(v);
            return [r.symbol, r];
          }),
        );
        for (const v of store.snapshot((c) =>
          c.all<{ data: string }>("SELECT data FROM activated_instruments ORDER BY symbol"),
        )) {
          const r = market.validateRule(JSON.parse(v.data));
          if (!rules.has(r.symbol)) rules.set(r.symbol, r);
        }
        const resolve = (symbol: string) => {
          const r = rules.get(symbol);
          if (!r) throw new market.MarketDataError("unsupported_symbol", symbol);
          return r;
        };
        const data = new Tape(frame, resolve),
          obs = new Tape(frame, resolve),
          clock = () => frame.at;
        const catalog = [...rules.values()],
          engine = new TradingEngine(store, data, () => catalog, market, undefined, clock);
        engine.paused = new Set(config.paused);
        const worker = await runTradeTick(engine, async (_engine, started) =>
          capture(store, { catalog, market: data }, started, clock),
        );
        await pollPlans(store, catalog, obs, engine.paused, clock);
        if (data.missing || obs.missing) throw new Error("行情入参不完整");
        const state = engine.state();
        const extra = store.snapshot((c) => ({
          plans: roundPlans(c, state.id),
          alerts: alerts(c, state.id),
          plan_cursor: Number(
            c.all("SELECT value FROM runtime_state WHERE name='plan_cursor'")[0]?.value ?? 0,
          ),
        }));
        await this.ctx.storage.put("last", at);
        return Response.json({
          orders: state.orders,
          ledger: state.ledger,
          cash: state.cash,
          lots: state.lots,
          checkpoint: engine.checkpoint(),
          worker_status: worker.status,
          plan_status: planHealth(store).status,
          ...extra,
        });
      } catch {
        return new Response("回放输入不完整或执行失败", { status: 422 });
      }
    });
  }
}
export default {
  async fetch(req: Request, env: Env) {
    if (!(await allowed(env, req))) return denied();
    if (req.method !== "POST" || !["/init", "/initial-export", "/frame", "/stop"].includes(new URL(req.url).pathname))
      return new Response(null, { status: 404 });
    return env.REPLAY.getByName("isolated-replay").fetch(req);
  },
};
