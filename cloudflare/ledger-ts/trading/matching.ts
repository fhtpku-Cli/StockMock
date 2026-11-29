import { DomainError } from "../errors";
import { D, fill } from "./accounting";
import {
  active,
  FIVE_MIN,
  micros,
  previousMicro,
  TWENTY_MIN,
  type Item,
  type LedgerState,
  type StoredOrder,
  type Sample,
  type TradingCalendar,
} from "./types";
export function validateBatch(samples: readonly Sample[]) {
  if (new Set(samples.map((s) => micros(s.market_time))).size !== samples.length)
    throw new DomainError("duplicate_samples", "重复市场区间，拒绝整批撮合", 503);
}
function valid(s: Sample, now: string) {
  const end = micros(s.market_time),
    fetched = micros(s.retrieved_at),
    price = new D(s.price),
    volume = new D(s.volume ?? 0);
  return (
    s.interval_start !== null &&
    end - micros(s.interval_start) === FIVE_MIN &&
    end % FIVE_MIN === 0 &&
    end <= fetched &&
    fetched <= micros(now) &&
    s.tradable &&
    price.isFinite() &&
    price.gt(0) &&
    volume.isFinite() &&
    volume.gt(0)
  );
}
function cutoff(order: StoredOrder) {
  return order.cancel_at && micros(order.cancel_at) < micros(order.expires_at)
    ? order.cancel_at
    : order.expires_at;
}
function ended(order: StoredOrder, reason: string, now: string): StoredOrder {
  return {
    ...order,
    status: order.cancel_at && micros(order.cancel_at) <= micros(order.expires_at) ? "cancelled" : "expired",
    status_reason: reason,
    confirmed_at: now,
  };
}
function advance(
  state: LedgerState,
  o: StoredOrder,
  item: Item,
  s: Sample,
  now: string,
  cal: TradingCalendar,
): StoredOrder {
  const event = micros(s.market_time);
  if (
    s.symbol !== o.symbol ||
    s.source !== o.source ||
    s.currency !== item.currency ||
    (o.last_sample_at && event <= micros(o.last_sample_at))
  )
    return o;
  if (event > micros(cutoff(o))) return ended(o, "已采集数据推进至委托截止，释放占用", now);
  const updated = { ...o, last_sample_at: s.market_time };
  if (
    event <= micros(o.created_at) ||
    event <= micros(o.active_at) ||
    micros(s.interval_start!) < micros(o.active_at) ||
    !cal.isOpen(item, previousMicro(s.market_time)) ||
    !cal.isOpen(item, s.interval_start!)
  )
    return updated;
  const price = new D(s.price),
    buy = o.side === "buy";
  const blocked =
    !!o.daily_lower &&
    !!o.daily_upper &&
    (price.lt(o.daily_lower) || price.gt(o.daily_upper) || price.eq(buy ? o.daily_upper : o.daily_lower));
  if (!blocked && (buy ? price.lte(o.price_bound) : price.gte(o.price_bound)))
    return fill(state, updated, item, s, now, cal);
  if (o.order_type === "limit") return updated;
  return {
    ...updated,
    status: "terminated",
    confirmed_at: now,
    status_reason: blocked ? "样本处于不支持的日价格边界，无盘口不能确认成交" : "首个有效样本超出 2% 保护范围",
  };
}
function confirm(o: StoredOrder, item: Item, now: string, allowTimeout: boolean, cal: TradingCalendar) {
  const end = cutoff(o);
  if (micros(now) < micros(end)) return o;
  const last = cal.lastCandidateEnd(item, o.active_at, end);
  if (!last) return ended(o, "截止前没有可成交的完整区间", now);
  if (o.last_sample_at && micros(o.last_sample_at) >= micros(last))
    return ended(o, "截止前全部可成交区间已处理，未满足条件", now);
  if (allowTimeout && micros(now) > micros(last) + TWENTY_MIN)
    return {
      ...o,
      status: "terminated" as const,
      status_reason: "数据不足，未确认成交；释放占用，不回填迟到数据",
      confirmed_at: now,
    };
  return o;
}
export function processSymbol(
  state: LedgerState,
  item: Item,
  samples: readonly Sample[],
  now: string,
  cal: TradingCalendar,
  allowTimeout = true,
) {
  validateBatch(samples);
  const ordered = item.tradable
    ? samples.filter((s) => valid(s, now)).sort((a, b) => micros(a.market_time) - micros(b.market_time))
    : [];
  state.orders = state.orders.map((original) => {
    if (original.symbol !== item.symbol || !active(original)) return original;
    let o = original;
    try {
      for (const s of ordered) {
        o = advance(state, o, item, s, now, cal);
        if (!active(o)) return o;
      }
      return confirm(o, item, now, allowTimeout, cal);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return {
        ...o,
        status: "terminated",
        confirmed_at: now,
        status_reason: `成交校验未通过（${error.code}），未成交并释放占用`,
      };
    }
  });
}
