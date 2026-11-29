"""本机受控 HTTP 服务与生产路由联合校验。"""

import asyncio
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from app import marketdata_cloud, trading_routes
from workers import Response


@contextmanager
def business_clock(probe):
    class Clock:
        @staticmethod
        def now(_tz):
            return probe.input_clock

    with patch.object(trading_routes, "datetime", Clock), patch.object(marketdata_cloud, "datetime", Clock):
        yield


async def configure(probe):
    import cloudflare.http.router as module

    build = module.build_router

    def capture(*args, **kwargs):
        probe.display_client = kwargs["display"].client
        return build(*args, **kwargs)

    probe.router = None
    with patch.object(module, "build_router", capture):
        probe._assemble()
    engine = probe.worker.engine
    trade = engine.provider.client
    distinct = {id(s.source) for s in [trade, probe.display_client, engine.plan_provider.client]}
    assert len(distinct) == 3
    probe.input_clock = datetime(2026, 10, 29, 6, 30, tzinfo=UTC)
    probe.market_calls = []

    async def fetch(url, limit):
        if "smartbox" in url:
            path = "search"
        elif "/kline/kline?" in url:
            path = "history"
        else:
            path = "intraday"
        after = probe.input_clock.hour >= 7
        probe.market_calls.append(path)
        result = await probe.env.REFERENCE.fetch("https://synthetic.internal/" + path + ("?after=1" if after else ""))
        assert result.ok
        if after and path == "history":
            probe.input_clock += timedelta(seconds=3)
        return await result.bytes()

    for client in (trade, probe.display_client, engine.plan_provider.client):
        client.source._fetch = fetch
    engine.clock = lambda: probe.input_clock
    with business_clock(probe):
        old = trade.history("600519.SS")[0]
    probe.input_clock = probe.input_clock.replace(hour=7, minute=10)
    return Response.from_json(
        {"close": str(old.close), "acquired": old.retrieved_at.isoformat(), "purposes": len(distinct)}
    )


def status(probe):
    bar = probe.worker.engine.provider.client.history("600519.SS")[0]
    return Response.from_json(
        {
            "calls": probe.market_calls,
            "close": str(bar.close),
            "acquired": bar.retrieved_at.isoformat(),
            "database": probe.store.read().model_dump_json(),
        }
    )


async def concurrent(probe):
    client = probe.worker.engine.provider.client
    bound = probe.input_clock

    async def read():
        return client.history("600519.SS", retrieved_not_before=bound)[0]

    with business_clock(probe):
        bars = await asyncio.gather(*(read() for _ in range(8)))
    return Response.from_json(
        {"bars": [[str(b.close), b.retrieved_at.isoformat()] for b in bars], "bound": bound.isoformat()}
    )
