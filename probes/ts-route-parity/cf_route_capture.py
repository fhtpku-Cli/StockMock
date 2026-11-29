import contextvars
import dataclasses
import datetime as dt
import decimal
import importlib
import json
import os
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

from app import views
from app.auth import Auth
from app.engine import Engine
from app.security import AccessConfig
from app.storage import Store
from fastapi import FastAPI
from pydantic import BaseModel

root = Path(__file__).resolve().parents[2]
p = Path(os.environ["ROUTE_EVIDENCE"]).resolve(strict=True)
sys.path.insert(0, str(root / "cloudflare"))
from ledger_transfer import export_ledger

case = contextvars.ContextVar("route_case", default=None)
lock = threading.Lock()


def encode(x):
    if isinstance(x, BaseModel):
        return x.model_dump(mode="json")
    if dataclasses.is_dataclass(x):
        return dataclasses.asdict(x)
    if isinstance(x, (dt.date, dt.datetime)):
        return x.isoformat()
    if isinstance(x, decimal.Decimal):
        return str(x)
    raise TypeError(type(x).__name__)


def log(name, obj):
    with lock, (p / name).open("a") as f:
        print(json.dumps(obj, default=encode, ensure_ascii=False), file=f)


class Frozen(dt.datetime):
    @classmethod
    def now(cls, tz=None):
        c = case.get()
        if c:
            v = c["wall"]
            return v.astimezone(tz) if tz else v.astimezone().replace(tzinfo=None)
        return dt.datetime.now(tz)


modules = [
    "asset_routes",
    "analysis_routes",
    "personal_routes",
    "record_routes",
    "review_routes",
    "plan_routes",
    "trading_routes",
    "review_conclusions",
    "plans",
]
for name in modules:
    module = importlib.import_module("app." + name)
    if getattr(module, "datetime", None) is dt.datetime:
        module.datetime = Frozen

# 此健康用例允许交易后台与健康读取任意排队。原测试只等待计划后台，
# 所以把合成行情快照写与健康读取排成确定的顺序，保持同一个账本比较区间。
health_read_lock = threading.Lock()


def watches_background_health():
    return "test_health_exposes_plan_worker_progress" in os.environ.get("PYTEST_CURRENT_TEST", "")


atomic = Store.atomic


def capture_atomic(self, action):
    if watches_background_health():
        with health_read_lock:
            return atomic(self, action)
    c = case.get()
    if not c or not c.get("scheduled"):
        return atomic(self, action)

    def run(conn):
        c["transactions"].append(export_ledger(SimpleNamespace(snapshot=lambda fn: fn(conn))))
        return action(conn)

    return atomic(self, run)


Store.atomic = capture_atomic


class Tape:
    def __init__(self, obj):
        self.obj = obj

    def __getattr__(self, name):
        fn = getattr(self.obj, name)
        if name not in ("quote", "quote_reference", "fx_rates", "intraday", "history"):
            return fn

        def call(*args, **kw):
            a = case.get()
            if a is None:
                return fn(*args, **kw)
            e = dict(name=name, args=args)
            a["tape"].append(e)
            before = export_ledger(a["_store"]).splitlines()[1:] if a.get("scheduled") else None
            try:
                e["value"] = fn(*args, **kw)
                return e["value"]
            except BaseException as exc:
                e["error"] = getattr(exc, "code", type(exc).__name__)
                raise
            finally:
                if before is not None:
                    after = export_ledger(a["_store"])
                    if before != after.splitlines()[1:]:
                        e["boundary"] = after

        return call


get = Engine.__getattribute__


def engine_get(self, key):
    value = get(self, key)
    current = case.get()
    if key == "clock" and current and current["path"].startswith("/api/orders"):

        def clock():
            value_at = value()
            current.setdefault("engineTimes", []).append(value_at)
            return value_at

        return clock
    return Tape(value) if key == "provider" and current else value


Engine.__getattribute__ = engine_get
pc = views.position_change


def position(m, s, price, t, display):
    a = case.get()
    if a is not None:
        a["display"] = display is not None
    return pc(m, s, price, t, Tape(display) if display is not None and a is not None else display)


views.position_change = position
original_valid = Auth.valid


def valid(self, request):
    result = original_valid(self, request)
    if case.get() is not None:
        case.get()["validSession"] = result
    return result


Auth.valid = valid
old = FastAPI.__call__


async def observe(self, scope, receive, send):
    path = scope.get("path", "")
    prefixes = (
        "adjustments",
        "alerts",
        "cash-statement",
        "export.csv",
        "fx",
        "health",
        "journal",
        "ledger",
        "plans",
        "portfolio",
        "positions",
        "reviews",
        "rounds",
        "snapshots",
    )
    if os.getenv("ROUTE_ONLY_ORDERS"):
        prefixes = ("orders",)
    if (
        scope.get("type") != "http"
        or len(path.split("/")) < 3
        or path.split("/")[2] not in prefixes
        or not hasattr(self.state, "engine")
    ):
        return await old(self, scope, receive, send)
    if path == "/api/health" and watches_background_health():
        health_read_lock.acquire()
        try:
            return await capture_request(self, scope, receive, send, path)
        finally:
            health_read_lock.release()
    return await capture_request(self, scope, receive, send, path)


async def capture_request(self, scope, receive, send, path):
    engine = self.state.engine
    try:
        appclock = dt.datetime.now(dt.UTC)
        a = dict(
            test=os.getenv("PYTEST_CURRENT_TEST"),
            path=path,
            query=scope.get("query_string", b"").decode(),
            method=scope["method"],
            wall=appclock,
            now=appclock,
            tape=[],
            display=False,
            seed=export_ledger(engine.store),
            catalog=engine.catalog,
            worker=self.state.worker.view,
            planWorker=self.state.plan_worker.view,
            failures=dict(self.state.worker.failures),
            paused=sorted(engine.paused),
        )
    except Exception as ex:
        log("unpaired.jsonl", dict(test=os.getenv("PYTEST_CURRENT_TEST"), path=path, reason=type(ex).__name__))
        return await old(self, scope, receive, send)
    a["scheduled"] = any(
        x in (a["test"] or "")
        for x in ("fx_rounds", "continuous_changes_return", "concurrent_conclusions", "fx_stale_form")
    )
    a["transactions"] = []
    a["_store"] = engine.store
    host = dict(scope["headers"]).get(b"host", b"").decode().split(":")[0]
    a["rejectedHost"] = bool(host and host not in AccessConfig.from_env().hosts)

    a["hasSession"] = any(k == b"cookie" and b"paper_session=" in v for k, v in scope["headers"])
    from starlette.routing import Match

    for route in self.routes:
        if hasattr(route, "endpoint") and route.matches(scope)[0] is Match.FULL:
            clock = getattr(sys.modules.get(route.endpoint.__module__), "datetime", None)
            if clock is not None and clock not in (dt.datetime, Frozen):
                a["now"] = clock.now(dt.UTC)
            break
    tok = case.set(a)
    body = []
    response = []

    async def rec():
        msg = await receive()
        if msg["type"] == "http.request":
            body.append(msg.get("body", b""))
        return msg

    async def sent(msg):
        if msg["type"] == "http.response.start":
            a["status"] = msg["status"]
            a["final"] = export_ledger(engine.store)
        if msg["type"] == "http.response.body":
            response.append(msg.get("body", b""))
        await send(msg)

    try:
        return await old(self, scope, rec, sent)
    finally:
        case.reset(tok)
        route = scope.get("route")
        a["route"] = getattr(route, "path", path)
        a.pop("wall")
        a.pop("_store")
        a["body"] = b"".join(body).decode()
        a["response"] = b"".join(response).decode()
        try:
            log(os.getenv("ROUTE_CAPTURE_FILE", "native.jsonl"), a)
        except Exception as ex:
            log("unpaired.jsonl", dict(test=a["test"], path=path, reason=type(ex).__name__))


FastAPI.__call__ = observe
