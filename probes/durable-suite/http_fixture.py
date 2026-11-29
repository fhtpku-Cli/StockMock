"""原 HTTP 测试使用真正云路由及当前 DO；这里只适配测试端发送请求/接收字节的形状。"""

import json as codec
import os
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import ledger_worker
import cloudflare.http.router as router_module
import suite_support
from app.marketdata import MarketDataClient
from app.marketdata_cloud import CloudMarketSource
from pyodide.ffi import run_sync
from types import SimpleNamespace
from urllib.parse import urlencode, urlsplit

from app.plan_worker import PlanWorker
from app.runtime_store import RuntimeStore
from app.views import ValuationCache
from app.worker import Worker

from cloudflare.http.router import build_router


class Headers(dict):
    def __getitem__(self, key):
        return super().__getitem__(key.lower())

    def get(self, key, default=None):
        return super().get(key.lower(), default)


class Reply:
    def __init__(self, result):
        self.status_code, self.headers, self.content = result
        self.headers = Headers(self.headers)
        self.text = self.content.decode()

    def json(self):
        return codec.loads(self.content)

    @property
    def is_success(self):
        return 200 <= self.status_code < 300


class Cookies(dict):
    def set(self, key, value):
        self[key] = value


class TestClient:
    def __init__(self, app, *, base_url="https://testserver", **kwargs):
        self.app = app
        self.base_url = base_url
        self.cookies = Cookies()

    def __enter__(self):
        if getattr(self.app, "background", None):
            account = self.app.background
            run_sync(account.alarm())
            run_sync(account.poll_plans())
            run_sync(account.ctx.storage.deleteAlarm())
        return self

    def __exit__(self, *args):
        return False

    def request(self, verb, path, *, json=None, headers=None, params=None, content=b""):
        if not urlsplit(path).scheme:
            path = self.base_url + path
        if params:
            path += ("&" if "?" in path else "?") + urlencode(params, doseq=True)
        h = {key.lower(): value for key, value in (headers or {}).items()}
        if self.cookies:
            h.setdefault("cookie", "; ".join(f"{k}={v}" for k, v in self.cookies.items()))
        if json is not None:
            h["content-type"] = "application/json"
            content = codec.dumps(json).encode()
        if isinstance(content, str):
            content = content.encode()
        reply = Reply(self.app.router.dispatch(verb, path, h, content, client_ip="testclient"))
        if cookie := reply.headers.get("set-cookie"):
            name, value = cookie.split(";", 1)[0].split("=", 1)
            if "Max-Age=0" in cookie:
                self.cookies.pop(name, None)
            else:
                self.cookies[name] = value
        return reply

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)

    def post(self, path, **kwargs):
        return self.request("POST", path, **kwargs)

    def put(self, path, **kwargs):
        return self.request("PUT", path, **kwargs)

    def delete(self, path, **kwargs):
        return self.request("DELETE", path, **kwargs)


def _fixture_market(binding):
    async def fetch(url, limit):
        return MarketDataClient()._get(url)

    async def decode(script):
        raise AssertionError("当前夹具没有美股解码响应")

    return CloudMarketSource(fetch, decode, wait=run_sync)


def create_app(engine=None, password=None, *, run_worker=True, display=None, runtime=None):
    if engine is None:
        account = SimpleNamespace(
            store=suite_support.open_test_store(Path(os.environ["PAPER_DB"])),
            router=None,
            env=SimpleNamespace(
                MARKETDATA=None, PAPER_PASSWORD=password, PAPER_PAUSED_SYMBOLS=os.getenv("PAPER_PAUSED_SYMBOLS", "")
            ),
        )

        def build(*args, **kwargs):
            account.display = kwargs["display"]
            return build_router(*args, **kwargs)

        with (
            patch.object(ledger_worker, "market_source", _fixture_market),
            patch.object(router_module, "build_router", build),
        ):
            ledger_worker.Ledger._assemble(account)
        return account
    runtime = runtime or RuntimeStore(engine.store)
    worker = Worker(engine, runtime) if Worker.__module__ == "app.worker" else Worker(engine)
    plan = PlanWorker(engine, runtime)
    cache = ValuationCache()
    background = None
    if run_worker:
        background = ledger_worker.Ledger(suite_support.active_ctx, SimpleNamespace(DAILY_BACKUP="off"))
        background.store.atomic(lambda conn: background._save(conn, "mode", "active"))
        background.worker = worker
        background.plan = plan
        background.router = True
    return SimpleNamespace(
        background=background,
        router=build_router(engine, worker, plan, runtime, password or "", display=display, cache=cache),
        state=SimpleNamespace(engine=engine, worker=worker, plan_worker=plan, valuation_cache=cache),
    )


_active_app = None


@contextmanager
def server(app, **kwargs):
    global _active_app
    previous, _active_app = _active_app, app
    try:
        yield "https://testserver"
    finally:
        _active_app = previous


def client(*args, **kwargs):
    return TestClient(_active_app)


def configured_parts():
    app = create_app(password="local-synthetic-factory", run_worker=False)
    return app.worker.engine, app.display


def configured_engine():
    return configured_parts()[0]
