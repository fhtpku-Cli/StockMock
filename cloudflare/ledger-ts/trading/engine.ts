import { DomainError } from "../errors";
import { MarketDataError } from "../market/rules";
import type { LedgerConnection, LedgerStore } from "../store";
import type { StoredOrder, LedgerState } from "../state";
import { cachedValuation } from "../views/portfolio";
import { attachPlan, verifyPlan } from "../views/plans";
import { D } from "./accounting";
import { buildOrder, checkRound } from "./orders";
import { processSymbol, validateBatch } from "./matching";
import { retry, saveReceipt } from "./requests";
import {
  active,
  FIVE_MIN,
  micros,
  TWENTY_MIN,
  type Item,
  type Context,
  type MarketProvider,
  type OrderInput,
  type TradingCalendar,
  type Sample,
  type Rate,
} from "./types";
import { previewOrder, sizeOrder, type ValuedState } from "./preview";

interface PlanHooks {
  verifyPlan: typeof verifyPlan;
  attachPlan: typeof attachPlan;
}
interface TradeCheckpoint {
  last_tick: string | null;
  failed_since: Record<string, string>;
}
export function processingError(error: unknown): boolean {
  return (
    error instanceof DomainError ||
    (error instanceof Error && /SQLite|SQLITE_|SqliteError/i.test(error.name + " " + error.message))
  );
}
export class TradingEngine {
  constructor(
    readonly store: LedgerStore,
    readonly provider: MarketProvider,
    readonly catalog: () => readonly Item[],
    readonly calendar: TradingCalendar,
    readonly plans: PlanHooks = { verifyPlan, attachPlan },
    readonly clock = () => new Date().toISOString(),
  ) {}
  valuation: (state: LedgerState, now: string) => ValuedState | null = (state, now) =>
    cachedValuation(this.store, state, now);
  paused: ReadonlySet<string> = new Set();
  state() {
    return this.store.snapshot((c) => c.state());
  }
  item(symbol: string) {
    const item = this.catalog().find((i) => i.symbol === symbol);
    if (!item) throw new DomainError("unknown_symbol", "标的不在已接入清单", 404);
    return this.paused.has(symbol)
      ? { ...item, tradable: false, restriction: "公司行动或规则待人工核对，已暂停交易" }
      : item;
  }
  private checkActions(c: LedgerConnection, id: string, item: Item, q: Sample, now: string) {
    const actions = c
      .all("SELECT data FROM adjustments WHERE round_id=? AND symbol=?", id, item.symbol)
      .map((row) => JSON.parse(String(row.data)) as { created_at: string; effective_date: string });
    if (actions.some((a) => micros(q.market_time) <= micros(a.created_at)))
      throw new DomainError("action_price_pending", "公司行动后尚无新的完整样本，暂停委托");
    if (actions.length && item.market === "CN") {
      const [open] = this.calendar.window(item, now),
        day = this.calendar.priorSessionDay(item, open);
      if (actions.some((a) => day < a.effective_date))
        throw new DomainError("action_reference_pending", "需等公司行动日之后可核对的前收盘价，暂停当日委托");
    }
  }
  async prepare(r: OrderInput, now: string): Promise<Context> {
    checkRound(r, this.state().id);
    const item = this.item(r.symbol),
      cal = this.calendar;
    if (!item.tradable) throw new DomainError("observation_only", item.restriction);
    if (r.order_type === "market" && !cal.isOpen(item, now))
      throw new DomainError("market_closed", "市价模拟只在常规连续交易时段受理");
    const q = (await this.provider.intraday(item.symbol)).at(-1);
    if (!q) throw new DomainError("quote_unavailable", "暂无完整的可成交分钟样本");
    if (
      !q.tradable ||
      q.symbol !== item.symbol ||
      q.currency !== item.currency ||
      !new D(q.price).gt(0) ||
      micros(q.market_time) > micros(now) ||
      !q.interval_start ||
      !q.volume ||
      !new D(q.volume).gt(0)
    )
      throw new DomainError("quote_unverified", "当前行情不能用于成交，请等待已核验样本");
    if (cal.isOpen(item, now) && micros(now) - micros(q.market_time) > TWENTY_MIN) {
      const start = cal.segmentStart(item, now),
        previous = cal.previousSegmentEnd(item, now);
      if (
        !(
          r.order_type === "limit" &&
          start &&
          previous &&
          micros(now) - micros(start) <= TWENTY_MIN &&
          micros(q.market_time) >= micros(previous) - TWENTY_MIN &&
          micros(q.market_time) <= micros(start)
        )
      )
        throw new DomainError("quote_stale", "行情超过容忍时效，暂停新订单");
    }
    this.store.snapshot((c) => this.checkActions(c, c.state().id, item, q, now));
    let rate: Rate | null = null,
      reference: string | null = null;
    if (item.currency !== "CNY" && r.side === "buy") {
      try {
        rate = (await this.provider.fxRates()).find((v) => v.currency === item.currency) ?? null;
        if (
          rate &&
          (micros(now) - micros(rate.market_time) > 5 * 86400_000_000 || micros(rate.market_time) > micros(now))
        )
          rate = null;
      } catch (error) {
        if (!(error instanceof MarketDataError)) throw error;
      }
    }
    if (item.market === "CN") {
      const [open] = cal.window(item, now);
      const day = cal.priorSessionDay(item, open),
        close = cal.priorSessionClose(item, open);
      if (micros(now) < micros(close))
        throw new DomainError("reference_not_closed", "请等待参考交易日实际收盘后取得日线，再提交预挂委托");
      const bar = (await this.provider.history(item.symbol, close)).filter((b) => b.day === day).at(-1);
      if (!bar) throw new DomainError("reference_unavailable", "缺少前一交易日未复权收盘价");
      const checked = this.clock();
      if (
        bar.symbol !== item.symbol ||
        bar.currency !== item.currency ||
        bar.source !== "tencent-public" ||
        !new D(bar.close).isFinite() ||
        !new D(bar.close).gt(0) ||
        !(micros(close) <= micros(bar.retrieved_at) && micros(bar.retrieved_at) <= micros(checked))
      )
        throw new DomainError(
          "reference_unverified",
          "参考日线身份、价格或取得时间未通过校验，请等待有效收盘参考",
        );
      reference = bar.close;
    }
    return { quote: q, rate, reference, now };
  }
  async preview(r: OrderInput, now = this.clock()) {
    this.store.snapshot((c) => {
      const state = c.state();
      checkRound(r, state.id);
      this.plans.verifyPlan(c, state, r, now);
    });
    const ctx = await this.prepare(r, now),
      state = this.state();
    const o = buildOrder(this.item(r.symbol), state, r, ctx, this.calendar);
    return previewOrder(o, r, ctx, state, this.catalog(), this.calendar, this.valuation(state, now));
  }
  async size(r: OrderInput, percent: number, now = this.clock()) {
    if (![25, 50, 100].includes(percent))
      throw new DomainError("invalid_percent", "仓位比例仅支持 25、50 或 100", 422);
    const ctx = await this.prepare(r, now);
    return sizeOrder(this.item(r.symbol), this.state(), r, ctx, this.calendar, percent);
  }
  async place(r: OrderInput, now = this.clock(), retryRejected = false): Promise<StoredOrder> {
    try {
      const prior = this.store.snapshot((c) => {
        const existing = retry(c, r);
        if (existing) return existing;
        const state = c.state();
        checkRound(r, state.id);
        return state.id;
      });
      if (typeof prior !== "string") return prior;
      const ctx = await this.prepare(r, now);
      return this.store.atomic((c) => {
        const existing = retry(c, r);
        if (existing) return existing;
        const state = c.state();
        if (state.id !== prior) throw new DomainError("round_changed", "练习轮次已变化，请刷新后重新操作");
        const item = this.item(r.symbol);
        this.checkActions(c, state.id, item, ctx.quote, now);
        const o = buildOrder(item, state, r, ctx, this.calendar);
        if (r.expected_expires_at && micros(r.expected_expires_at) !== micros(o.expires_at))
          throw new DomainError("validity_changed", "委托有效期已变化，请重新预览后提交");
        Object.assign(o, this.plans.attachPlan(c, state, r, o));
        state.orders.push(o);
        c.save(state);
        saveReceipt(c, r, o);
        return o;
      });
    } catch (error) {
      if (!retryRejected || !(error instanceof DomainError) || error.status >= 500) throw error;
      const existing = this.store.atomic((c) => {
        const prior = retry(c, r);
        if (prior) return prior;
        saveReceipt(c, r, { kind: "order_rejection", code: error.code, message: error.message });
        return null;
      });
      if (existing) return existing;
      throw new DomainError("order_receipt_rejected", `此编号的委托已拒绝，${error.message}`);
    }
  }
  cancel(id: string, now = this.clock()) {
    return this.store.atomic((c) => {
      const state = c.state(),
        o = state.orders.find((o) => o.id === id);
      if (!o) throw new DomainError("order_missing", "委托不存在", 404);
      if (o.status === "accepted") {
        const wait = micros(now) > micros(o.active_at);
        o.cancel_at = now;
        o.status = wait ? "cancel_pending" : "cancelled";
        o.status_reason = wait ? "等待撤单截止前的延迟样本确认" : "预挂委托已撤销";
        c.save(state);
      }
      return o;
    });
  }
  process(symbol: string, samples: readonly Sample[], now = this.clock(), allowTimeout = true) {
    const item = this.item(symbol);
    this.store.atomic((c) => {
      const state = c.state();
      processSymbol(state, item, samples, now, this.calendar, allowTimeout);
      c.save(state);
    });
  }
  checkpoint(): TradeCheckpoint {
    return this.store.snapshot((c) => {
      const row = c.all("SELECT value FROM runtime_state WHERE name=?", "trade")[0];
      return row ? JSON.parse(String(row.value)) : { last_tick: null, failed_since: {} };
    });
  }
  async tick() {
    const now = this.clock(),
      checkpoint = this.checkpoint();
    let symbols: Set<string>;
    try {
      symbols = new Set(
        this.state()
          .orders.filter(active)
          .map((o) => o.symbol),
      );
    } catch (error) {
      if (!processingError(error)) throw error;
      return {
        accountUnreadable: true,
        processingFailed: true,
        failedSince: checkpoint.failed_since,
        lastRun: now,
      };
    }
    const gap = checkpoint.last_tick ? micros(now) - micros(checkpoint.last_tick) : Infinity;
    const failures =
      gap > FIVE_MIN || gap < 0
        ? {}
        : Object.fromEntries(Object.entries(checkpoint.failed_since).filter(([k]) => symbols.has(k)));
    const persist = () =>
      this.store.atomic((c) =>
        c.run(
          "INSERT INTO runtime_state VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
          "trade",
          JSON.stringify({ last_tick: now, failed_since: failures }),
        ),
      );
    persist();
    let processingFailed = false;
    for (const symbol of symbols) {
      let samples: readonly Sample[] = [];
      try {
        samples = await this.provider.intraday(symbol);
        validateBatch(samples);
        delete failures[symbol];
      } catch {
        samples = [];
        failures[symbol] ??= now;
      }
      persist();
      const completed = this.clock();
      try {
        this.process(
          symbol,
          samples,
          completed,
          !failures[symbol] || micros(completed) - micros(failures[symbol]) >= TWENTY_MIN,
        );
      } catch (error) {
        if (!processingError(error)) throw error;
        processingFailed = true;
      }
    }
    return { accountUnreadable: false, processingFailed, failedSince: failures, lastRun: this.clock() };
  }
}
