import Decimal from "decimal.js";
import { DomainError } from "../errors";
import {
  active,
  micros,
  type Currency,
  type Item,
  type LedgerState,
  type Sample,
  type StoredOrder,
  type TradingCalendar,
} from "./types";
export const D = Decimal.clone({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN });
export const FEE = "0.0005";
export const money = (v: Decimal.Value, reserve = false) =>
  new D(v).toDecimalPlaces(2, reserve ? D.ROUND_CEIL : D.ROUND_HALF_UP);
export function execution(price: string, quantity: number) {
  const gross = money(new D(price).times(quantity));
  return { gross, fee: money(gross.times(FEE)) };
}
export function available(state: LedgerState, currency: Currency) {
  return state.orders.reduce(
    (net, o) =>
      active(o) && (currency === "CNY" || currency === o.currency)
        ? net.minus(currency === "CNY" ? o.reserved_cny : o.reserved_foreign)
        : net,
    new D(state.cash[currency]),
  );
}
export function scale(value: string) {
  const [coefficient, exponent] = value.toLowerCase().split("e");
  return Math.max(0, (coefficient.split(".")[1]?.length ?? 0) - Number(exponent ?? 0));
}
export function availableText(state: LedgerState, currency: Currency) {
  const places = state.orders.reduce(
    (n, o) =>
      active(o) && (currency === "CNY" || currency === o.currency)
        ? Math.max(n, scale(currency === "CNY" ? o.reserved_cny : o.reserved_foreign))
        : n,
    scale(state.cash[currency]),
  );
  return available(state, currency).toFixed(places);
}
export function sellable(state: LedgerState, symbol: string, now: string) {
  const held = state.lots.reduce(
    (n, l) => (l.symbol === symbol && micros(l.sellable_at) <= micros(now) ? n + l.quantity : n),
    0,
  );
  return state.orders.reduce(
    (n, o) => (active(o) && o.symbol === symbol && o.side === "sell" ? n - o.quantity : n),
    held,
  );
}
function reduceLots(state: LedgerState, order: StoredOrder, event: string) {
  const selected = state.lots.filter((l) => l.symbol === order.symbol);
  const eligible = selected.filter((l) => micros(l.sellable_at) <= micros(event));
  if (eligible.reduce((n, l) => n + l.quantity, 0) < order.quantity)
    throw new DomainError("shares_unavailable", "可卖数量不足");
  const cost = selected.reduce((n, l) => n.plus(l.cost), new D(0));
  const units = selected.reduce((n, l) => n + l.quantity, 0);
  const removed = money(cost.times(order.quantity).div(units));
  let remaining = order.quantity;
  state.lots = state.lots.flatMap((l) => {
    const take = eligible.includes(l) ? Math.min(remaining, l.quantity) : 0;
    remaining -= take;
    return take === l.quantity ? [] : [{ ...l, quantity: l.quantity - take }];
  });
  const residual = state.lots.filter((l) => l.symbol === order.symbol);
  const net = cost.minus(removed);
  let balance = net;
  for (const lot of residual) {
    const part = lot === residual.at(-1) ? balance : money(net.times(lot.quantity).div(units - order.quantity));
    lot.cost = part.toFixed(2);
    balance = balance.minus(part);
  }
  return removed;
}
export function fill(
  state: LedgerState,
  order: StoredOrder,
  item: Item,
  sample: Sample,
  now: string,
  calendar: TradingCalendar,
): StoredOrder {
  const { gross, fee } = execution(sample.price, order.quantity);
  const event = sample.market_time,
    currency = order.currency;
  const entry = (kind: string, ccy: Currency, amount: Decimal, note: string) => {
    state.ledger.push({
      id: crypto.randomUUID(),
      kind,
      currency: ccy,
      amount: amount.toFixed(2),
      created_at: now,
      order_id: order.id,
      note,
    });
  };
  let costBasis: string | null = null,
    pnl: string | null = null;
  if (order.side === "buy") {
    const cost = gross.plus(fee),
      foreign = D.min(cost, order.reserved_foreign);
    const cny = currency === "CNY" ? cost : money(cost.minus(foreign).times(order.fx_rate));
    if (cny.gt(order.reserved_cny) || cny.gt(state.cash.CNY) || foreign.gt(state.cash[currency]))
      throw new DomainError("reservation_insufficient", "预留资金不足，无法成交");
    const unlock = calendar.sellableTime(item, event);
    if (currency !== "CNY") {
      const converted = cost.minus(foreign);
      state.cash.CNY = new D(state.cash.CNY).minus(cny).toFixed(Math.max(2, scale(state.cash.CNY)));
      state.cash[currency] = new D(state.cash[currency])
        .plus(converted)
        .toFixed(Math.max(2, scale(state.cash[currency]), scale(order.reserved_foreign)));
      if (!converted.isZero()) {
        entry("fx_out", "CNY", cny.neg(), `按委托参考汇率 ${order.fx_rate} 换汇`);
        entry("fx_in", currency, converted, order.fx_source);
      }
    }
    state.cash[currency] = new D(state.cash[currency])
      .minus(cost)
      .toFixed(Math.max(2, scale(state.cash[currency])));
    entry("buy", currency, gross.neg(), order.symbol);
    entry("fee", currency, fee.neg(), "模拟费率 0.05%");
    state.lots.push({
      symbol: order.symbol,
      quantity: order.quantity,
      cost: cost.toFixed(2),
      sellable_at: unlock,
    });
  } else {
    const basis = reduceLots(state, order, event);
    costBasis = basis.toFixed(2);
    pnl = gross.minus(fee).minus(basis).toFixed(2);
    state.cash[currency] = new D(state.cash[currency])
      .plus(gross)
      .minus(fee)
      .toFixed(Math.max(2, scale(state.cash[currency])));
    entry("sell", currency, gross, order.symbol);
    entry("fee", currency, fee.neg(), "模拟费率 0.05%");
  }
  let reason = "按有效市场样本整笔成交；不模拟盘口排队";
  if (order.cancel_at) reason += "；撤单截止前已有满足条件的完整区间，撤单未生效";
  if (micros(now) - micros(event) > 1_200_000_000) {
    const zone = { CN: "Asia/Shanghai", US: "America/New_York", HK: "Asia/Hong_Kong" }[item.market];
    const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: zone }).format(
      new Date(event),
    );
    reason += `；后台延迟处理，按市场时间 ${clock} 的完整区间成交`;
  }
  return {
    ...order,
    status: "filled",
    status_reason: reason,
    filled_at: event,
    confirmed_at: now,
    fill_price: sample.price,
    fee: fee.toFixed(2),
    cost_basis: costBasis,
    realized_pnl: pnl,
    fill_observation: {
      symbol: sample.symbol,
      currency: sample.currency,
      source: sample.source,
      price: sample.price,
      interval_start: sample.interval_start!,
      market_time: event,
      retrieved_at: sample.retrieved_at,
      volume: sample.volume!,
      tradable: true,
    },
  };
}
