import { DomainError } from "../errors";
import { quoteChange } from "../market/change";
import { isOpen, projectMarket, sessionOnOrBefore } from "../market/calendar";
import type { Quote, FxRate } from "../market/parsers";
import type { ValuedState } from "../trading/preview";
import type { Currency, LedgerState } from "../state";
import type { LedgerStore } from "../store";
import { D, money, sellable } from "../trading/accounting";
import { active, micros, type Item } from "../trading/types";
import { dateInBeijing, negative, total } from "./cash";
import { pythonIso, type Snapshot } from "./snapshots";
import { backupHealth, gapWindow } from "./health";

export interface WorkerView {
  last_run: string | null;
  status: string;
}
export interface AssetContext {
  catalog: readonly Item[];
  market: { quote(symbol: string): Promise<Quote>; fxRates(): Promise<readonly FxRate[]> };
  display?: { quoteReference(symbol: string): Promise<{ quote: Quote; previous_close: string | null }> };
  worker?: WorkerView;
  planWorker?: WorkerView;
}
interface Action {
  symbol: string;
  kind: string;
  currency: Currency;
  receivable_amount: string;
  created_at: string;
}
const currencies: Currency[] = ["CNY", "USD", "HKD"];
const toCny = (v: string, r: string) => money(new D(v).times(r)).toFixed(2);
const sub = (a: string, b: string) => total([a, negative(b)]);
function decimalText(raw: string | null) {
  if (raw === null) return null;
  const n = new D(raw);
  if (n.isZero() || n.e >= -6) return raw;
  const places = (raw.split(".")[1]?.length ?? 0) + n.e;
  return n.toExponential(places).replace("e", "E");
}
const ExactProduct = D.clone({ precision: 64 });
function quotient(a: string, b: string): string {
  const value = new D(a).div(b);
  const scale = (v: string) => {
    const [m, e = "0"] = v.toLowerCase().split("e");
    return (m.split(".")[1]?.length ?? 0) - Number(e);
  };
  // 非终止除法在 Python Decimal 中保留上下文精度内的有效尾零。
  const productPrecision = Math.max(28, value.sd() + new D(b).sd());
  const Product = productPrecision <= 64 ? ExactProduct : D.clone({ precision: productPrecision });
  const exact = new Product(value).times(b).eq(a);
  const places = exact ? Math.max(value.decimalPlaces(), scale(a) - scale(b), 0) : Math.max(0, 27 - value.e);
  return value.toFixed(places);
}
function percent(v: string | null, t: string | null) {
  if (v === null || t === null || new D(t).lte(0)) return null;
  const ratio = quotient(v, t),
    value = new D(ratio).times(100);
  if (value.isZero()) return ratio;
  const places = Math.min(Math.max(value.decimalPlaces(), ratio.split(".")[1]?.length ?? 0), 27 - value.e);
  return value.toFixed(Math.max(0, places));
}

function completeSum(values: (string | null)[]) {
  return values.some((v) => v === null) ? null : total(values as string[]);
}
export const initialWorker: WorkerView = { last_run: null, status: "starting" };

export function health(store: LedgerStore, now: string, worker = initialWorker, planWorker = initialWorker, dailyBackup?: string) {
  const rows = store.snapshot((c) =>
    c.all<{ started_at: string; ended_at: string; markets: string }>(
      "SELECT started_at,ended_at,markets FROM worker_gaps WHERE ended_at>=? AND ended_at<=? ORDER BY ended_at DESC",
      ...gapWindow(now),
    ),
  );
  return {
    ...worker,
    plan_worker: planWorker,
    backup: backupHealth(store, now, dailyBackup),
    gap_count_7d: rows.length,
    recent_gaps: rows.slice(0, 5).map((r) => ({
      started_at: r.started_at.replace(/\+00:00$/, "Z"),
      ended_at: r.ended_at.replace(/\+00:00$/, "Z"),
      duration_minutes: Math.max(0, Math.floor((micros(r.ended_at) - micros(r.started_at)) / 60_000_000)),
      markets: JSON.parse(r.markets),
    })),
  };
}
export function stalePrice(item: Pick<Item, "market">, time: string, now: string) {
  const at = micros(time),
    current = micros(now);
  if (at > current) return true;
  if (isOpen(item, now)) return current - at > 1_200_000_000;
  const s = sessionOnOrBefore(item.market, now);
  let close = s.close;
  if (current < micros(s.open)) {
    if (!s.previousClose) throw new Error("交易日历起点之外");
    close = s.previousClose;
  }
  let ref = micros(close) - (item.market === "CN" ? 180_000_000 : 0);
  if (current < ref && s.lunch) ref = micros(s.lunch);
  return at < ref - 1_200_000_000;
}
async function change(ctx: AssetContext, item: Item, quote: Quote | null) {
  const result = {
    previous_close: null as string | null,
    change: null as string | null,
    change_percent: null as string | null,
    change_day: null as string | null,
    change_base_day: null as string | null,
    change_status: null as string | null,
  };
  if (!ctx.display) return result;
  if (!quote) return { ...result, change_status: "no_price" };
  try {
    const ref = await ctx.display.quoteReference(item.symbol);
    if (
      micros(ref.quote.market_time) !== micros(quote.market_time) ||
      !new D(ref.quote.price).eq(quote.price)
    )
      return { ...result, change_status: "quote_changed" };
    return quoteChange(item.market, ref.quote, ref.previous_close);
  } catch {
    return { ...result, change_status: "unknown" };
  }
}

async function value(state: LedgerState, actions: Action[], ctx: AssetContext, now: string) {
  const rates: Partial<Record<Currency, string>> = { CNY: "1" },
    price_times: Record<string, string> = {},
    issues: string[] = [];
  const recv: Record<Currency, string> = { CNY: "0", USD: "0", HKD: "0" };
  for (const a of actions) recv[a.currency] = total([recv[a.currency], a.receivable_amount]);
  const symbols = [...new Set(state.lots.map((l) => l.symbol))].sort();
  const items = symbols.map((s) => {
    const item = ctx.catalog.find((i) => i.symbol === s);
    if (!item) throw new DomainError("unknown_symbol", "标的不在已接入清单", 404);
    return item;
  });
  const needed = new Set(
    currencies.filter((c) => !new D(state.cash[c]).isZero() || !new D(recv[c]).isZero()),
  );
  for (const item of items) needed.add(item.currency);
  if ([...needed].some((c) => c !== "CNY")) {
    try {
      for (const r of await ctx.market.fxRates())
        if (needed.has(r.currency)) {
          price_times["FX:" + r.currency] = r.market_time;
          if (
            !new D(r.cny_per_unit).gt(0) ||
            micros(r.market_time) > micros(now) ||
            micros(now) - micros(r.market_time) > 432_000_000_000
          )
            issues.push(r.currency + " 汇率过期或时间异常");
          else rates[r.currency] = r.cny_per_unit;
        }
    } catch {
      issues.push("外汇来源不可用");
    }
  }
  let missing = [...needed].some((c) => rates[c] === undefined),
    stale = false;
  if (missing) issues.push("缺少账户所需有效汇率");
  const converted = (amounts: Record<Currency, string>) =>
    completeSum(
      currencies.map((c) =>
        rates[c] ? toCny(amounts[c], rates[c]!) : new D(amounts[c]).isZero() ? "0" : null,
      ),
    );
  async function position(item: Item, fetched: PromiseSettledResult<Quote>) {
    const symbol = item.symbol,
      lots = state.lots.filter((l) => l.symbol === symbol),
      quantity = lots.reduce((a, l) => a + l.quantity, 0),
      cost = total(lots.map((l) => l.cost));
    let quote: Quote | null = null;
    try {
      if (fetched.status === "rejected") throw fetched.reason;
      const q = fetched.value;
      price_times[symbol] = q.market_time;
      if (q.symbol !== symbol || q.currency !== item.currency || !new D(q.price).gt(0)) {
        missing = true;
        issues.push(symbol + " 报价内容不适用");
      } else if (
        stalePrice(item, q.market_time, now) ||
        actions.some(
          (a) => a.symbol === symbol && a.kind === "split" && micros(q.market_time) <= micros(a.created_at),
        )
      ) {
        stale = true;
        issues.push(symbol + " 报价过期或尚未反映拆并股");
      } else quote = q;
    } catch {
      missing = true;
      issues.push(symbol + " 行情或交易日历不可用");
    }
    const v = quote ? money(new D(quote.price).times(quantity)).toFixed(2) : null,
      pnl = v !== null ? sub(v, cost) : null;
    const held = lots
      .filter((l) => micros(l.sellable_at) > micros(now))
      .sort((a, b) => micros(a.sellable_at) - micros(b.sellable_at));
    const next = held[0]?.sellable_at ?? null,
      rate = rates[item.currency];
    return {
      symbol,
      name: item.name,
      market: item.market,
      currency: item.currency,
      quantity,
      cost,
      sellable: sellable(state, symbol, now),
      reserved: state.orders
        .filter((o) => active(o) && o.side === "sell" && o.symbol === symbol)
        .reduce((a, v) => a + v.quantity, 0),
      average_cost: quotient(cost, String(quantity)),
      market_price: quote?.price ?? null,
      market_value: v,
      pnl: decimalText(pnl),
      pnl_percent: percent(pnl, cost),
      market_value_cny: v !== null && rate ? toCny(v, rate) : null,
      weight_percent: null as string | null,
      price_time: price_times[symbol] ?? null,
      valuation_status: quote
        ? "参考估值；报价时间 " + pythonIso(quote.market_time) + "；公司行动需人工核对"
        : "行情不可用，收益待核对",
      sellability: {
        locked_quantity: held.reduce((a, l) => a + l.quantity, 0),
        next_unlock_at: next,
        next_unlock_quantity: held
          .filter((l) => next !== null && micros(l.sellable_at) === micros(next))
          .reduce((a, l) => a + l.quantity, 0),
      },
      ...(await change(ctx, item, quote)),
    };
  }
  const positions: Awaited<ReturnType<typeof position>>[] = [];
  // 报价并发获取，仍按原标的顺序处理，保持快照中的问题与时间顺序。
  for (let i = 0; i < items.length; i += 4) {
    const batch = items.slice(i, i + 4);
    const quotes = await Promise.allSettled(batch.map(async (item) => ctx.market.quote(item.symbol)));
    for (const [index, item] of batch.entries()) positions.push(await position(item, quotes[index]));
  }
  const cashValue = converted(state.cash),
    receivables = converted(recv),
    held = completeSum(positions.map((p) => p.market_value_cny));
  const assets = stale || missing ? null : money(total([cashValue!, receivables!, held!])).toFixed(2);
  for (const p of positions) p.weight_percent = percent(p.market_value_cny, assets);
  const group = (by: "market" | "currency") =>
    [...new Set(positions.map((p) => p[by]))].sort().map((key) => {
      const value = completeSum(positions.filter((p) => p[by] === key).map((p) => p.market_value_cny));
      return { key, value_cny: value, weight_percent: percent(value, assets) };
    });
  const cash = currencies.map((currency) => {
    const reserved = total(
      state.orders
        .filter((o) => active(o) && (currency === "CNY" || currency === o.currency))
        .map((o) => (currency === "CNY" ? o.reserved_cny : o.reserved_foreign)),
    );
    return {
      currency,
      balance: state.cash[currency],
      reserved,
      available: sub(state.cash[currency], reserved),
    };
  });
  const warnings = ["个人模拟账本；资金交收简化；公司行动需本人核对登记", ...issues];
  if (Object.values(recv).some((r) => !new D(r).isZero()))
    warnings.push("总资产包含已登记应收股息；确认到账前不可用于委托");
  const result = {
    round_id: state.id,
    active_orders: {
      accepted_count: state.orders.filter((o) => o.status === "accepted").length,
      cancel_pending_count: state.orders.filter((o) => o.status === "cancel_pending").length,
    },
    composition: {
      cash_cny: cashValue,
      positions_cny: held,
      receivables_cny: receivables,
      cash_percent: percent(cashValue, assets),
      positions_percent: percent(held, assets),
      receivables_percent: percent(receivables, assets),
      by_market: group("market"),
      by_currency: group("currency"),
      price_times,
      issues,
    },
    initial_capital: "1000000.00",
    total_assets_cny: assets,
    pnl_cny: assets === null ? null : money(new D(assets).minus(1_000_000)).toFixed(2),
    valuation_status:
      assets === null ? "行情缺失或过期" : positions.length ? "参考估值，持仓收益待核对" : "当前无持仓",
    cash,
    positions,
    worker: ctx.worker ?? initialWorker,
    warnings,
  };
  const prices = Object.fromEntries(
    positions.filter((p) => p.market_price !== null).map((p) => [p.symbol, p.market_price!]),
  );
  return {
    result,
    valuation: { total: assets, prices, rates: rates as Record<string, string>, times: price_times },
    status: missing ? ("missing" as const) : stale ? ("stale" as const) : ("complete" as const),
  };
}
const cache = new WeakMap<LedgerStore, { state: string; value: ValuedState }>();
export function cachedValuation(store: LedgerStore, state: LedgerState, now: string): ValuedState | null {
  const record = cache.get(store);
  if (!record || record.state !== JSON.stringify(state)) return null;
  const age = micros(now) - micros(record.value.at);
  return age >= 0 && age <= 60_000_000 ? record.value : null;
}
export async function readValuation(store: LedgerStore, ctx: AssetContext, now: string, withDisplay = true) {
  const { state, actions } = store.snapshot((c) => {
    const state = c.state();
    return {
      state,
      actions: c
        .all<{ data: string }>("SELECT data FROM adjustments WHERE round_id=?", state.id)
        .map((r) => JSON.parse(r.data) as Action),
    };
  });
  return { state, ...(await value(state, actions, withDisplay ? ctx : { ...ctx, display: undefined }, now)) };
}
function dailyChange(store: LedgerStore, round: string, now: string, assets: string | null) {
  if (assets === null) return null;
  const day = dateInBeijing(now);
  const [row] = store.snapshot((c) =>
    c.all<{ data: string }>("SELECT data FROM snapshots WHERE round_id=? AND day=?", round, day),
  );
  if (!row) return null;
  const point: Snapshot = JSON.parse(row.data);
  const base = point.total_assets_cny;
  if (
    point.round_id !== round || point.day !== day || point.status !== "complete" ||
    !base || !new D(base).gt(0) || dateInBeijing(point.captured_at) !== day ||
    micros(point.captured_at) > micros(now)
  ) return null;
  const amount = money(new D(assets).minus(base)).toFixed(2);
  return {
    since: point.captured_at,
    amount_cny: amount,
    percent: new D(amount).times(100).div(base).toFixed(2),
  };
}

export async function portfolio(store: LedgerStore, ctx: AssetContext, now: string) {
  for (let n = 0; n < 3; n++) {
    const { state, result, valuation } = await readValuation(store, ctx, now);
    const encoded = JSON.stringify(state);
    if (store.snapshot((c) => JSON.stringify(c.state())) === encoded) {
      cache.set(store, { state: encoded, value: { at: now, valuation } });
      return { ...result, daily_change: dailyChange(store, state.id, now, result.total_assets_cny) };
    }
  }
  throw new DomainError("valuation_changed", "账户正在变化，请刷新重试", 409);
}

function summaryState(store: LedgerStore, now: string) {
  const day = dateInBeijing(now);
  return store.snapshot((c) => {
    const [round] = c.all<{ id: string; data: string }>("SELECT id,data FROM rounds WHERE active=1");
    const actions = c.all("SELECT data FROM adjustments WHERE round_id=? ORDER BY id", round.id);
    const baseline = c.all("SELECT data FROM snapshots WHERE round_id=? AND day=?", round.id, day);
    return JSON.stringify([round.data, actions, day, baseline]);
  });
}

const utcSeconds = (at: string) => new Date(at).toISOString().slice(0, 19) + "Z";
function summarize(store: LedgerStore, view: Awaited<ReturnType<typeof readValuation>>, now: string) {
  const { result, status } = view;
  const { positions, total_assets_cny, pnl_cny } = result;
  const daily = dailyChange(store, result.round_id, now, total_assets_cny);
  const phases = [...new Set(positions.map((p) => p.market))].map((m) => projectMarket(m, now).phase);
  const oldest = positions.reduce<string | null>((old, { price_time }) =>
    price_time && (!old || micros(price_time) < micros(old)) ? price_time : old, null);
  return {
    currency: "CNY",
    total_assets_cny,
    daily_change_cny: daily?.amount_cny ?? null,
    daily_change_pct: daily?.percent ?? null,
    daily_change_since: daily ? utcSeconds(daily.since) : null,
    pnl_cny,
    pnl_pct: pnl_cny === null ? null : new D(pnl_cny).times(100).div(result.initial_capital).toFixed(2),
    position_count: positions.length,
    valuation_status: status,
    market_status: !phases.length ? null : phases.includes("supported") ? "open"
      : phases.includes("unknown") ? "unknown" : "closed",
    as_of: status === "complete" && oldest ? utcSeconds(oldest) : null,
    sampled_at: utcSeconds(now),
  } as const;
}

const summaries = new WeakMap<LedgerStore, { state: string; at: number; data: ReturnType<typeof summarize> }>();
export async function summary(store: LedgerStore, ctx: AssetContext, now: string) {
  const at = micros(now);
  let state = summaryState(store, now);
  const cached = summaries.get(store);
  if (cached?.state === state && at >= cached.at && at - cached.at < 60_000_000) return cached.data;
  for (let attempt = 0; attempt < 3; attempt++) {
    const view = await readValuation(store, ctx, now, false);
    const current = summaryState(store, now);
    if (current === state) {
      const data = summarize(store, view, now);
      summaries.set(store, { state, at, data });
      return data;
    }
    state = current;
  }
  throw new DomainError("valuation_busy", "账户正在变化，请稍后重试", 503);
}
