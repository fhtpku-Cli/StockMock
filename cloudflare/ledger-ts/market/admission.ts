import { Decimal } from "decimal.js";
import { z } from "zod";
import etfData from "./etf-data.json";
import { MarketClient } from "./client";
import { searchRemote, type Observation } from "./discovery";
import { historyRows } from "./parsers";
import { MarketDataError, type InstrumentRule } from "./rules";

const etfs: Record<string, { source: string; price_limit_ratio: string | null }> = etfData;
const sse = "https://www.sse.com.cn/lawandrules/sselawsrules2025/fund/trading/c/c_20260424_10817739.shtml";
const szse = "https://docs.static.szse.cn/www/lawrules/rule/trade/current/W020260424690713155663.pdf";
const sec = "https://www.sec.gov/newsroom/press-releases/2024-137";
function fail(code: string, detail: string): never {
  throw new MarketDataError(code, detail);
}
const decimal = z
  .union([z.string(), z.number()])
  .transform(String)
  .refine((s) => {
    try {
      const d = new Decimal(s);
      return d.isFinite() && d.gt(0);
    } catch {
      return false;
    }
  });
const schema = z.strictObject({
  symbol: z.string().regex(/^[A-Z0-9.]{1,15}$/),
  name: z.string().min(1).max(80),
  provider_code: z.string().regex(/^(sh|sz|hk|us)[A-Za-z0-9.]{1,12}$/),
  market: z.enum(["CN", "HK", "US"]),
  currency: z.enum(["CNY", "HKD", "USD"]),
  kind: z.enum(["stock", "ETF"]),
  lot_size: z.number().int().positive(),
  tick_size: decimal,
  settlement_days: z.number().int().min(0).max(1),
  tradable: z.boolean(),
  restriction: z.string().min(1),
  price_limit_ratio: decimal
    .refine((s) => new Decimal(s).lte(".2"))
    .nullable()
    .default(null),
  min_buy_quantity: z.number().int().positive().nullable().default(null),
  quantity_step: z.number().int().positive().nullable().default(null),
  tick_rule: z.enum(["fixed", "HK", "US"]).default("fixed"),
  rule_source: z.string().min(1),
  verified_on: z.iso.date(),
});
export function validateRule(value: unknown): InstrumentRule {
  const result = schema.safeParse(value);
  if (!result.success) fail("invalid_instrument_rule", "证券规则字段不完整或格式错误");
  const r = result.data;
  const bad = () => fail("invalid_instrument_rule", r.symbol),
    unsupported = () => fail("unsupported_instrument_class", r.symbol);
  if (r.currency !== ({ CN: "CNY", HK: "HKD", US: "USD" } as const)[r.market]) bad();
  const upper = r.name.toUpperCase();
  if (/^(ST|\*ST|S\*ST)|退|2X|3X|反向|杠杆/.test(upper)) unsupported();
  if (r.market === "US") {
    if (!/^[A-Z]+$/.test(r.symbol)) unsupported();
    if (
      r.provider_code !== "us" + r.symbol ||
      r.lot_size !== 1 ||
      r.tick_rule !== "US" ||
      r.settlement_days !== 0
    )
      bad();
  } else if (r.market === "HK") {
    const m = /^(\d{4,5})\.HK$/.exec(r.symbol);
    if (
      !m ||
      r.provider_code !== "hk" + m[1].padStart(5, "0") ||
      r.tick_rule !== "HK" ||
      r.settlement_days !== 0
    )
      bad();
  } else {
    const m = /^(\d{6})\.(SS|SZ)$/.exec(r.symbol);
    if (!m || r.provider_code !== (m[2] === "SS" ? "sh" : "sz") + m[1]) bad();
    const stock = r.kind === "stock",
      star = stock && r.provider_code.startsWith("sh688"),
      growth = stock && /^sz30[01]/.test(r.provider_code);
    if (!r.price_limit_ratio || (stock && !/^(sh60[0135]|sz00[0123]|sh688|sz30[01])/.test(r.provider_code)))
      unsupported();
    if (stock && !new Decimal(r.price_limit_ratio!).eq(star || growth ? ".2" : ".1")) bad();
    if (
      star
        ? r.min_buy_quantity !== 200 || r.quantity_step !== 1
        : (r.min_buy_quantity !== null && r.min_buy_quantity !== 100) ||
          (r.quantity_step !== null && r.quantity_step !== 100)
    )
      bad();
    if (
      r.settlement_days !== 1 ||
      r.lot_size !== (star ? 1 : 100) ||
      r.tick_rule !== "fixed" ||
      !new Decimal(r.tick_size).eq(stock ? ".01" : ".001")
    )
      bad();
  }
  return r;
}
export function candidateRule(
  item: Observation,
  date = new Date().toISOString().slice(0, 10),
): InstrumentRule {
  if (item.market === "CN" && /^(N|C|ST|\*ST|S\*ST)/i.test(item.name))
    fail("unsupported_instrument_status", item.symbol);
  if (item.market === "HK") fail("market_observation_only", "港股仅供观察，不开放模拟交易");
  const { symbol, name, provider_code, market, currency, kind } = item;
  if (market === "US" && !/^[A-Za-z]+$/.test(symbol))
    fail("unsupported_provider_symbol", "行情供应商未核验此特殊代码，不自动改写映射");
  if (kind === "ETF" && !etfs[symbol])
    fail(
      "unverified_etf_rules",
      market === "CN"
        ? "此 ETF 的投资类别和涨跌幅规则尚未核验"
        : "此 ETF 尚未确认属于非杠杆、非反向普通股票ETF",
    );
  const star = kind === "stock" && provider_code.startsWith("sh688"),
    growth = kind === "stock" && /^sz30[01]/.test(provider_code);
  const us = market === "US";
  return validateRule({
    symbol,
    name,
    provider_code,
    market,
    currency,
    kind,
    lot_size: us || star ? 1 : 100,
    min_buy_quantity: us ? 1 : star ? 200 : 100,
    quantity_step: us || star ? 1 : 100,
    tick_size: us || kind === "stock" ? "0.01" : "0.001",
    settlement_days: us ? 0 : 1,
    tradable: true,
    price_limit_ratio: us
      ? null
      : kind === "ETF"
        ? etfs[symbol].price_limit_ratio
        : star || growth
          ? "0.2"
          : "0.1",
    tick_rule: us ? "US" : "fixed",
    restriction: us
      ? "常规时段整股模拟；≥1美元仅支持0.01价格网格；排除杠杆反向ETF；公司行动人工核对"
      : "仅成熟普通股票及逐项核验的境内股票ETF；排除风险警示、退市及上市初期；公司行动人工核对",
    rule_source: us ? sec : provider_code.startsWith("sh") ? sse : szse,
    verified_on: date,
  });
}
async function verifyPriceLimit(client: MarketClient, r: InstrumentRule) {
  const { bytes } = await client.read("https://qt.gtimg.cn/q=" + r.provider_code, 60, 2_000_000);
  let previous: Decimal, upper: Decimal, lower: Decimal;
  try {
    const text = new TextDecoder("gb18030", { fatal: true, ignoreBOM: true }).decode(bytes).trim(),
      prefix = "v_" + r.provider_code + '="';
    if (!text.startsWith(prefix) || !text.endsWith('";')) throw new Error();
    const fields = text.slice(prefix.length, -2).split("~");
    [previous, upper, lower] = [4, 47, 48].map((i) => new Decimal(fields[i]));
    if (!r.price_limit_ratio || ![previous, upper, lower].every((n) => n.isFinite() && n.gt(0)))
      throw new Error();
  } catch {
    fail("unverified_price_limit", r.symbol);
  }
  const ratio = new Decimal(r.price_limit_ratio!),
    places = new Decimal(r.tick_size).decimalPlaces();
  if (
    !upper.eq(previous.times(ratio.plus(1)).toDecimalPlaces(places, Decimal.ROUND_HALF_UP)) ||
    !lower.eq(previous.times(new Decimal(1).minus(ratio)).toDecimalPlaces(places, Decimal.ROUND_HALF_UP))
  )
    fail("unverified_price_limit", "实际涨跌幅与已核验规则不符，暂不开放");
}
/** 纯取数核验；只有调用者在整段成功返回后才可写入规则。 */
export async function verifyCandidate(
  item: Observation,
  client: MarketClient,
  clock: () => number = Date.now,
): Promise<InstrumentRule> {
  const now = clock(),
    day = (delta: number) => new Date(now + delta * 86400000).toISOString().slice(0, 10);
  candidateRule(item, day(0));
  const query = item.market === "CN" ? item.symbol.split(".")[0] : item.symbol;
  const current = (await searchRemote(client, query)).find((i) => i.symbol === item.symbol);
  if (
    !current ||
    (["provider_code", "market", "currency", "kind"] as const).some((k) => current[k] !== item[k])
  )
    fail("instrument_identity_changed", "实时搜索无法确认相同证券身份和类别");
  const r = candidateRule(current, day(0));
  let history;
  if (r.market === "CN") {
    await verifyPriceLimit(client, r);
    const data = await client.read(
      "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + r.provider_code + ",day,,,252",
      3600,
      2_000_000,
    );
    history = historyRows(new TextDecoder().decode(data.bytes), r, data.retrieved_at);
  } else history = await client.history(r);
  if (
    !history.length ||
    history.some((b) => b.symbol !== r.symbol || b.currency !== r.currency || b.day > day(0))
  )
    fail("unverified_history", r.symbol);
  const days = history.map((b) => b.day).sort();
  if (days[0] > day(-90)) fail("unverified_instrument_maturity", "真实日线无法证明该证券至少90天前已经上市");
  if (days.at(-1)! < day(-7)) fail("stale_history", r.symbol);
  const quote = await client.quote(r);
  if (quote.currency !== r.currency || Date.parse(quote.market_time) < clock() - 7 * 86400000)
    fail("stale_or_mismatched_quote", r.symbol);
  const bars = await client.intraday(r);
  if (
    !bars.length ||
    Date.parse(bars.at(-1)!.market_time) < clock() - 7 * 86400000 ||
    bars.some(
      (b) =>
        b.symbol !== r.symbol ||
        b.currency !== r.currency ||
        !b.tradable ||
        b.interval_start === null ||
        Date.parse(b.interval_start) >= Date.parse(b.market_time) ||
        Date.parse(b.market_time) > Date.parse(b.retrieved_at) ||
        b.volume === null ||
        !new Decimal(b.volume).gt(0),
    )
  )
    fail("unverified_intraday", r.symbol);
  return r;
}
