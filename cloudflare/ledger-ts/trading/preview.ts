import { DomainError } from "../errors";
import { available, D, execution, FEE, money, sellable } from "./accounting";
import { buildOrder, checkRound, maxQuantity } from "./orders";
import {
  active,
  type Context,
  type Item,
  type LedgerState,
  type OrderInput,
  type StoredOrder,
  type TradingCalendar,
} from "./types";
import { candidateInterval } from "./views";

export interface ValuedState {
  at: string;
  valuation: {
    total: string | null;
    prices: Record<string, string>;
    rates: Record<string, string>;
    times: Record<string, string>;
  };
}
function percent(n: InstanceType<typeof D>, total: string | null) {
  return total && new D(total).gt(0) ? money(n.div(total).times(100)).toFixed(2) : null;
}
export function previewOrder(
  o: StoredOrder,
  r: OrderInput,
  ctx: Context,
  state: LedgerState,
  catalog: readonly Item[],
  calendar: TradingCalendar,
  cached: ValuedState | null,
) {
  const fee = money(new D(o.price_bound).times(o.quantity).times(FEE)),
    buy = o.side === "buy";
  const warnings = ["模拟费用 0.05%；整笔成交；行情可能延迟；公司行动需人工核对"];
  const ccy = o.currency,
    fromCache = cached?.valuation.rates[ccy];
  const rate = ccy === "CNY" ? "1" : (fromCache ?? ctx.rate?.cny_per_unit ?? null);
  const fxSource = ccy === "CNY" ? "人民币原币" : fromCache ? "估值汇率" : rate ? "预览汇率" : null;
  const fxTime =
    ccy === "CNY"
      ? null
      : fromCache
        ? (cached?.valuation.times["FX:" + ccy] ?? null)
        : (ctx.rate?.market_time ?? null);
  const total = cached?.valuation.total ?? null;
  let stopLoss = null;
  if (buy && o.stop_price !== null) {
    const diff = new D(o.price_bound).minus(o.stop_price);
    if (diff.gt(0)) {
      const amount = money(diff.times(o.quantity)).plus(fee).plus(execution(o.stop_price, o.quantity).fee);
      const cny = rate ? money(amount.times(rate)) : null;
      stopLoss = {
        amount: amount.toFixed(2),
        cny: cny?.toFixed(2) ?? null,
        asset_percent: cny ? percent(cny, total) : null,
      };
    } else warnings.push("止损参考价不低于参考买价，暂不估算损失");
  }
  if (r.save_as_plan) {
    warnings.push(
      "提交后将同时创建进行中计划" + (r.plan_review_date ? "，计划复盘日期 " + r.plan_review_date : ""),
    );
    const reached = [];
    if (r.target_price && new D(ctx.quote.price).gte(r.target_price)) reached.push("当前报价已达到目标价");
    if (r.stop_price && new D(ctx.quote.price).lte(r.stop_price)) reached.push("当前报价已达到止损参考价");
    if (reached.length)
      warnings.push(
        ...reached,
        "提交后，报价仍满足条件时会站内提醒。",
        "只认 20 分钟内的交易时段报价：收盘后约 20 分钟内仍按收盘前报价判断，之后要等下次开市。",
      );
  }
  const held = state.lots.reduce((n, l) => (l.symbol === o.symbol ? n + l.quantity : n), 0);
  const impact: {
    status: string;
    current_percent: string | null;
    after_percent: string | null;
    reserved_cny_percent: string | null;
    reserved_foreign_percent: string | null;
    remaining_quantity: number | null;
    active_orders: number;
    valuation_time: string | null;
    quote_time: string;
    fx_source: string | null;
    fx_time: string | null;
  } = {
    status: !cached ? "expired" : !rate ? "missing_fx" : "incomplete",
    current_percent: null,
    after_percent: null,
    reserved_cny_percent: null,
    reserved_foreign_percent: null,
    remaining_quantity: null,
    active_orders: state.orders.filter(active).length,
    valuation_time: cached?.at ?? null,
    quote_time: ctx.quote.market_time,
    fx_source: fxSource,
    fx_time: fxTime,
  };
  const positionPrice = held ? cached?.valuation.prices[o.symbol] : ctx.quote.price;
  if (cached && total && new D(total).gt(0) && rate && positionPrice) {
    const sign = buy ? 1 : -1,
      gross = money(new D(o.order_type === "limit" ? o.price_bound : ctx.quote.price).times(o.quantity));
    const cashDelta = money(gross.times(-sign).minus(fee).times(rate));
    const value = (quantity: number) => money(money(new D(positionPrice).times(quantity)).times(rate));
    const afterTotal = new D(total).plus(cashDelta).plus(value(o.quantity).times(sign));
    const after = percent(value(held + sign * o.quantity), afterTotal.toFixed());
    if (after !== null)
      Object.assign(impact, {
        status: "complete",
        current_percent: percent(value(held), total),
        after_percent: after,
        quote_time: held ? cached.valuation.times[o.symbol] : ctx.quote.market_time,
      });
  }
  if (impact.status !== "complete") {
    if (!buy) impact.remaining_quantity = held - o.quantity;
    else {
      if (new D(o.reserved_cny).gt(0))
        impact.reserved_cny_percent = percent(new D(o.reserved_cny), available(state, "CNY").toFixed());
      if (new D(o.reserved_foreign).gt(0))
        impact.reserved_foreign_percent = percent(new D(o.reserved_foreign), available(state, ccy).toFixed());
    }
  }
  const fx = new D(o.reserved_cny).gt(0) ? ctx.rate : null;
  return {
    active_at: o.active_at,
    expires_at: o.expires_at,
    price_bound: o.price_bound,
    first_candidate_interval: candidateInterval(o, catalog, calendar),
    estimated_fee: fee.toFixed(2),
    reserved_cny: o.reserved_cny,
    reserved_foreign: o.reserved_foreign,
    fx_rate: fx?.cny_per_unit ?? null,
    fx_source: fx?.source ?? null,
    fx_time: fx?.market_time ?? null,
    warnings,
    stop_loss: stopLoss,
    position_impact: impact,
  };
}
export function sizeOrder(
  item: Item,
  state: LedgerState,
  r: OrderInput,
  ctx: Context,
  cal: TradingCalendar,
  percent: number,
) {
  checkRound(r, state.id);
  const step = item.quantity_step || item.lot_size,
    minimum = item.min_buy_quantity || item.lot_size,
    limit = maxQuantity(item, r.order_type);
  const total = state.lots.reduce((n, l) => n + (l.symbol === item.symbol ? l.quantity : 0), 0);
  let maximum = 0;
  if (r.side === "sell") {
    maximum = Math.min(sellable(state, item.symbol, ctx.now), limit);
    if (item.market === "HK" || maximum !== total) {
      maximum = Math.floor(maximum / step) * step;
      if (maximum < minimum) maximum = 0;
    }
  } else {
    let low = 0,
      high = Math.floor(limit / step);
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2),
        quantity = middle * step;
      try {
        if (quantity >= minimum) buildOrder(item, state, { ...r, quantity }, ctx, cal);
        low = middle;
      } catch (error) {
        if (!(error instanceof DomainError) || !["insufficient_funds", "fx_unavailable"].includes(error.code))
          throw error;
        high = middle - 1;
      }
    }
    maximum = low * step >= minimum ? low * step : 0;
  }
  let suggested = percent === 100 ? maximum : Math.floor((maximum * percent) / 100 / step) * step;
  if (suggested < minimum && !(r.side === "sell" && item.market !== "HK" && suggested === total)) suggested = 0;
  return { max_quantity: maximum, suggested_quantity: suggested, quantity_step: step, minimum_quantity: minimum };
}
