"""云端异步取数接同步解析的缓存、失败及市场隔离回归。"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from functools import partial
from types import SimpleNamespace
from typing import TYPE_CHECKING, final

import pytest

from app.marketdata import MarketDataClient, MarketDataError
from app.marketdata_cloud import CloudMarketSource, ledger_callback
from app.marketdata_daily import SDK_URL
from tests.test_marketdata_daily import sdk_fixture
from tests.test_marketdata_reference import quote_raw

if TYPE_CHECKING:
    from collections.abc import Awaitable
    from datetime import tzinfo


@final
class Transport:
    def __init__(self) -> None:
        self.requests: list[str] = []
        self.sdk: bytes = sdk_fixture("return [];")
        self.too_large: bool = False
        self.scripts: list[str] = []

    async def fetch(self, url: str, limit: int) -> bytes:
        self.requests.append(url)
        if self.too_large:
            return bytes(limit + 1)
        if url == SDK_URL:
            return self.sdk
        if url.endswith("AAPL.js"):
            return b'var KLC_KL_AAPL="ABC";'
        if url.endswith("hk00700"):
            return quote_raw("hk00700", "2026/10/30 15:00:00")
        raise MarketDataError("http_error", "503")

    async def decode(self, script: str) -> str:
        self.scripts.append(script)
        return '[{"date":"2026-10-20T00:00:00Z","open":10,"high":11,"low":10,"close":11,"volume":2}]'


def test_cloud_concurrent_cache_boundaries_and_error_lifetime(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = [0.0]
    monkeypatch.setattr("app.marketdata_cloud.monotonic", lambda: clock[0])
    wall_clock = [datetime(2026, 11, 3, 7, tzinfo=UTC)]

    def acquired(zone: tzinfo) -> datetime:
        return wall_clock[0].astimezone(zone)

    monkeypatch.setattr("app.marketdata_cloud.datetime", SimpleNamespace(now=acquired))
    transport = Transport()
    source = CloudMarketSource(transport.fetch, transport.decode)
    client = MarketDataClient(source)

    async def run() -> None:
        transport.sdk = b"bad"
        for now in (0, 14.99):
            clock[0] = now
            with pytest.raises(MarketDataError, match="decoder_source_changed"):
                _ = await source.prepare(lambda: client.history("AAPL"))
        assert transport.requests == [SDK_URL]
        clock[0] = 15
        transport.sdk = sdk_fixture("return [];")
        results = await asyncio.gather(*(source.prepare(lambda: client.history("AAPL")) for _ in range(4)))
        assert results[0] == results[-1] == client.history("AAPL")
        assert results[0][0].close == 11
        assert len(transport.requests) == 3
        assert len(transport.scripts) == 1
        assert '"ABC"' in transport.scripts[0]
        assert "this.xh5_S_KLC_D" not in transport.scripts[0]
        boundary = results[0][0].retrieved_at + timedelta(microseconds=1)
        early = await source.prepare(lambda: client.history("AAPL", retrieved_not_before=boundary))
        assert early[0].retrieved_at == wall_clock[0] < boundary
        assert len(transport.requests) == 4
        wall_clock[0] = boundary + timedelta(seconds=1)
        fresh = await source.prepare(lambda: client.history("AAPL", retrieved_not_before=boundary))
        assert fresh[0].retrieved_at == wall_clock[0] >= boundary
        assert len(transport.requests) == 5
        assert transport.requests.count(SDK_URL) == 2

    asyncio.run(run())


def test_cloud_independent_sources_and_hk_failure() -> None:
    transport = Transport()
    sources = [CloudMarketSource(transport.fetch, transport.decode) for _ in range(3)]

    async def run() -> None:
        for source in sources:
            client = MarketDataClient(source)
            with pytest.raises(MarketDataError, match="market_data_not_prepared"):
                _ = client.quote("0700.HK")
            quote = await source.prepare(partial(client.quote, "0700.HK"))
            assert client.quote_reference("0700.HK").quote == quote
            with pytest.raises(MarketDataError, match="futu_not_configured"):
                _ = await source.prepare(partial(client.intraday, "0700.HK"))
        assert transport.requests == ["https://qt.gtimg.cn/q=hk00700"] * 3

    asyncio.run(run())


def test_cloud_oversize_and_http_status_are_preserved(monkeypatch: pytest.MonkeyPatch) -> None:
    transport = Transport()
    transport.too_large = True
    source = CloudMarketSource(transport.fetch, transport.decode)
    client = MarketDataClient(source)
    clock = [0.0]
    monkeypatch.setattr("app.marketdata_cloud.monotonic", lambda: clock[0])

    async def run() -> None:
        with pytest.raises(MarketDataError, match="response_too_large"):
            _ = await source.prepare(client.fx_rates)
        transport.too_large = False
        with pytest.raises(MarketDataError, match="response_too_large"):
            _ = await source.prepare(client.fx_rates)
        clock[0] = 15
        with pytest.raises(MarketDataError, match="http_error: 503"):
            _ = await source.prepare(client.fx_rates)
        assert len(transport.requests) == 2

    asyncio.run(run())


def test_waits_only_for_read_misses_outside_ledger_callbacks() -> None:
    def wait[T](operation: Awaitable[T]) -> T:
        async def resolve() -> T:
            return await operation

        return asyncio.run(resolve())

    transport = Transport()
    source = CloudMarketSource(transport.fetch, transport.decode, wait=wait)
    client = MarketDataClient(source)
    with ledger_callback(), pytest.raises(RuntimeError, match="同步账本回调禁止等待行情"):
        _ = client.history("AAPL")
    assert transport.requests == []
    result = client.history("AAPL")
    assert len(transport.requests) == 2
    assert len(transport.scripts) == 1
    with ledger_callback():
        assert client.history("AAPL") == result
    assert len(transport.requests) == 2


def test_evicted_inputs_finish_current_read_and_later_refetch(monkeypatch: pytest.MonkeyPatch) -> None:
    # 单次读取组合超过缓存时仍须完成；随后重新请求时必须取得已逐出的输入。
    monkeypatch.setattr("app.marketdata_cloud._CACHE_BYTES", 64)
    transport = Transport()
    source = CloudMarketSource(transport.fetch, transport.decode)
    client = MarketDataClient(source)

    async def run() -> None:
        first = await source.prepare(lambda: client.history("AAPL"))
        second = await source.prepare(lambda: client.history("AAPL"))
        assert first[0].close == second[0].close == 11
        assert transport.requests.count(SDK_URL) == 2
        assert len(transport.scripts) == 2

    asyncio.run(run())
