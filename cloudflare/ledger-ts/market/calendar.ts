import tables from "./calendar-data.json";
import { DomainError } from "../errors";

export type Market = keyof typeof tables;
type Item = { market: Market };
const dayMs = 86_400_000;
const step = 300_000;
const utc = (ms: number) => new Date(ms).toISOString();
const dates = Object.fromEntries(
  Object.entries(tables).map(([id, t]) => [
    id,
    new Intl.DateTimeFormat("en-CA", {
      timeZone: t.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }),
  ]),
) as Record<Market, Intl.DateTimeFormat>;
const limits = Object.fromEntries(
  Object.entries(tables).map(([market, t]) => [
    market,
    [t.days.search(/[A-Z]/), t.days.length - 1 - (t.days.match(/\.*$/)?.[0].length ?? 0)],
  ]),
) as Record<Market, [number, number]>;
function unavailable(): never {
  throw new DomainError("calendar_unavailable", "交易日历未覆盖此日期，暂停受理");
}

export function localDay(market: Market, at: number): string {
  const p = dates[market].formatToParts(at);
  return ["year", "month", "day"].map((k) => p.find((x) => x.type === k)!.value).join("-");
}

/** 支持区间的开闭点都是整分钟；候选起点仍保留输入的微秒精度。 */
function afterWholeMillisecond(input: string): boolean {
  return /\.\d{3}(\d+)/.exec(input)?.[1].match(/[1-9]/) != null;
}

function exchange(market: Market, ms: number, direction: 1 | -1 = 1) {
  const t = tables[market];
  const first = Date.parse(t.first);
  const dayIndex = (Date.parse(localDay(market, ms)) - first) / dayMs;
  const [firstTrading, lastTrading] = limits[market];
  const resolve = (index: number, shift: 1 | -1) => {
    if (!Number.isInteger(index) || index < firstTrading || index > lastTrading) unavailable();
    while (t.days[index] === ".") index += shift;
    if (index < firstTrading || index > lastTrading) unavailable();
    const day = first + index * dayMs;
    const [open, lunch, restart, close] = t.schedules[t.days.charCodeAt(index) - 65];
    const at = (minute: number) => day + minute * 60_000;
    return {
      index,
      day,
      opening: at(open!),
      closing: at(close!),
      lunch: lunch == null ? null : at(lunch),
      restart: restart == null ? null : at(restart),
    };
  };
  return { session: resolve(dayIndex, direction), resolve };
}
export function window(item: Item, at: string): [string, string] {
  const ms = Date.parse(at),
    cal = exchange(item.market, ms),
    trim = item.market === "CN" ? 180_000 : 0;
  const s = ms >= cal.session.closing - trim ? cal.resolve(cal.session.index + 1, 1) : cal.session;
  return [utc(s.opening), utc(s.closing - trim)];
}
export function isOpen(item: Item, at: string): boolean {
  const ms = Date.parse(at);
  try {
    const s = exchange(item.market, ms).session;
    return (
      ms >= s.opening &&
      ms < s.closing - (item.market === "CN" ? 180_000 : 0) &&
      (s.lunch === null || s.restart === null || ms < s.lunch || ms >= s.restart)
    );
  } catch (e) {
    if (e instanceof DomainError) return false;
    throw e;
  }
}
export function segmentStart(item: Item, at: string): string | null {
  if (!isOpen(item, at)) return null;
  const s = exchange(item.market, Date.parse(at)).session;
  return utc(s.restart !== null && Date.parse(at) >= s.restart ? s.restart : s.opening);
}
export function priorSessionDay(item: Item, at: string): string {
  const cal = exchange(item.market, Date.parse(at));
  return utc(cal.resolve(cal.session.index - 1, -1).day).slice(0, 10);
}
export function priorSessionClose(item: Item, at: string): string {
  const cal = exchange(item.market, Date.parse(at));
  return utc(cal.resolve(cal.session.index - 1, -1).closing);
}
export function previousSegmentEnd(item: Item, at: string): string | null {
  if (!isOpen(item, at)) return null;
  const cal = exchange(item.market, Date.parse(at)),
    s = cal.session;
  if (s.lunch !== null && s.restart !== null && Date.parse(at) >= s.restart) return utc(s.lunch);
  return utc(cal.resolve(s.index - 1, -1).closing - (item.market === "CN" ? 180_000 : 0));
}
export function sellableTime(item: Item & { settlement_days: number }, event: string): string {
  if (!item.settlement_days) return event;
  const close = Date.parse(window(item, event)[1]);
  return window(item, utc(close + 1_000))[0];
}
export function lastCandidateEnd(item: Item, active: string, cutoff: string): string | null {
  const min = Date.parse(active) + (afterWholeMillisecond(active) ? 1 : 0);
  for (let end = Math.floor(Date.parse(cutoff) / step) * step; end - step >= min; end -= step)
    if (isOpen(item, utc(end - step)) && isOpen(item, utc(end - 1))) return utc(end);
  return null;
}
export function firstCandidateInterval(item: Item, active: string, cutoff: string): [string, string] | null {
  const first = Date.parse(active),
    last = Date.parse(cutoff);
  exchange(item.market, first);
  exchange(item.market, last, -1);
  for (
    let start = Math.ceil((first + (afterWholeMillisecond(active) ? 1 : 0)) / step) * step;
    start + step <= last;
    start += step
  )
    if (isOpen(item, utc(start)) && isOpen(item, utc(start + step - 1)))
      return [utc(start), utc(start + step)];
  return null;
}

export function sessionOnOrBefore(market: Market, at: string) {
  const cal = exchange(market, Date.parse(at), -1),
    s = cal.session;
  const prev = s.index === limits[market][0] ? null : cal.resolve(s.index - 1, -1);
  return {
    day: utc(s.day).slice(0, 10),
    open: utc(s.opening),
    close: utc(s.closing),
    lunch: s.lunch === null ? null : utc(s.lunch),
    previousDay: prev ? utc(prev.day).slice(0, 10) : null,
    previousClose: prev ? utc(prev.closing) : null,
  };
}

type Period = { start: string; end: string };
type Phase =
  | "supported"
  | "before_open"
  | "break"
  | "unsupported_closing"
  | "after_hours"
  | "non_session_day"
  | "unknown";
export function projectMarket(market: Market, at: string) {
  const ms = Date.parse(at),
    market_date = localDay(market, ms);
  let phase: Phase = "unknown",
    current_period: Period | null = null,
    next_period: Period | null = null;
  try {
    const cal = exchange(market, ms),
      s = cal.session;
    const periods = (x: typeof s): Period[] => {
      const close = utc(x.closing - (market === "CN" ? 180_000 : 0));
      if (x.lunch === null || x.restart === null) return [{ start: utc(x.opening), end: close }];
      return [
        { start: utc(x.opening), end: utc(x.lunch) },
        { start: utc(x.restart), end: close },
      ];
    };
    const today = periods(s);
    if (utc(s.day).slice(0, 10) !== market_date) {
      phase = "non_session_day";
      next_period = today[0];
    } else {
      current_period = today.find((x) => Date.parse(x.start) <= ms && ms < Date.parse(x.end)) ?? null;
      next_period = today.find((x) => Date.parse(x.start) > ms) ?? null;
      phase = current_period
        ? "supported"
        : ms < s.opening
          ? "before_open"
          : ms < Date.parse(today.at(-1)!.end)
            ? "break"
            : ms < s.closing
              ? "unsupported_closing"
              : "after_hours";
      if (!next_period) {
        try {
          next_period = periods(cal.resolve(s.index + 1, 1))[0];
        } catch (e) {
          if (!(e instanceof DomainError)) throw e;
        }
      }
    }
  } catch (e) {
    if (!(e instanceof DomainError)) throw e;
  }
  return {
    market,
    as_of: at,
    market_timezone: tables[market].timezone,
    market_date,
    phase,
    current_period,
    next_period,
    reason: phase === "unknown" ? "calendar_unavailable" : null,
  };
}
