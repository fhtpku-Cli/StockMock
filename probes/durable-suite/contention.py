"""仅本地的新对象。用可释放的来源等待验证真实 Ledger.fetch/alarm 的重叠行为。"""

import asyncio
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

from app.discovery_models import ObservationInstrument
from app.instrument_registry import CATALOG_RULES
from app.marketdata_models import MarketDataError
from app.plan_alerts import alerts
from app.plan_models import PlanInput
from app.plans import create_plan
from ledger_worker import Ledger as ApplicationLedger
from pyodide.ffi import run_sync
from tests.test_engine import NOW, ControlledProvider, request as order_request, sample
from workers import Response, WorkerEntrypoint


class Waiting:
    def __init__(self, probe):
        self.probe = probe

    def intraday(self, symbol):
        self.probe.source_calls += 1
        if not self.probe.entered:
            self.probe.entered = True
            run_sync(asyncio.wait_for(self.probe.release.wait(), timeout=12))
        return ControlledProvider(quote_time=datetime.now(UTC) - timedelta(minutes=10)).intraday(symbol)

    def fx_rates(self):
        return ControlledProvider().fx_rates()


class Ledger(ApplicationLedger):
    async def fetch(self, request):
        route = urlsplit(request.url).path
        if not route.startswith("/_fixture/"):
            if hasattr(self, "input_clock"):
                from http_cases import business_clock

                with business_clock(self):
                    return await super().fetch(request)
            return await super().fetch(request)
        if route.startswith("/_fixture/http/"):
            from http_cases import configure, status, concurrent

            if route.endswith("/start"):
                return await configure(self)
            if route.endswith("/concurrent"):
                return await concurrent(self)
            return status(self)
        if route.startswith("/_fixture/archive/"):
            terminal, schema = route.split("/")[-2:]
            self._assemble()
            engine = self.worker.engine
            engine.provider = ControlledProvider()
            payload = order_request()
            order = engine.place(payload, NOW)
            if terminal == "filled":
                engine.process(order.symbol, (sample(engine, order),), NOW + timedelta(minutes=6))
            elif terminal == "cancelled":
                engine.cancel(order.id, NOW)
            elif terminal == "terminated":
                engine.process(order.symbol, (), order.expires_at + timedelta(minutes=21))
            else:
                raise ValueError(terminal)

            def legacy(conn):
                state = self.store.load(conn)
                fields = {"plan_id", "plan_version", "plan_snapshot"}
                data = state.model_dump_json(exclude={"orders": {"__all__": fields}})
                conn.execute("UPDATE rounds SET data=? WHERE id=?", (data, state.id))
                conn.execute(
                    "UPDATE requests SET payload=?,response=? WHERE id=?",
                    (
                        payload.model_dump_json(exclude={"plan_id", "plan_version"}),
                        order.model_dump_json(exclude=fields),
                        payload.request_id,
                    ),
                )

            if schema == "legacy":
                self.store.atomic(legacy)
            return Response.from_json(
                {
                    "order": self.store.read().orders[0].model_dump(mode="json"),
                    "payload": payload.model_dump(mode="json"),
                }
            )
        if route == "/_fixture/round-data":
            if not hasattr(self, "instance"):
                self.instance = str(uuid4())
            rows = self.store.snapshot(
                lambda conn: [row[0] for row in conn.execute("SELECT data FROM rounds ORDER BY rowid")]
            )
            return Response.from_json({"rounds": rows, "instance": self.instance})
        if route == "/_fixture/setup":
            self.entered = False
            self.source_calls = 0
            self.release = asyncio.Event()
            self.store.atomic(lambda c: self._save(c, "mode", "active"))
            self._assemble()
            return Response("ready")
        if route == "/_fixture/order":

            def fund(c):
                state = self.store.load(c)
                state.cash["USD"] = Decimal(1000)
                self.store.save(c, state)

            self.store.atomic(fund)
            self.worker.engine.provider = Waiting(self)
            return Response("ready")
        if route == "/_fixture/market-failure":
            from app.marketdata import MarketDataClient
            from app.marketdata_cloud import CloudMarketSource

            async def fail_read(url, limit):
                self.sdk_requests += 1
                await asyncio.sleep(0.3)
                return b"<html/>"

            async def fail_decode(script):
                raise AssertionError("损坏 SDK 不应解码")

            if not hasattr(self, "bad_client"):
                self.sdk_requests = 0
                self.bad_client = MarketDataClient(CloudMarketSource(fail_read, fail_decode, wait=run_sync))
            try:
                self.bad_client.history("AAPL")
            except Exception as exc:
                return Response.from_json(
                    {"type": type(exc).__name__, "code": getattr(exc, "code", None), "downloads": self.sdk_requests}
                )
            raise AssertionError("损坏 SDK 被接受")
        if route.startswith("/_fixture/recovery/"):
            engine = self.worker.engine
            engine.provider = ControlledProvider()
            order = engine.place(order_request(), NOW)
            create_plan(
                engine,
                PlanInput(
                    symbol=order.symbol,
                    direction="buy",
                    status="active",
                    target_price=Decimal(99),
                    stop_price=Decimal(90),
                    review_date=NOW.date(),
                    reason="复验",
                    invalidation="复验",
                ),
                NOW,
            )
            engine.provider = ControlledProvider(quote_time=NOW + timedelta(minutes=5), price=Decimal(99))
            engine.plan_provider = engine.provider
            self.worker.clock = self.plan.clock = lambda: NOW + timedelta(minutes=6)
            self.attempts = {"Worker": 0, "PlanWorker": 0}

            def observe(worker, name):
                tick = worker.tick

                def injected():
                    tick()
                    self.attempts[name] += 1
                    if route.endswith("/" + name) and self.attempts[name] == 1:
                        raise RuntimeError("synthetic-recovery-log-marker")

                worker.tick = injected

            observe(self.worker, "Worker")
            observe(self.plan, "PlanWorker")
            return Response("ready")
        if route == "/_fixture/recovery-backup":
            found = await self.env.BACKUPS.head("ledger/" + self._setting("backup_day") + ".jsonl")
            return Response.from_json({"bytes": found.size if found else 0})
        if route == "/_fixture/outcome":
            state = self.store.read()
            records = alerts(self.store, state.id)
            return Response.from_json(
                {
                    "attempts": self.attempts,
                    "state": state.model_dump_json(),
                    "alerts": [a.model_dump_json() for a in records],
                }
            )
        if route.startswith("/_fixture/admission/"):
            registry = self.worker.engine.registry
            activate = registry._activate
            original = next(rule for rule in CATALOG_RULES if rule.symbol == "600519.SS")
            rule = original.model_copy(update={"symbol": "600000.SS", "provider_code": "sh600000"})
            item = ObservationInstrument(
                **rule.model_dump(include={"symbol", "name", "market", "currency", "kind", "provider_code"})
            )
            fail = route.endswith("/fail")

            def verify(symbol, discovery):
                nonlocal fail
                self.source_calls += 1
                self.entered = True
                run_sync(asyncio.wait_for(self.release.wait(), timeout=12))
                if fail:
                    fail = False
                    raise MarketDataError("network_error", "受控准入来源失败")
                with (
                    patch.object(discovery, "lookup", return_value=item),
                    patch("app.activated_registry.verify_candidate", return_value=rule),
                ):
                    return activate(symbol, discovery)

            registry._activate = verify
            return Response("ready")
        if route == "/_fixture/plan":
            engine = self.worker.engine
            engine.clock = lambda: NOW
            self.worker.clock = lambda: NOW + timedelta(minutes=6)
            engine.provider = ControlledProvider()
            create_plan(engine, PlanInput(symbol="600519.SS", direction="watch", status="active"), NOW)
            engine.plan_provider = Waiting(self)
            return Response("ready")
        if route == "/_fixture/seed":
            engine = self.worker.engine
            self.synthetic_order = engine.place(order_request(), NOW).id
            engine.provider = ControlledProvider(quote_time=NOW + timedelta(minutes=5), price=Decimal(99))
            return Response("ready")
        if route == "/_fixture/poll":
            await self.poll_plans()
            return Response("done")
        if route == "/_fixture/alarm":
            if hasattr(self, "attempts"):
                with patch("ledger_worker.datetime") as clock:
                    clock.now.return_value = NOW.replace(hour=6)
                    await self.alarm()
            else:
                await self.alarm()
            return Response("done")
        if route == "/_fixture/release":
            self.release.set()
            return Response("released")
        if route == "/_fixture/status":
            status = [o.status for o in self.store.read().orders]
            return Response.from_json(
                {
                    "entered": self.entered,
                    "orders": status,
                    "source_calls": self.source_calls,
                    "activated": self.store.snapshot(
                        lambda conn: conn.execute("SELECT COUNT(*) FROM activated_instruments").fetchone()[0]
                    ),
                }
            )
        return Response("missing", status=404)


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        name = request.headers.get("x-fixture") or "missing"
        return await self.env.LEDGER.getByName(name).fetch(request)
