import { utc } from "./time";
import { fxRows, historyRows, minutes, snapshot, usHistory, type Bar } from "./parsers";
import { resolveRule, MarketDataError, type Identity } from "./rules";

export interface MarketBinding {
  fetch(input: string, init: RequestInit): Promise<Response>;
}
type SymbolInput = string | Identity;
interface Raw {
  id: number;
  bytes: Uint8Array;
  retrieved_at: string;
}
type Entry = { expires: number; size: number; value: Raw | MarketDataError };
type Decoded = { raw: number; sdk: number; value: string | MarketDataError; expires: number };
const sdkURL = "https://finance.sina.com.cn/sinafinancesdk/js/sf_sdk.js";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function extract(sdk: Uint8Array) {
  const start = "this.xh5_S_KLC_D=",
    end = ";return v()()};var H=";
  let text: string;
  try {
    text = utf8.decode(sdk);
  } catch {
    throw new MarketDataError("decoder_source_changed", "SDK 不是预期文本");
  }
  const left = text.indexOf(start),
    right = text.indexOf(end);
  if (left < 0 || left !== text.lastIndexOf(start) || right < left || right !== text.lastIndexOf(end))
    throw new MarketDataError("decoder_source_changed", "官方解码函数结构已改变");
  const fn = text.slice(left + start.length, right + ";return v()()}".length);
  if (!fn.startsWith("function(t){"))
    throw new MarketDataError("decoder_source_changed", "解码函数签名已改变");
  return fn;
}
export class MarketClient {
  private cache = new Map<string, Entry>();
  private pending = new Map<string, Promise<Raw>>();
  private usedBytes = 0;
  private nextRead = 0;
  private decoded = new Map<string, Decoded>();
  private decoding = new WeakMap<Uint8Array, { sdk: Uint8Array; result: Promise<string> }>();
  private costs = new Map<string, number>();
  constructor(
    private binding: MarketBinding,
    private clock: () => number = Date.now,
    private resolver: (symbol: string) => Identity = resolveRule,
  ) {}
  private identity(value: SymbolInput) {
    return typeof value === "string" ? this.resolver(value) : value;
  }
  private async call(path: string, input: object): Promise<Uint8Array> {
    try {
      const response = await this.binding.fetch("https://marketdata.internal/" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        const e = (await response.json()) as { code?: unknown; detail?: unknown };
        if (typeof e.code === "string" && typeof e.detail === "string")
          throw new MarketDataError(e.code, e.detail);
        throw new Error("service");
      }
      return new Uint8Array(await response.arrayBuffer());
    } catch (e) {
      if (e instanceof MarketDataError) throw e;
      throw new MarketDataError("network_error", "行情服务暂不可用");
    }
  }
  private put(key: string, value: Entry) {
    this.cache.delete(key);
    this.cache.set(key, value);
    this.charge(key, value.size);
  }
  private remove(key: string) {
    this.usedBytes -= this.costs.get(key) ?? 0;
    this.costs.delete(key);
    if (key.startsWith("decode:")) this.decoded.delete(key.slice(7));
    else this.cache.delete(key);
  }
  private charge(key: string, size: number) {
    this.usedBytes += size - (this.costs.get(key) ?? 0);
    this.costs.delete(key);
    this.costs.set(key, size);
    if (this.cache.size > 256) this.remove(this.cache.keys().next().value!);
    if (this.decoded.size > 32) this.remove("decode:" + this.decoded.keys().next().value!);
    while (this.usedBytes > 2 * 1024 * 1024) this.remove(this.costs.keys().next().value!);
  }
  async read(
    url: string,
    ttl: number,
    limit: 1_000_000 | 2_000_000 = 1_000_000,
    boundary?: string,
  ): Promise<Raw> {
    const prev = this.cache.get(url);
    if (prev && prev.expires > this.clock()) {
      if (prev.value instanceof MarketDataError) throw prev.value;
      if (
        !boundary ||
        Date.parse(prev.value.retrieved_at) > Date.parse(boundary) ||
        (Date.parse(prev.value.retrieved_at) === Date.parse(boundary) &&
          !/\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(boundary))
      )
        return prev.value;
    }
    const existing = this.pending.get(url);
    if (existing) return existing;
    const run = async () => {
      try {
        const bytes = await this.call("read", { url, limit });
        if (bytes.length > limit) throw new MarketDataError("response_too_large", "limit=" + limit);
        if (url === sdkURL) extract(bytes);
        const now = this.clock(),
          value = { id: ++this.nextRead, bytes, retrieved_at: utc(now) };
        this.put(url, { value, expires: now + ttl * 1000, size: bytes.length });
        return value;
      } catch (e) {
        if (e instanceof MarketDataError)
          this.put(url, {
            value: e,
            expires: this.clock() + 15_000,
            size: 2 * (e.code.length + e.detail.length),
          });
        throw e;
      }
    };
    const p = run();
    this.pending.set(url, p);
    try {
      return await p;
    } finally {
      this.pending.delete(url);
    }
  }
  async quoteReference(symbol: SymbolInput) {
    const r = this.identity(symbol),
      data = await this.read("https://qt.gtimg.cn/q=" + r.provider_code, 60);
    return snapshot(data.bytes, r, data.retrieved_at);
  }
  async quote(symbol: SymbolInput) {
    return (await this.quoteReference(symbol)).quote;
  }
  async intraday(symbol: SymbolInput) {
    const r = this.identity(symbol);
    if (r.market === "HK")
      throw new MarketDataError("futu_not_configured", "云端无法连接本机 OpenD，港股五分钟区间不可用");
    const url =
      r.market === "CN"
        ? "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_data=/CN_MarketDataService.getKLineData?symbol=" +
          r.provider_code +
          "&scale=5&ma=no&datalen=240"
        : "https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_data=/US_MinKService.getMinK?symbol=" +
          r.symbol +
          "&type=5&___qn=3";
    const raw = await this.read(url, 60);
    return minutes(this.text(raw, r.symbol), r, raw.retrieved_at);
  }
  private text(raw: Raw, detail: string) {
    try {
      return utf8.decode(raw.bytes);
    } catch {
      throw new MarketDataError("invalid_response", detail);
    }
  }
  private async decode(raw: Raw, sdk: Raw, symbol: string) {
    const saved = this.decoded.get(symbol);
    if (saved?.raw === raw.id && saved.sdk === sdk.id) {
      if (typeof saved.value === "string") return saved.value;
      if (saved.expires > this.clock()) throw saved.value;
    }
    const prior = this.decoding.get(raw.bytes);
    if (prior && prior.sdk === sdk.bytes) return prior.result;
    const encoded = this.text(raw, symbol).match(/^\s*var KLC_KL_([A-Za-z0-9.]+)="([A-Za-z0-9+/]+)"\s*;/);
    if (encoded?.[1] !== symbol) throw new MarketDataError("invalid_daily_encoding", symbol);
    const script =
      "JSON.stringify((" + extract(sdk.bytes) + ")(" + JSON.stringify(encoded[2]) + ").slice(-252))";
    const result = this.call("decode", { script }).then((bytes) => {
      if (bytes.length > 1_000_000)
        throw new MarketDataError("invalid_daily_decoded", "解码结果不是有界 JSON");
      return utf8.decode(bytes);
    });
    this.decoding.set(raw.bytes, { sdk: sdk.bytes, result });
    const store = (value: string | MarketDataError) => {
      this.decoded.delete(symbol);
      this.decoded.set(symbol, { raw: raw.id, sdk: sdk.id, value, expires: this.clock() + 15_000 });
      this.charge("decode:" + symbol, typeof value === "string" ? value.length * 2 : value.detail.length * 2);
    };
    try {
      const decoded = await result;
      store(decoded);
      return decoded;
    } catch (e) {
      if (e instanceof MarketDataError) store(e);
      throw e;
    } finally {
      this.decoding.delete(raw.bytes);
    }
  }
  private async daily(symbol: SymbolInput, count: 30 | 252, boundary?: string): Promise<Bar[]> {
    if (
      boundary !== undefined &&
      (!/(?:Z|[+-]\d\d:\d\d)$/i.test(boundary) || !Number.isFinite(Date.parse(boundary)))
    )
      throw new MarketDataError("invalid_retrieval_boundary", "日线取得时刻约束必须带时区");
    const r = this.identity(symbol);
    if (r.market === "US") {
      const sdk = await this.read(sdkURL, 86400);
      const raw = await this.read(
        "https://finance.sina.com.cn/us_stock/company/hisdata/klc_kl_" + r.symbol + ".js",
        3600,
        1_000_000,
        boundary,
      );
      return usHistory(await this.decode(raw, sdk, r.symbol), r, raw.retrieved_at);
    }
    const raw = await this.read(
      "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + r.provider_code + ",day,,," + count,
      3600,
      1_000_000,
      boundary,
    );
    return historyRows(this.text(raw, r.symbol), r, raw.retrieved_at);
  }
  history(symbol: SymbolInput, retrievedNotBefore?: string) {
    return this.daily(symbol, 30, retrievedNotBefore);
  }
  async chartHistory(symbol: SymbolInput) {
    const rows = await this.daily(symbol, 252);
    if (rows.some((r, i) => i > 0 && r.day <= rows[i - 1].day))
      throw new MarketDataError("invalid_chart_history", this.identity(symbol).symbol);
    return rows;
  }
  async fxRates() {
    const raw = await this.read("https://api.frankfurter.dev/v2/rates?base=CNY&quotes=USD,HKD", 3600);
    return fxRows(this.text(raw, "FX"), raw.retrieved_at);
  }
}
export function createMarketClients(
  binding: MarketBinding,
  resolver: (symbol: string) => Identity = resolveRule,
) {
  const create = () => new MarketClient(binding, Date.now, resolver);
  return { trade: create(), display: create(), plan: create() };
}
