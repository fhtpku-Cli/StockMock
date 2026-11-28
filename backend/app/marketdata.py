"""缓存和分派真实行情请求；失败不会生成替代报价。"""

from __future__ import annotations

from datetime import UTC, datetime
from threading import Lock
from time import monotonic
from typing import TYPE_CHECKING, ClassVar, Final, assert_never

from app.discovery_models import ObservationInstrument, observation_identity
from app.instrument_registry import resolve_rule
from app.marketdata_daily import SDK_URL, decode_daily, extract_decoder, parse_daily
from app.marketdata_futu_parser import parse_futu_intraday
from app.marketdata_models import Bar, Currency, FxRate, MarketDataError, Quote
from app.marketdata_parsers import instrument_config, parse_fx, parse_history, parse_intraday, parse_quote
from app.marketdata_reference import QuoteReference, checked_chart_bars, parse_previous_close
from app.marketdata_urls import tencent_history_url
from app.marketdata_us import parse_us_intraday

if TYPE_CHECKING:
    from _thread import LockType

    from app.instrument_rules import InstrumentRule
    from app.marketdata_cloud import CloudMarketSource

__all__ = [
    "Bar",
    "Currency",
    "FxRate",
    "MarketDataError",
    "Quote",
    "parse_fx",
    "parse_history",
    "parse_intraday",
    "parse_quote",
]
_MAX_CACHE_ENTRIES: Final = 256


class MarketDataClient:
    """维护线程安全响应缓存，合并并发请求并保留最初取得时间。"""

    response_limit: ClassVar[int] = 1_000_000

    def __init__(self, source: CloudMarketSource | None = None) -> None:
        """每个客户端独立缓存，锁覆盖未命中请求以防并发重复访问。"""
        self.source: CloudMarketSource | None = source
        self._lock: LockType = Lock()
        self._cache: dict[str, tuple[float, datetime, bytes | MarketDataError]] = {}

    def _load(self, url: str, ttl: int, *, retrieved_not_before: datetime | None = None) -> tuple[bytes, datetime]:
        if self.source is not None:
            return self.source.load(url, ttl, self.response_limit, retrieved_not_before)
        with self._lock:
            entry = self._cache.get(url)
            early = (
                entry is not None
                and isinstance(entry[2], bytes)
                and retrieved_not_before is not None
                and entry[1] < retrieved_not_before
            )
            if entry is None or entry[0] <= monotonic() or early:
                value: bytes | MarketDataError
                duration = ttl
                try:
                    value = self._get(url)
                    if url == SDK_URL:
                        _ = extract_decoder(value)
                except MarketDataError as error:
                    value, duration = error, 15
                entry = (monotonic() + duration, datetime.now(UTC), value)
                if len(self._cache) >= _MAX_CACHE_ENTRIES:
                    del self._cache[next(iter(self._cache))]
                self._cache[url] = entry
            _, retrieved_at, value = entry
            match value:
                case bytes():
                    return value, retrieved_at
                case MarketDataError():
                    raise MarketDataError(value.code, value.detail)
                case _:
                    assert_never(value)

    def _get(self, url: str) -> bytes:
        from app.marketdata_native import fetch_bytes  # noqa: PLC0415 -- 仅本机加载 HTTP/2 和 OpenD。

        return fetch_bytes(url, self.response_limit)

    def quote(self, symbol: str | InstrumentRule | ObservationInstrument) -> Quote:
        """获取只供观察和估值的真实快照。"""
        code, _, _, _ = instrument_config(symbol)
        raw, retrieved_at = self._load(f"https://qt.gtimg.cn/q={code}", 60)
        return parse_quote(raw, symbol, retrieved_at)

    def intraday(self, symbol: str | InstrumentRule) -> tuple[Quote, ...]:
        """按已核验市场分派完整区间，交易层另查会话与委托时点。"""
        rule = resolve_rule(symbol)
        match rule.market:
            case "CN":
                endpoint = "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_data=/"
                url = (
                    f"{endpoint}CN_MarketDataService.getKLineData?symbol={rule.provider_code}&scale=5&ma=no&datalen=240"
                )
                parser = parse_intraday
            case "US":
                endpoint = "https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_data=/"
                url = f"{endpoint}US_MinKService.getMinK?symbol={rule.symbol}&type=5&___qn=3"
                parser = parse_us_intraday
            case "HK":
                url = f"futu:{rule.provider_code[2:]}"
                parser = parse_futu_intraday
            case _:
                assert_never(rule.market)
        raw, retrieved_at = self._load(url, 60)
        return parser(raw, rule, retrieved_at)

    def history(
        self,
        symbol: str | InstrumentRule | ObservationInstrument,
        *,
        retrieved_not_before: datetime | None = None,
    ) -> tuple[Bar, ...]:
        """读取未复权日线；可按实际取得时刻刷新过早缓存，失败不回退。"""
        if retrieved_not_before is not None and retrieved_not_before.utcoffset() is None:
            raise MarketDataError("invalid_retrieval_boundary", "日线取得时刻约束必须带时区")
        rule = observation_identity(symbol)
        if rule.market == "US":
            sdk, _ = self._load(SDK_URL, 86400)
            url = f"https://finance.sina.com.cn/us_stock/company/hisdata/klc_kl_{rule.symbol}.js"
            raw, retrieved_at = self._load(url, 3600, retrieved_not_before=retrieved_not_before)
            decoder = decode_daily if self.source is None else self.source.decode
            return parse_daily(decoder(raw, sdk, rule.symbol), rule, retrieved_at)
        url = tencent_history_url(rule, 30)
        raw, retrieved_at = self._load(url, 3600, retrieved_not_before=retrieved_not_before)
        return parse_history(raw, symbol, retrieved_at)

    def fx_rates(self) -> tuple[FxRate, ...]:
        """取得有日期的 CNY/HKD/USD 日频参考汇率。"""
        raw, retrieved_at = self._load("https://api.frankfurter.dev/v2/rates?base=CNY&quotes=USD,HKD", 3600)
        return parse_fx(raw, retrieved_at)

    def quote_reference(self, symbol: str | InstrumentRule | ObservationInstrument) -> QuoteReference:
        """与 quote() 共用同一缓存项；现价与昨收出自同一次响应，仅供展示。"""
        code, _, _, _ = instrument_config(symbol)
        raw, retrieved_at = self._load(f"https://qt.gtimg.cn/q={code}", 60)
        return QuoteReference(parse_quote(raw, symbol, retrieved_at), parse_previous_close(raw, code))

    def chart_history(self, symbol: str | InstrumentRule | ObservationInstrument) -> tuple[Bar, ...]:
        """图表专用约一年未复权日线；下单参考仍走 history() 的 30 条接口。"""
        rule = observation_identity(symbol)
        if rule.market == "US":
            return checked_chart_bars(self.history(symbol))
        raw, retrieved_at = self._load(tencent_history_url(rule, 252), 3600)
        return checked_chart_bars(parse_history(raw, symbol, retrieved_at))
