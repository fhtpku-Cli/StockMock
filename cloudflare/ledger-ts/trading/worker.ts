import tables from "../market/calendar-data.json";
import { logFailure } from "../errors";
import { localDay, type Market } from "../market/calendar";
import type { LedgerStore } from "../store";
import { processingError, type TradingEngine } from "./engine";
import { FIVE_MIN, micros, previousMicro } from "./types";
const DAY = 86_400_000;
const markets: Market[] = ["CN", "HK", "US"];
export function gapMarkets(start: string, end: string) {
  const startUs = micros(start),
    endUs = micros(end),
    result: string[] = [];
  if (endUs <= startUs) return result;
  let unknown = false;
  for (const market of markets) {
    const t = tables[market],
      epoch = Date.parse(t.first);
    const a = (Date.parse(localDay(market, Math.floor(startUs / 1000))) - epoch) / DAY;
    const b = (Date.parse(localDay(market, Date.parse(previousMicro(end)))) - epoch) / DAY;
    const first = t.days.search(/[A-Z]/),
      last = t.days.length - 1 - (t.days.match(/\.*$/)?.[0].length ?? 0);
    if (a < first || b > last) unknown = true;
    for (let i = Math.max(a, first); i <= Math.min(b, last); i++) {
      if (t.days[i] === ".") continue;
      const [open, breakStart, breakEnd, closing] = t.schedules[t.days.charCodeAt(i) - 65];
      const close = closing! - (market === "CN" ? 3 : 0);
      const periods =
        breakStart == null || breakEnd == null
          ? [[open!, close]]
          : [
              [open!, breakStart],
              [breakEnd, close],
            ];
      const midnight = epoch + i * DAY;
      if (
        periods.some(
          ([lo, hi]) =>
            Math.max(startUs, (midnight + lo * 60_000) * 1000) < Math.min(endUs, (midnight + hi * 60_000) * 1000),
        )
      ) {
        result.push(market);
        break;
      }
    }
  }
  if (unknown) result.push("unknown");
  return result;
}
function isoUtc(us: number) {
  const utc = new Date(Math.floor(us / 1000)).toISOString().slice(0, 19);
  const fraction = String(((us % 1_000_000) + 1_000_000) % 1_000_000).padStart(6, "0");
  return utc + (fraction === "000000" ? "" : "." + fraction) + "+00:00";
}
export function recordSuccess(store: LedgerStore, now: string) {
  const at = micros(now),
    end = isoUtc(at);
  store.atomic((c) => {
    const [prior] = c.all("SELECT last_success FROM worker_heartbeat WHERE id=1");
    if (prior && at - micros(String(prior.last_success)) > FIVE_MIN) {
      const started = isoUtc(micros(String(prior.last_success)));
      const markets = gapMarkets(started, now);
      if (markets.length)
        c.run(
          "INSERT INTO worker_gaps(id,started_at,ended_at,markets,cause) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
          started,
          started,
          end,
          JSON.stringify(markets),
          "paused_or_down",
        );
    }
    c.run(
      "INSERT INTO worker_heartbeat(id,last_success) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last_success=excluded.last_success",
      end,
    );
    c.run("DELETE FROM worker_gaps WHERE ended_at<?", isoUtc(at - 30 * DAY * 1000));
  });
}
type WorkerView = { status: string; last_run: string | null };
const last = new WeakMap<TradingEngine, WorkerView>();
export function healthRuntime(engine: TradingEngine) {
  return { trade_worker: last.get(engine) ?? { status: "starting", last_run: null } };
}
export async function runTradeTick(
  engine: TradingEngine,
  capture: (engine: TradingEngine, now: string) => Promise<void>,
) {
  let event: "trade_tick_failed" | "capture_failed" = "trade_tick_failed";
  try {
    const result = await engine.tick();
    if (result.accountUnreadable) {
      const view = { status: "账户暂不可读，下轮重试", last_run: result.lastRun };
      last.set(engine, view);
      return view;
    }
    let failed = result.processingFailed;
    try {
      await capture(engine, engine.clock());
    } catch (error) {
      if (!processingError(error)) {
        event = "capture_failed";
        throw error;
      }
      logFailure("capture_failed", error);
      failed = true;
    }
    const now = engine.clock();
    last.set(engine, {
      status: failed || Object.keys(result.failedSince).length ? "行情异常，按截止规则处理" : "running",
      last_run: now,
    });
    if (!failed) {
      try {
        recordSuccess(engine.store, now);
      } catch {
        /* 心跳写入故障不会撤销已提交的成交。 */
      }
    }
  } catch (error) {
    logFailure(event, error);
    last.set(engine, { status: "交易处理暂不可用，下轮重试", last_run: engine.clock() });
  }
  return healthRuntime(engine).trade_worker;
}
