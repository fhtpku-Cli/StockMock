import { DomainError } from "../errors";
import { D, FEE, available, availableText, execution, money, sellable } from "./accounting";
import {
  micros,
  type Item,
  type OrderInput,
  type LedgerState,
  type StoredOrder,
  type Context,
  type TradingCalendar,
} from "./types";
export function checkRound(request: OrderInput, id: string) {
  if (request.expected_round_id && request.expected_round_id !== id)
    throw new DomainError("round_changed", "草稿所属练习轮次已变化，请刷新后重新建立委托");
}
export function maxQuantity(item: Item, type: OrderInput["order_type"]) {
  if (item.market !== "CN") return 10_000_000;
  if (item.kind === "stock" && item.symbol.startsWith("688")) return type === "market" ? 50_000 : 100_000;
  if (item.kind === "stock" && /^30[01]/.test(item.symbol)) return type === "market" ? 150_000 : 300_000;
  return 1_000_000;
}
export function buildOrder(
  item: Item,
  state: LedgerState,
  r: OrderInput,
  ctx: Context,
  cal: TradingCalendar,
): StoredOrder {
  checkRound(r, state.id);
  const { quote, rate, reference, now } = ctx;
  const max = maxQuantity(item, r.order_type);
  if (r.quantity > max) throw new DomainError("quantity_limit", `该委托类型每笔最多 ${max} 股，请分笔操作`, 422);
  const minimum = item.min_buy_quantity || item.lot_size,
    step = item.quantity_step || item.lot_size;
  const held = state.lots.reduce((n, l) => (l.symbol === item.symbol ? n + l.quantity : n), 0);
  if (
    !(r.side === "sell" && r.quantity === held && item.market !== "HK") &&
    (r.quantity % step || r.quantity < minimum)
  ) {
    throw new DomainError(
      "invalid_lot",
      `每笔最少 ${minimum} 股，数量按 ${step} 股递增；${item.market === "HK" ? "港股暂不支持零股" : "零股仅可一次卖清"}`,
      422,
    );
  }
  const [opening, closing] = cal.window(item, now);
  const buy = r.side === "buy";
  let bound: string;
  if (r.order_type === "limit") {
    if (!r.limit_price) throw new DomainError("invalid_price", "请输入限价", 422);
    const tick = cal.tickSize(item, r.limit_price);
    if (!new D(r.limit_price).mod(tick).isZero())
      throw new DomainError("invalid_price", `请输入符合 ${tick} 步长的限价`, 422);
    bound = r.limit_price;
  } else {
    if (!cal.isOpen(item, now)) throw new DomainError("market_closed", "市价模拟只在常规连续交易时段受理");
    const round = (v: InstanceType<typeof D>) => {
      const step = cal.tickSize(item, v.toFixed()),
        places = new D(step).decimalPlaces();
      return v
        .div(step)
        .toDecimalPlaces(0, buy ? D.ROUND_FLOOR : D.ROUND_CEIL)
        .times(step)
        .toFixed(places);
    };
    bound = round(new D(round(new D(quote.price).times(buy ? "1.02" : ".98"))));
  }
  let lower = null,
    upper = null;
  if (reference !== null) {
    if (item.price_limit_ratio == null)
      throw new DomainError("unsupported_price_limit", "缺少已核验日价格范围，不受理该证券");
    const fraction = new D(item.price_limit_ratio),
      tick = new D(item.tick_size);
    const daily = (factor: InstanceType<typeof D>) =>
      new D(reference).times(factor).div(tick).toDecimalPlaces(0, D.ROUND_HALF_UP).times(tick).toFixed(tick.dp());
    lower = daily(new D(1).minus(fraction));
    upper = daily(new D(1).plus(fraction));
    if (r.order_type === "limit" && (new D(bound).lt(lower) || new D(bound).gt(upper)))
      throw new DomainError("daily_price_limit", "限价超过本标的已支持的日价格范围");
  }
  const activeAt = micros(now) >= micros(opening) ? now : opening;
  const fx = rate?.cny_per_unit ?? "1";
  let cny = "0",
    foreign = "0";
  if (buy) {
    if (item.settlement_days > 0) cal.sellableTime(item, activeAt);
    const { gross, fee } = execution(bound, r.quantity);
    const total = D.max(money(new D(bound).times(r.quantity).times(new D(1).plus(FEE)), true), gross.plus(fee));
    if (item.currency !== "CNY") {
      const availableCash = available(state, item.currency);
      foreign = total.lte(availableCash) ? total.toFixed(2) : availableText(state, item.currency);
      if (total.gt(foreign) && !rate)
        throw new DomainError("fx_unavailable", "需自动换汇，但参考汇率不可用或过期");
    }
    cny = money(total.minus(foreign).times(fx), true).toFixed(2);
    if (available(state, "CNY").lt(cny))
      throw new DomainError("insufficient_funds", "可用资金不足，其他委托占用的资金不能重复使用");
  } else if (sellable(state, item.symbol, now) < r.quantity)
    throw new DomainError("insufficient_shares", "可卖持仓不足，可能尚未到可卖交易日或被其他委托占用");
  return {
    request_id: r.request_id,
    symbol: r.symbol,
    side: r.side,
    order_type: r.order_type,
    quantity: r.quantity,
    limit_price: r.limit_price,
    reason: r.reason,
    target_price: r.target_price,
    stop_price: r.stop_price,
    plan_id: null,
    plan_version: null,
    plan_snapshot: null,
    id: crypto.randomUUID(),
    price_bound: bound,
    created_at: now,
    active_at: activeAt,
    expires_at: closing,
    status: "accepted",
    status_reason: "等待下单后的有效市场样本",
    cancel_at: null,
    filled_at: null,
    confirmed_at: null,
    fill_price: null,
    fill_observation: null,
    fee: null,
    cost_basis: null,
    realized_pnl: null,
    currency: item.currency,
    reserved_cny: cny,
    reserved_foreign: foreign,
    fx_rate: fx,
    fx_source: rate?.source ?? "",
    fx_time: rate?.market_time ?? null,
    source: quote.source,
    last_sample_at: null,
    daily_lower: lower,
    daily_upper: upper,
  };
}
