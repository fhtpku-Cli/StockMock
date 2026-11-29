import { Decimal } from "decimal.js";
import type { Market } from "./calendar";
import { MarketDataError, type Identity, type Currency } from "./rules";

export interface Quote {
  symbol: string;
  price: string;
  currency: Currency;
  market_time: string;
  retrieved_at: string;
  source: string;
  tradable: boolean;
  interval_start: string | null;
  volume: string | null;
}
export interface Bar {
  symbol: string;
  day: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  currency: Currency;
  market_time: string;
  retrieved_at: string;
  source: string;
}
export interface FxRate {
  currency: Currency;
  cny_per_unit: string;
  market_time: string;
  retrieved_at: string;
  source: string;
}
const FxDecimal = Decimal.clone({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN });
const numPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function invalid(code: string, detail: string): never {
  throw new MarketDataError(code, detail);
}
function parse<T>(symbol: string, fn: () => T, code = "invalid_response"): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof MarketDataError) throw e;
    return invalid(code, symbol);
  }
}
/** JSON 数值保留来源的十进制文本，避免先经过二进制浮点。 */
function payload(raw: string): unknown {
  return JSON.parse(raw, (_key: string, value: unknown, token?: {source: string}) => {
    if(typeof value !== "number") return value;
    if(!token) throw new Error("JSON 数值缺少原文");
    return token.source;
  });
}
function record(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("object");
  return raw as Record<string, unknown>;
}
function number(raw: unknown): Decimal {
  if (typeof raw !== "string" || !numPattern.test(raw.trim())) throw new Error("decimal");
  const result = new Decimal(raw.trim());
  if (!result.isFinite()) throw new Error("decimal");
  return result;
}
const utc = (epoch: number) => new Date(epoch).toISOString();
const usZone = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  timeZoneName: "shortOffset",
  hour: "numeric",
});

function naive(date: string, clock = "00:00:00"): number {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d:\d\d$/.test(clock)) throw new Error("timestamp");
  const iso = date + "T" + clock,
    ms = Date.parse(iso + "Z");
  if (!Number.isFinite(ms) || utc(ms).slice(0, 19) !== iso) throw new Error("timestamp");
  return ms;
}
function zoned(day: string, clock: string, market: Market): number {
  const ms = naive(day, clock);
  if (market !== "US") return ms - 8 * 3_600_000;
  const at = ms + 4 * 3_600_000;
  const offset = usZone.formatToParts(at).find((x) => x.type === "timeZoneName")?.value;
  if (offset !== "GMT-5" && offset !== "GMT-4") throw new Error("timezone");
  return ms + (offset === "GMT-4" ? 4 : 5) * 3_600_000;
}
export function snapshot(raw: Uint8Array, item: Identity, retrieved_at: string) {
  return parse(item.symbol, () => {
    const text = new TextDecoder("gb18030", { fatal: true, ignoreBOM: true }).decode(raw).trim();
    const prefix = "v_" + item.provider_code + '="';
    if (!text.startsWith(prefix) || !text.endsWith('";')) return invalid("invalid_response", item.symbol);
    const fields = text.slice(prefix.length, -2).split("~");
    if (item.currency === "CNY" && /ST|退/i.test(fields[1]))
      return invalid("unsupported_instrument_status", item.symbol);
    const price = number(fields[3]);
    const match = {
      CN: /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/,
      HK: /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d)$/,
      US: /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/,
    }[item.market].exec(fields[30]);
    if (!match) return invalid("invalid_response", item.symbol);
    const stamp = zoned(match.slice(1, 4).join("-"), match.slice(4, 7).join(":"), item.market);
    if (!price.gt(0) || stamp > Date.parse(retrieved_at) + 60_000)
      return invalid("invalid_quote", item.symbol);
    let previous_close: string | null = null;
    try {
      if (number(fields[4]).gt(0)) previous_close = fields[4].trim();
    } catch {
      /* 昨收缺失不影响同次快照。 */
    }
    const quote: Quote = {
      symbol: item.symbol,
      price: fields[3].trim(),
      currency: item.currency,
      market_time: utc(stamp),
      retrieved_at,
      source: "tencent-public",
      tradable: false,
      interval_start: null,
      volume: null,
    };
    return { quote, previous_close };
  });
}
interface OHLC {
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}
function ohlc(
  open: unknown,
  high: unknown,
  low: unknown,
  close: unknown,
  volume: unknown,
  code: string,
  symbol: string,
): OHLC {
  const [o, h, l, c, v] = [open, high, low, close, volume].map(number);
  if (l.lte(0) || l.gt(o) || l.gt(c) || h.lt(o) || h.lt(c) || v.lt(0)) invalid(code, symbol);
  return {
    open: String(open),
    high: String(high),
    low: String(low),
    close: String(close),
    volume: String(volume),
  };
}
export function minutes(raw: string, item: Identity, retrieved_at: string): Quote[] {
  return parse(item.symbol, () => {
    const a = raw.indexOf("(["),
      b = raw.lastIndexOf("]);");
    if (a < 0 || b < a) throw new Error("jsonp");
    const rows = payload(raw.slice(a + 1, b + 1));
    if (!Array.isArray(rows)) throw new Error("rows");
    const seen = new Set<number>(),
      result: Quote[] = [];
    const us = item.market === "US";
    for (const value of rows) {
      const row = record(value);
      const t = us ? row.d : row.day;
      if (typeof t !== "string") throw new Error("time");
      const shape = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$/.exec(t);
      if (!shape) throw new Error("time");
      const stamp = zoned(shape[1], shape[2], item.market);
      const values = us
        ? [row.o, row.h, row.l, row.c, row.v]
        : [row.open, row.high, row.low, row.close, row.volume];
      if (values.slice(0, 4).some((v) => number(v).lte(0)) || number(values[4]).lt(0))
        throw new Error("bounds");
      if (shape[4] && !us) invalid("invalid_bar", item.symbol);
      if (shape[4] || /[1-9]/.test(shape[3] ?? "") || stamp % 300_000)
        invalid("invalid_bar_time", item.symbol);
      const prices = ohlc(values[0], values[1], values[2], values[3], values[4], "invalid_bar", item.symbol);
      if (seen.has(stamp)) invalid(us ? "invalid_bar" : "duplicate_bar", item.symbol);
      seen.add(stamp);
      const weekday = new Date(naive(shape[1])).getUTCDay();
      if (
        (us && (weekday === 0 || weekday === 6 || shape[2] < "09:35:00" || shape[2] > "16:00:00")) ||
        stamp > Date.parse(retrieved_at) ||
        number(prices.volume).isZero()
      )
        continue;
      result.push({
        symbol: item.symbol,
        price: prices.close,
        currency: item.currency,
        market_time: utc(stamp),
        retrieved_at,
        source: us ? "sina-us-5m" : "sina-public-5m",
        tradable: true,
        interval_start: utc(stamp - 300_000),
        volume: prices.volume,
      });
    }
    return result.sort((a, b) => a.market_time.localeCompare(b.market_time));
  });
}
export function historyRows(raw: string, item: Identity, retrieved_at: string): Bar[] {
  return parse(item.symbol, () => {
    const source = record(payload(raw));
    if (typeof source.code !== "string" || !/^[+-]?\d+$/.test(source.code)) throw new Error("code");
    const records = record(source.data);
    for (const value of Object.values(records)) {
      const day = record(value).day;
      if (day !== undefined && (!Array.isArray(day) || day.some((r) => !Array.isArray(r))))
        throw new Error("history");
    }
    const rows =
      records[item.provider_code] === undefined ? undefined : record(records[item.provider_code]).day;
    if (Number(source.code) !== 0 || !Array.isArray(rows) || !rows.length)
      invalid("history_unavailable", item.symbol);
    return rows.map((row) => {
      if (!Array.isArray(row) || row.length < 6) throw new Error("row");
      const [day, o, c, h, l, v] = row;
      return {
        ...ohlc(o, h, l, c, v, "invalid_bar", item.symbol),
        symbol: item.symbol,
        day,
        currency: item.currency,
        market_time: utc(zoned(day, "00:00:00", item.market)),
        retrieved_at,
        source: "tencent-public",
      };
    });
  });
}
export function usHistory(raw: string, item: Identity, retrieved_at: string): Bar[] {
  return parse(
    item.symbol,
    () => {
      const rows = payload(raw);
      if (!Array.isArray(rows)) throw new Error("rows");
      const seen = new Set<string>(),
        bars: Bar[] = [];
      for (const value of rows) {
        const r = record(value);
        if ([r.open, r.high, r.low, r.close].some((v) => number(v).lte(0)) || number(r.volume).lt(0))
          throw new Error("bounds");
        if (typeof r.date !== "string") throw new Error("date");
        const valid = /^(\d{4}-\d\d-\d\d)T00:00:00(?:\.0+)?(?:Z|\+00:00)$/.exec(r.date);
        if (!valid) invalid("invalid_daily_date", item.symbol);
        const day = valid[1],
          stamp = naive(day);
        if (seen.has(day)) invalid("invalid_daily_bar", item.symbol);
        seen.add(day);
        const values = ohlc(r.open, r.high, r.low, r.close, r.volume, "invalid_daily_bar", item.symbol);
        if (zoned(day, "16:00:00", "US") <= Date.parse(retrieved_at))
          bars.push({
            ...values,
            symbol: item.symbol,
            day,
            currency: "USD",
            market_time: utc(stamp),
            retrieved_at,
            source: "sina-us-daily-raw",
          });
      }
      if (!bars.length) invalid("empty_history", item.symbol);
      return bars.sort((a, b) => a.day.localeCompare(b.day));
    },
    "invalid_daily_decoded",
  );
}
export function fxRows(raw: string, retrieved_at: string): FxRate[] {
  return parse("FX", () => {
    const rows = payload(raw);
    if (!Array.isArray(rows)) throw new Error("rows");
    const data = rows.map((value) => {
      const r = record(value);
      if (
        r.base !== "CNY" ||
        (r.quote !== "USD" && r.quote !== "HKD") ||
        typeof r.rate !== "string" ||
        number(r.rate).lte(0) ||
        typeof r.date !== "string"
      )
        throw new Error("fx");
      naive(r.date);
      return { quote: r.quote as "USD" | "HKD", date: r.date, rate: r.rate };
    });
    if (data.length !== 2 || data[0].quote === data[1].quote) invalid("incomplete_fx", "HKD/USD");
    const day = data[0].date;
    if (day !== data[1].date || day > utc(Date.parse(retrieved_at)).slice(0, 10))
      invalid("invalid_fx_date", "HKD/USD");
    const market_time = utc(naive(day));
    return [
      { currency: "CNY", cny_per_unit: "1", market_time, retrieved_at, source: "currency-identity" },
      ...data.map((r) => ({
        currency: r.quote,
        cny_per_unit: new FxDecimal(1).div(r.rate).toString(),
        market_time,
        retrieved_at,
        source: "frankfurter-v2-daily",
      })),
    ];
  });
}
