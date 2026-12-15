import Decimal from "decimal.js";
import { stalePrice } from "./views/portfolio";
import { readInput } from "./input";
import { quoteChange } from "./market/change";
import { parseObservation } from "./market/discovery";
import { z } from "zod";
import { DomainError } from "./errors";
import {
  catalogRules,
  localDay,
  projectMarket,
  sessionOnOrBefore,
  tickSize,
  MarketDataError,
  validateRule,
  verifyCandidate,
  searchRemote,
  lookupRemote,
  mergeSearch,
  type MarketClient,
  type InstrumentRule,
  type Observation,
  type Market,
} from "./market";
import type { LedgerStore } from "./store";

const admissionReasons: Record<string, string> = {
  unverified_etf_rules: "该 ETF 的投资类别及交易规则尚未核验，暂时仅供观察",
  unsupported_provider_symbol: "此特殊证券代码尚无已核验的行情映射，暂不支持模拟交易",
  unverified_instrument_maturity: "现有历史行情无法确认已上市至少 90 天，暂时仅供观察",
  unverified_price_limit: "实际涨跌幅与支持的交易规则尚未核对一致，暂时仅供观察",
  unsupported_instrument_status: "该证券属于风险警示、退市或其他不支持状态，暂不支持模拟交易",
  unsupported_instrument_class: "该证券类别不在当前模拟交易支持范围，暂时仅供观察",
  market_observation_only: "该市场目前仅供观察，不支持模拟交易",
  instrument_identity_changed: "实时搜索未能确认相同证券身份及类别，请重新搜索后再试",
};
type Instrument = InstrumentRule | Observation;
function publicItem(item: Instrument) {
  if (item.tick_size === null) return item;
  const { provider_code, ...publicRule } = item;
  return publicRule;
}
function identity(symbol: string) {
  return symbol.replace(/^0+(\d+)\.HK$/, "$1.HK");
}
export class InstrumentRegistry {
  private active = new Map<string, InstrumentRule>();
  private pending = new Map<string, Promise<InstrumentRule>>();
  readonly paused: Set<string>;
  constructor(
    private store: LedgerStore,
    paused: string,
    private clock: () => number = Date.now,
  ) {
    this.paused = new Set(paused.split(",").filter(Boolean));
    for (const row of store.snapshot((c) =>
      c.all<{ data: string }>("SELECT data FROM activated_instruments ORDER BY symbol"),
    )) {
      const rule = validateRule(JSON.parse(row.data));
      this.active.set(rule.symbol, rule);
    }
    for (const symbol of this.paused) this.rule(symbol);
  }
  rule(symbol: string): InstrumentRule {
    const r = catalogRules.find((r) => r.symbol === symbol) ?? this.active.get(symbol);
    if (!r) throw new MarketDataError("unsupported_symbol", symbol);
    return r;
  }
  catalog() {
    const all = new Map(catalogRules.map((r) => [r.symbol, r]));
    for (const rule of this.active.values()) if (!all.has(rule.symbol)) all.set(rule.symbol, rule);
    return Array.from(all.values(), (r) =>
      this.paused.has(r.symbol)
        ? { ...r, tradable: false, restriction: "公司行动或规则待人工核对，已暂停交易" }
        : r,
    );
  }
  private known(symbol: string) {
    return this.catalog().find((r) => identity(r.symbol) === identity(symbol));
  }
  private stored(symbol: string): Observation | undefined {
    const row = this.store.snapshot(
      (c) => c.all<{ data: string }>("SELECT data FROM observations WHERE symbol=?", symbol)[0],
    );
    if (!row) return undefined;
    return parseObservation(JSON.parse(row.data));
  }
  private async lookup(symbol: string, client: MarketClient): Promise<Instrument> {
    return this.known(symbol) ?? this.stored(symbol) ?? (await lookupRemote(client, symbol));
  }
  private async activate(symbol: string, client: MarketClient): Promise<InstrumentRule> {
    if (this.paused.has(symbol) || symbol.endsWith(".HK"))
      throw new DomainError("observation_only", "该证券已暂停或仅供观察");
    const known = this.known(symbol);
    if (known) {
      if (!known.tradable) throw new DomainError("observation_only", known.restriction);
      return known;
    }
    const previous = this.pending.get(symbol);
    if (previous) return previous;
    const find = async () => {
      const item = this.stored(symbol) ?? (await lookupRemote(client, symbol));
      const verified = validateRule(await verifyCandidate(item, client, this.clock));
      if (verified.symbol !== symbol || !verified.tradable || verified.market === "HK")
        throw new DomainError("observation_only", "该证券暂不支持模拟交易");
      const rule = this.store.atomic((c) => {
        c.run(
          "INSERT INTO activated_instruments VALUES(?,?) ON CONFLICT(symbol) DO NOTHING",
          symbol,
          JSON.stringify(verified),
        );
        return validateRule(
          JSON.parse(
            c.all<{ data: string }>("SELECT data FROM activated_instruments WHERE symbol=?", symbol)[0].data,
          ),
        );
      });
      this.active.set(symbol, rule);
      return rule;
    };
    const operation = find().catch((error: unknown) => {
      if (error instanceof MarketDataError && admissionReasons[error.code])
        throw new DomainError(error.code, admissionReasons[error.code]);
      throw error;
    });
    this.pending.set(symbol, operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(symbol);
    }
  }
  async route(request: Request, client: MarketClient): Promise<Response | null> {
    const url = new URL(request.url),
      path = decodeURIComponent(url.pathname),
      method = request.method;
    const api = (v: unknown) => Response.json(v);
    if (method === "GET" && /^\/api\/markets\/[^/]+\/session$/.test(path)) {
      const market = z.enum(["CN", "US", "HK"]).parse(path.split("/")[3]);
      return Response.json(projectMarket(market, new Date(this.clock()).toISOString()), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (path === "/api/instruments" && method === "GET") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      return api(
        this.catalog()
          .filter((i) => (i.symbol + i.name + i.market + i.kind).toLowerCase().includes(q))
          .map(publicItem),
      );
    }
    if (path === "/api/instruments/search" && method === "GET") {
      const q = z
        .string()
        .refine((q) => [...q].length <= 80)
        .parse(url.searchParams.get("q") ?? "");
      const result = mergeSearch(q, this.catalog(), await searchRemote(client, q));
      return api({ ...result, items: result.items.map(publicItem) });
    }
    const match = path.match(/^\/api\/instruments\/([^/]+)(?:\/(quote|history|enable))?$/);
    if (match) {
      const [, symbol, operation] = match;
      if (method === "POST" && operation === "enable")
        return api(publicItem(await this.activate(symbol.trim().toUpperCase(), client)));
      if (method !== "GET") return null;
      if (!operation) {
        const item = this.known(symbol) ?? this.stored(symbol);
        if (!item) throw new DomainError("unknown_instrument", "本地不存在该证券", 404);
        return api(publicItem(item));
      }
      const item = await this.lookup(symbol, client);
      if (operation === "quote") return api(await quoteView(client, item, this.clock));
      if (operation === "history")
        return api(
          (await client.chartHistory(item)).map((b) => ({
            time: b.day,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            tick_size: item.tick_size !== null && item.market === "HK" ? tickSize(item, b.close) : undefined,
            volume: b.volume,
            retrieved_at: b.retrieved_at,
            complete: completeBar(item.market, b.day, b.retrieved_at),
          })),
        );
    }
    if (path === "/api/watchlist" && method === "GET") {
      const items = [];
      for (const symbol of this.store.snapshot((c) => c.state().watchlist))
        items.push(publicItem(await this.lookup(symbol, client)));
      return api(items);
    }
    if (path === "/api/watchlist" && method === "POST") {
      const { symbol } = z
        .strictObject({ symbol: z.string().refine((s) => [...s].length <= 30) })
        .parse(await readInput(request));
      const item = await this.lookup(symbol, client);
      this.store.atomic((c) => {
        const state = c.state();
        if (item.tick_size === null)
          c.run(
            "INSERT INTO observations VALUES(?,?) ON CONFLICT(symbol) DO UPDATE SET data=excluded.data",
            item.symbol,
            JSON.stringify(item),
          );
        if (!state.watchlist.includes(item.symbol)) state.watchlist.push(item.symbol);
        c.save(state);
      });
      return api({ ok: true });
    }
    if (path.startsWith("/api/watchlist/") && method === "DELETE") {
      const symbol = path.slice("/api/watchlist/".length);
      this.store.atomic((c) => {
        const state = c.state();
        state.watchlist = state.watchlist.filter((x) => x !== symbol);
        c.save(state);
      });
      return api({ ok: true });
    }
    return null;
  }
}
function completeBar(market: Market, day: string, at: string): boolean | null {
  const local = localDay(market, Date.parse(at));
  if (day !== local) return day < local;
  try {
    sessionOnOrBefore(market, at);
    return false;
  } catch {
    return null;
  }
}
async function quoteView(client: MarketClient, item: Instrument, clock: () => number) {
  const { quote, previous_close: previous } = await client.quoteReference(item);
  const now = new Date(clock()).toISOString();
  // 观察证券也按估值日历判断时效。未知时不把报价当作现价。
  let is_stale: boolean | null = null;
  try {
    is_stale = stalePrice(item, quote.market_time, now);
  } catch {
    // 日历超出覆盖范围。
  }
  const base = {
    is_stale,
    symbol: item.symbol,
    price: quote.price,
    tick_size: item.tick_size === null ? null : tickSize(item, quote.price),
    currency: quote.currency,
    market_time: quote.market_time,
    retrieved_at: quote.retrieved_at,
    source: quote.source,
    status: "reference",
    message: item.tradable ? "估值快照；成交使用独立完整分钟线" : item.restriction,
  };
  // 只给表单提供参考值，交易预览仍独立核验成交行情与当日价格范围。
  let limit_reference: string | null = null;
  if (item.tick_size !== null && item.tradable && item.market !== "HK" && base.tick_size &&
      quote.symbol === item.symbol && quote.currency === item.currency) {
    const price = new Decimal(quote.price);
    const tick = new Decimal(base.tick_size);
    const inRange = item.market !== "CN" || !previous || !item.price_limit_ratio ||
      price.minus(previous).abs().lte(new Decimal(previous).times(item.price_limit_ratio).plus(tick.div(2)));
    try {
      if (inRange && price.gt(0) && price.mod(tick).isZero() && is_stale === false &&
          Date.parse(quote.retrieved_at) <= Date.parse(now) &&
          Date.parse(quote.market_time) <= Date.parse(quote.retrieved_at))
        limit_reference = price.toFixed(tick.decimalPlaces());
    } catch {
      // 日历未覆盖时仍可查看报价，但不代填。
    }
  }
  return { ...base, limit_reference, ...quoteChange(item.market, quote, previous) };
}
