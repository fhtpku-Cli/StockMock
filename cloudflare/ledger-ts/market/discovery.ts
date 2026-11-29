import { z } from "zod";
import { DomainError } from "../errors";
import { MarketClient } from "./client";
import { hkCategories } from "./hk-catalog";
import { MarketDataError, type Identity } from "./rules";

export interface Observation extends Identity {
  name: string;
  kind: "stock" | "ETF";
  tradable: false;
  restriction: string;
  lot_size: null;
  tick_size: null;
  min_buy_quantity: null;
  quantity_step: null;
  settlement_days: null;
  price_limit_ratio: null;
  tick_rule: null;
  rule_source: string;
  verified_on: string;
}
const hkURL = "https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx";
const usSchema = z.object({
  QuotationCodeTable: z.object({
    Status: z.coerce.number().int(),
    Data: z
      .array(
        z.object({
          Code: z.string(),
          Name: z.string(),
          Classify: z.string(),
          SecurityType: z.string(),
          TypeUS: z.string(),
          JYS: z.string(),
        }),
      )
      .nullable(),
  }),
});
function observe(id: Identity, name: string, kind: "stock" | "ETF"): Observation {
  return {
    ...id,
    name,
    kind,
    tradable: false,
    restriction:
      id.market === "HK"
        ? "港股仅供观察，暂未开放模拟交易。"
        : "首次模拟买入时核验交易资格，通过后可预览委托。",
    lot_size: null,
    tick_size: null,
    min_buy_quantity: null,
    quantity_step: null,
    settlement_days: null,
    price_limit_ratio: null,
    tick_rule: null,
    rule_source: "",
    verified_on: "",
  };
}
export function parseSearch(raw: Uint8Array): Observation[] {
  let payload: string;
  try {
    const text = new TextDecoder("gb18030", { fatal: true, ignoreBOM: true })
      .decode(raw)
      .trim()
      .replace(/;$/, "");
    if (!text.startsWith("v_hint=")) throw new MarketDataError("invalid_search_response", "搜索响应格式改变");
    payload = z.string().parse(JSON.parse(text.slice(7)));
  } catch (e) {
    if (e instanceof MarketDataError) throw e;
    throw new MarketDataError("invalid_search_response", "搜索响应无法解析");
  }
  const items = new Map<string, Observation>();
  for (const row of payload.split("^")) {
    const fields = row.split("~");
    if (fields.length !== 5) continue;
    const [exchange, code, name, , type] = fields;
    if (!name.trim() || !["GP-A", "GP-A-KCB", "GP", "ETF"].includes(type)) continue;
    const kind = type === "ETF" ? "ETF" : "stock";
    let item: Observation | undefined;
    const suffix = ({ sh: "SS", sz: "SZ", bj: "BJ" } as Record<string, string>)[exchange];
    if (suffix && /^\d{6}$/.test(code) && ["GP-A", "GP-A-KCB", "ETF"].includes(type))
      item = observe(
        { symbol: code + "." + suffix, provider_code: exchange + code, market: "CN", currency: "CNY" },
        name,
        kind,
      );
    if (exchange === "hk" && /^\d{5}$/.test(code) && ["GP", "ETF"].includes(type))
      item = observe(
        { symbol: code + ".HK", provider_code: "hk" + code, market: "HK", currency: "HKD" },
        name,
        kind,
      );
    if (exchange === "us" && ["GP", "ETF"].includes(type)) {
      const symbol = code.replace(/\.(oq|n|am|a)$/i, "").toUpperCase();
      if (/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol))
        item = observe({ symbol, provider_code: "us" + symbol, market: "US", currency: "USD" }, name, kind);
    }
    if (item) items.set(item.symbol, item);
  }
  return [...items.values()];
}
export function parseUSSearch(raw: Uint8Array): Observation[] {
  let table: z.infer<typeof usSchema>["QuotationCodeTable"];
  try {
    table = usSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)),
    ).QuotationCodeTable;
  } catch {
    throw new MarketDataError("invalid_search_response", "美股类别确认失败");
  }
  if (table.Status !== 0) throw new MarketDataError("search_unavailable", "美股搜索暂不可用");
  return (table.Data ?? [])
    .filter(
      (row) =>
        row.Classify === "UsStock" &&
        ["7", "20"].includes(row.SecurityType) &&
        ["1", "5"].includes(row.TypeUS) &&
        ["NASDAQ", "NYSE", "AMEX"].includes(row.JYS) &&
        /^[A-Za-z][A-Za-z0-9.-]{0,14}$/.test(row.Code),
    )
    .map((row) => {
      const symbol = row.Code.toUpperCase();
      return observe(
        { symbol, provider_code: "us" + symbol, market: "US", currency: "USD" },
        row.Name,
        row.TypeUS === "5" ? "ETF" : "stock",
      );
    });
}
export async function searchRemote(client: MarketClient, query: string): Promise<Observation[]> {
  query = query.trim();
  if (!query) return [];
  if ([...query].length > 80 || [...query].some((c) => c.charCodeAt(0) < 32))
    throw new DomainError("invalid_search_query", "请输入 1 至 80 个可见字符", 422);
  const { bytes } = await client.read(
    "https://smartbox.gtimg.cn/s3/?" + new URLSearchParams({ q: query, t: "all" }),
    300,
    2_000_000,
  );
  const items = parseSearch(bytes),
    result = items.filter((i) => i.market === "CN");
  if (items.some((i) => i.market === "US")) {
    const { bytes } = await client.read(
      "https://searchapi.eastmoney.com/api/suggest/get?" +
        new URLSearchParams({ input: query, type: "14", count: "20" }),
      300,
      2_000_000,
    );
    const known = new Set(items.filter((i) => i.market === "US").map((i) => i.symbol));
    result.push(...parseUSSearch(bytes).filter((i) => known.has(i.symbol)));
  }
  if (items.some((i) => i.market === "HK")) {
    const { bytes } = await client.read(hkURL, 86400, 2_000_000);
    const categories = hkCategories(bytes);
    for (const i of items) {
      if (i.market !== "HK") continue;
      const kind = categories.get(i.provider_code.slice(2));
      if (kind) result.push({ ...i, kind });
    }
  }
  return result;
}
export async function lookupRemote(client: MarketClient, symbol: string): Promise<Observation> {
  const query = symbol.replace(/\.(SS|SZ|HK|BJ)$/, "");
  const item = (await searchRemote(client, query)).find((row) => row.symbol === symbol);
  if (!item) throw new DomainError("unknown_instrument", "未找到可观察证券，请重新搜索后添加", 404);
  return item;
}
function symbolIdentity(symbol: string) {
  return symbol.replace(/^0*(\d+)\.HK$/, "$1.HK");
}
export function mergeSearch<T extends { symbol: string; name: string }>(
  query: string,
  catalog: readonly T[],
  remote: readonly Observation[],
) {
  const normalized = query.trim().toLowerCase(),
    known = new Map(catalog.map((i) => [symbolIdentity(i.symbol), i]));
  const merged = new Map<string, T | Observation>();
  for (const i of catalog)
    if (normalized && (i.symbol + i.name).toLowerCase().includes(normalized)) merged.set(i.symbol, i);
  for (const row of remote) {
    const item = known.get(symbolIdentity(row.symbol)) ?? row;
    merged.set(item.symbol, item);
  }
  return {
    items: [...merged.values()],
    source: "tencent-smartbox / eastmoney-us-classification / hkex-securities-list",
    message:
      "在线结果可能不完整，可输入准确代码缩小范围。未启用的 A 股和美股在首次模拟买入时核验，港股仅供观察。",
  };
}

const observationSchema = z.strictObject({
  symbol: z.string(),
  name: z.string(),
  market: z.enum(["CN", "US", "HK"]),
  currency: z.enum(["CNY", "USD", "HKD"]),
  kind: z.enum(["stock", "ETF"]),
  provider_code: z.string(),
  tradable: z.literal(false).default(false),
  restriction: z.string().default(""),
  lot_size: z.null().default(null),
  tick_size: z.null().default(null),
  min_buy_quantity: z.null().default(null),
  quantity_step: z.null().default(null),
  settlement_days: z.null().default(null),
  price_limit_ratio: z.null().default(null),
  tick_rule: z.null().default(null),
  rule_source: z.string().default(""),
  verified_on: z.string().default(""),
});

/** 从旧版账本装配观察身份时应用同一组默认字段与分市场限制。 */
export function parseObservation(value: unknown): Observation {
  const item = observationSchema.parse(value);
  const defaults = observe(item, item.name, item.kind);
  return {
    ...defaults,
    ...item,
    restriction:
      !item.restriction || item.restriction === "交易规则尚未核验，仅供观察；港股模拟交易仍需已核验行情权限"
        ? defaults.restriction
        : item.restriction,
  };
}
