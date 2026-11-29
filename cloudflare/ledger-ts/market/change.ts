import Decimal from "decimal.js";
import { localDay, sessionOnOrBefore, type Market } from "./calendar";

const D = Decimal.clone({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN });
function scale(value: string): number {
  const [significand, exponent = "0"] = value.toLowerCase().split("e");
  return (significand.split(".")[1]?.length ?? 0) - Number(exponent);
}
function roundedScale(value: Decimal, preferred: number): number {
  if (value.isZero()) return preferred;
  return Math.min(Math.max(value.decimalPlaces(), preferred), 27 - value.e);
}
export type ChangeStatus = "unknown" | "pre_open" | "no_previous_close" | "available";
export function quoteChange(
  market: Market,
  quote: { market_time: string; price: string },
  previous: string | null,
) {
  const empty = {
    previous_close: null as string | null,
    change: null as string | null,
    change_percent: null as string | null,
    change_day: null as string | null,
    change_base_day: null as string | null,
    change_status: "unknown" as ChangeStatus,
  };
  try {
    const s = sessionOnOrBefore(market, quote.market_time);
    const day = localDay(market, Date.parse(quote.market_time));
    if (s.day !== day) return empty;
    if (Date.parse(quote.market_time) < Date.parse(s.open))
      return { ...empty, change_day: day, change_status: "pre_open" as const };
    if (!s.previousDay) return empty;
    const dates = { change_day: day, change_base_day: s.previousDay };
    if (previous === null) return { ...empty, ...dates, change_status: "no_previous_close" as const };
    const delta = new D(quote.price).minus(previous);
    const deltaScale = roundedScale(delta, Math.max(scale(quote.price), scale(previous)));
    const quotient = delta.div(previous);
    const fractionScale = roundedScale(quotient, deltaScale - scale(previous));
    const pct = quotient.times(100);
    return {
      previous_close: previous,
      change: delta.toFixed(Math.max(0, deltaScale)),
      change_percent: pct.toFixed(Math.max(0, roundedScale(pct, fractionScale))),
      ...dates,
      change_status: "available" as const,
    };
  } catch {
    return empty;
  }
}
