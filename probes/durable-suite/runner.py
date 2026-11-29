"""仅在本地临时 workerd SQLite 实例中执行原测试断言。"""

import datetime
import importlib
import inspect
import json
import logging
import tempfile
import traceback
from contextlib import ExitStack, contextmanager
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import suite_support
from _pytest.logging import LogCaptureHandler
from app.catalog import CATALOG
from app.engine import Engine
from app.marketdata import MarketDataClient
from app.sql import OperationalError
from app.storage import Store
from durable_store import DurableConnection, DurableStore
from suite_cases import CASES
from tests.test_engine import ControlledProvider
from workers import DurableObject, Response, WorkerEntrypoint


class Measured:
    def __init__(self, driver):
        self.driver = driver
        self.writes = self.reads = 0

    def atomic(self, operation):
        self.writes += 1
        return self.driver.atomic(operation)

    def snapshot(self, operation):
        self.reads += 1
        return self.driver.snapshot(operation)


def decode(value):
    if not isinstance(value, dict):
        return value
    kind, v = value["type"], value["value"]
    if kind == "exception":
        return getattr(importlib.import_module(value["module"]), value["name"])(*(decode(a) for a in v))
    if kind == "bytes":
        return bytes.fromhex(v)
    if kind == "dict":
        return {k: decode(x) for k, x in v.items()}
    if kind == "dataclass":
        return getattr(importlib.import_module(value["module"]), value["name"])(**{k: decode(x) for k, x in v.items()})
    if kind == "datetime":
        return datetime.datetime.fromisoformat(v)
    if kind == "date":
        return datetime.date.fromisoformat(v)
    if kind == "decimal":
        return Decimal(v)
    if kind == "timedelta":
        return datetime.timedelta(seconds=v)
    return {"list": list, "tuple": tuple, "set": set, "frozenset": frozenset}[kind](decode(x) for x in v)


def clear(conn):
    for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'"):
        if not table.startswith(("_", "sqlite_")):
            if not table.replace("_", "").isalnum():
                raise ValueError("测试库表名不符合预期")
            _ = conn.execute(f'DROP TABLE "{table}"')


def offline(*args, **kwargs):
    raise AssertionError("隔离探针禁止真实行情网络")


def cleanup_fault(patch):
    execute = DurableConnection.execute
    armed = False

    def checked(connection, sql, parameters=()):
        nonlocal armed
        if (
            sql
            == "CREATE TRIGGER controlled_cleanup_failure BEFORE DELETE ON worker_gaps BEGIN SELECT RAISE(ABORT,'x'); END"
        ):
            armed = True
            return execute(connection, "SELECT 1 WHERE 0")
        if armed and sql == "DELETE FROM worker_gaps WHERE ended_at<?":
            raise OperationalError("受控清理故障")
        return execute(connection, sql, parameters)

    patch.setattr(DurableConnection, "execute", checked)


class Ledger(DurableObject):
    def case(self, index, other=False):
        case = CASES[index]
        driver = Measured(DurableStore(self.ctx.storage))
        result = {"id": case["id"]}
        try:
            kwargs = {k: decode(x) for k, x in case["params"].items()}
            driver.atomic(clear)
            suite_support.active_ctx = self.ctx
            suite_support.active_driver = driver
            suite_support.active_path = None
            suite_support.active_decoder = self.env.DECODER
            if case["needs_engine"]:
                engine = Engine(
                    Store(driver), ControlledProvider(), tuple(i.model_copy(update={"tradable": True}) for i in CATALOG)
                )
            driver.reads = driver.writes = 0
            with ExitStack() as ctx:
                patch = ctx.enter_context(pytest.MonkeyPatch.context())
                patch.setattr(MarketDataClient, "_get", offline)
                patch.setattr("app.marketdata.decode_daily", suite_support.decode_daily)
                if case["name"] in {
                    "test_search_encodes_and_coalesces_requests",
                    "test_concurrent_quotes_share_one_request_and_original_age",
                    "test_early_history_refreshes_once_under_concurrency",
                    "test_concurrent_history_coalesces_shared_sdk",
                }:
                    suite_support.cloud_transport(patch, self.env.DECODER)
                if case["module"] == "tests.test_v050_wiring":
                    from app import marketdata, marketdata_cloud

                    class Clock:
                        @staticmethod
                        def now(tz):
                            return marketdata.datetime.now(tz)

                    patch.setattr(marketdata_cloud, "datetime", Clock)
                if case["name"] == "test_gap_and_heartbeat_roll_back_together_when_cleanup_fails":
                    cleanup_fault(patch)
                fixture_values = {**kwargs, "monkeypatch": patch}
                if case["needs_engine"]:
                    fixture_values["engine"] = engine
                if "tmp_path" in case["fixtures"] or any("tmp_path" in args for _, _, args in case["setups"]):
                    fixture_values["tmp_path"] = Path(ctx.enter_context(tempfile.TemporaryDirectory()))
                if "caplog" in case["fixtures"]:
                    handler = LogCaptureHandler()
                    ctx.callback(logging.getLogger().removeHandler, handler)
                    logging.getLogger().addHandler(handler)

                    class Log:
                        @property
                        def text(self):
                            return handler.stream.getvalue()

                    fixture_values["caplog"] = Log()
                for module, name, args in case["setups"]:
                    fixture = getattr(importlib.import_module(module), name)
                    call = fixture.__wrapped__
                    values = {key: fixture_values[key] for key in args}
                    fixture_values[name] = (
                        ctx.enter_context(contextmanager(call)(**values))
                        if inspect.isgeneratorfunction(call)
                        else call(**values)
                    )
                for key in case["fixtures"]:
                    kwargs[key] = fixture_values[key]
                name = case["name"] + ("_other_account" if other else "")
                getattr(importlib.import_module(case["module"]), name)(**kwargs)
            result["ok"] = True
        except BaseException as error:
            result.update(
                ok=False,
                error=type(error).__name__,
                message=str(error)[:250],
                frames=[f"{f.filename}:{f.lineno}:{f.name}" for f in traceback.extract_tb(error.__traceback__)[-5:]],
            )
        return {**result, "read_callbacks": driver.reads, "write_callbacks": driver.writes}

    async def boundaries(self):
        from storage_cases import check

        return json.dumps(await check(self.ctx))

    async def batch(self, first, last, other=False):
        return json.dumps([self.case(i, other) for i in range(first, last) if not other or CASES[i]["second_account"]])


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        path = urlsplit(request.url).path.strip("/")
        if path == "storage-boundaries":
            from uuid import uuid4

            return Response(await self.env.LEDGER.getByName(str(uuid4())).boundaries())
        if path == "future-calendar":
            from datetime import date
            from app.calendar_table import ExchangeCalendar, Schedule, TableDefinition

            body = json.loads(await request.text())
            cal = ExchangeCalendar(
                TableDefinition(
                    date.fromisoformat(body["first"]),
                    body["timezone"],
                    tuple(Schedule(*s) for s in body["schedules"]),
                    body["days"],
                )
            )
            return Response.from_json(
                [
                    cal.last_session.to_pydatetime().date().isoformat(),
                    cal.date_to_session("2028-12-29", direction="none").to_pydatetime().date().isoformat(),
                ]
            )
        if path.startswith("calendar/"):
            from app.calendar import calendar
            from calendar_probe import year_rows

            _, market, year = path.split("/")
            return Response.from_json(year_rows(calendar(market), int(year)))
        if path == "count":
            return Response(str(len(CASES)))
        first, last = map(int, path.split("/"))
        if not 0 <= first < last <= len(CASES) or last - first > 40:
            return Response("invalid range", status=400)
        main = json.loads(await self.env.LEDGER.getByName("local-synthetic-suite").batch(first, last))
        if any(case["second_account"] for case in CASES[first:last]):
            secondary = json.loads(
                await self.env.LEDGER.getByName("local-synthetic-suite-secondary").batch(first, last, True)
            )
            by_id = {row["id"]: row for row in main}
            for row in secondary:
                result = by_id[row["id"]]
                for count in ("write_callbacks", "read_callbacks"):
                    result[count] += row[count]
                result["secondary_account_ok"] = row["ok"]
                if not row["ok"]:
                    result.update({key: row[key] for key in ("ok", "error", "message", "frames")})
        return Response(json.dumps(main))
