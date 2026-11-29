from __future__ import annotations

import asyncio
import hmac
import re
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from io import BytesIO
from urllib.parse import urlsplit

from workers import DurableObject, Response

from app.activated_registry import RuleProvider
from app.catalog import instrument
from app.engine import Engine
from app.marketdata import MarketDataClient
from app.plan_worker import PlanWorker
from app.runtime_store import RuntimeStore
from app.sql import DatabaseError
from app.storage import Store
from app.worker import Worker
from bridge import market_source
from durable_store import DurableStore
from ledger_transfer import export_ledger, restore_payload


class BodyTooLarge(ValueError):
    pass


class LedgerActivity:
    """行情等待期间允许其他业务请求进入。维护变更先阻止新请求，再等在途操作结束。"""

    def __init__(self):
        self.admission = asyncio.Lock()
        self.idle = asyncio.Event()
        self.idle.set()
        self.active = 0

    @asynccontextmanager
    async def business(self):
        async with self.admission:
            self.active += 1
            self.idle.clear()
        try:
            yield
        finally:
            self.active -= 1
            if not self.active:
                self.idle.set()

    @asynccontextmanager
    async def exclusively(self):
        async with self.admission:
            await self.idle.wait()
            yield


async def read_body(request, limit):
    size = request.headers.get("Content-Length")
    if size and size.isdecimal() and int(size) > limit:
        raise BodyTooLarge
    if not request.body:
        return b""
    reader = request.body.getReader()
    data = BytesIO()
    try:
        while True:
            part = await reader.read()
            if part.done:
                return data.getvalue()
            if data.tell() + part.value.byteLength > limit:
                await reader.cancel()
                raise BodyTooLarge
            data.write(part.value.to_bytes())
    finally:
        reader.releaseLock()


def reply(status, message):
    return Response.from_json(
        {"detail": message}, status=status, headers={"Cache-Control": "no-store"}
    )


class Ledger(DurableObject):
    def __init__(self, ctx, env):
        super().__init__(ctx, env)
        self.activity = LedgerActivity()
        self.plan_running = False
        self.store = Store(DurableStore(ctx.storage))
        self.store.atomic(
            lambda c: c.execute(
                "CREATE TABLE IF NOT EXISTS cloud_settings(name TEXT PRIMARY KEY,value TEXT NOT NULL)"
            )
        )
        self.router = None

    def _setting(self, name):
        row = self.store.snapshot(
            lambda c: c.execute(
                "SELECT value FROM cloud_settings WHERE name=?", (name,)
            ).fetchone()
        )
        return None if row is None else row[0]

    @staticmethod
    def _save(conn, name, value):
        conn.execute(
            "INSERT INTO cloud_settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
            (name, value),
        )

    def _maintenance(self):
        return self._externally_held() or self._setting("mode") != "active"

    def _externally_held(self):
        return getattr(self.env, "HOLD_WRITES", "0") == "1"

    def _assemble(self):
        if self.router is not None:
            return
        from cloudflare.http.router import build_router

        def client():
            return MarketDataClient(market_source(self.env.MARKETDATA))

        trade = client()
        engine = Engine(self.store, trade)
        engine.provider = RuleProvider(engine.registry, trade)
        engine.plan_provider = RuleProvider(engine.registry, client())
        engine.paused = frozenset(
            filter(None, getattr(self.env, "PAPER_PAUSED_SYMBOLS", "").split(","))
        )
        for symbol in engine.paused:
            instrument(symbol, engine.catalog)
        runtime = RuntimeStore(self.store)
        self.worker = Worker(engine, runtime)
        self.plan = PlanWorker(engine, runtime)
        self.router = build_router(
            engine,
            self.worker,
            self.plan,
            runtime,
            self.env.PAPER_PASSWORD,
            display=RuleProvider(engine.registry, client()),
        )

    async def fetch(self, request):
        path = urlsplit(request.url).path
        if path.startswith("/_maintenance/"):
            return await self._manage(request, path)
        async with self.activity.business():
            if self._externally_held():
                return reply(503, "账户恢复中")
            detail = request.method == "GET" and re.fullmatch(
                r"/api/rounds/[0-9a-fA-F-]{36}", path
            )
            if (
                self._maintenance()
                and (request.method, path)
                not in {
                    ("GET", "/api/auth/session"),
                    ("POST", "/api/auth/login"),
                    ("POST", "/api/auth/logout"),
                    ("GET", "/api/orders"),
                    ("GET", "/api/rounds"),
                }
                and not detail
            ):
                return reply(503, "账户维护中，请稍后重试")
            self._assemble()
            prepared = self.router.prepare(
                request.method,
                request.url,
                dict(request.headers),
                client_ip=request.headers.get("CF-Connecting-IP") or "unknown",
            )
            try:
                status, headers, body = (
                    prepared(await read_body(request, 128 * 1024))
                    if callable(prepared)
                    else prepared
                )
            except BodyTooLarge:
                return reply(413, "请求内容过长")
            return Response(body, status=status, headers=headers)

    async def _manage(self, request, path):
        routes = {
            "/_maintenance/status": ("GET", "STOCKMOCK_MAINTENANCE_KEY"),
            "/_maintenance/enable": ("POST", "STOCKMOCK_MAINTENANCE_KEY"),
            "/_maintenance/disable": ("POST", "STOCKMOCK_MAINTENANCE_KEY"),
            "/_maintenance/export": ("GET", "STOCKMOCK_BACKUP_KEY"),
            "/_maintenance/import": ("POST", "STOCKMOCK_IMPORT_KEY"),
        }
        if path not in routes:
            return reply(404, "未找到")
        method, name = routes[path]
        secret = getattr(self.env, name, None)
        auth = request.headers.get("Authorization") or ""
        if not secret or not hmac.compare_digest(
            auth.encode(), ("Bearer " + secret).encode()
        ):
            return reply(401, "维护凭据无效")
        if request.method != method:
            return reply(405, "请求方法不支持")
        access = self.activity.business if method == "GET" else self.activity.exclusively
        async with access():
            return await self._managed_action(request, path, secret)

    async def _managed_action(self, request, path, secret):
        if path.endswith("/status"):
            return Response.from_json(
                {
                    "maintenance": self._maintenance(),
                    "alarm": await self.ctx.storage.getAlarm(),
                }
            )
        if path.endswith("/enable"):

            def hold(conn):
                self._save(conn, "mode", "maintenance")
                if self._externally_held():
                    conn.execute("DELETE FROM runtime_sessions")
                    if key := getattr(self.env, "STOCKMOCK_IMPORT_KEY", None):
                        self._save(
                            conn, "import:" + sha256(key.encode()).hexdigest(), "used"
                        )

            RuntimeStore(self.store)
            self.store.atomic(hold)
            self.router = None
            await self.ctx.storage.deleteAlarm()
            return reply(200, "维护已开启")
        if path.endswith("/disable"):
            if self._externally_held():
                return reply(409, "恢复期间已停写")
            self._assemble()
            await self.ctx.storage.setAlarm(int(time.time() * 1000) + 60_000)
            self.store.atomic(lambda c: self._save(c, "mode", "active"))
            return reply(200, "账户已开放")
        if path.endswith("/export"):
            return Response(
                export_ledger(self.store),
                headers={
                    "Content-Type": "application/x-ndjson",
                    "Cache-Control": "no-store",
                },
            )
        if not self._maintenance():
            return reply(409, "请先开启维护")
        if self._externally_held():
            return reply(409, "时间点恢复期间暂停导入")
        consumed = "import:" + sha256(secret.encode()).hexdigest()
        if self._setting(consumed) is not None:
            return reply(409, "导入凭据已使用")
        try:
            payload = await read_body(request, 4 * 1024 * 1024)
            RuntimeStore(self.store)

            def restore(conn):
                restore_payload(conn, payload)
                for table in ("runtime_sessions", "runtime_attempts", "runtime_state"):
                    conn.execute(f"DELETE FROM {table}")
                self._save(conn, consumed, "used")

            self.store.atomic(restore)
        except BodyTooLarge:
            return reply(413, "当前导入接口一次最多接收 4 MiB，请保留原账本")
        except (ValueError, DatabaseError):
            return reply(422, "账本内容或结构不符，导入已撤销")
        self.router = None
        return reply(200, "导入完成")

    async def ensure_alarm(self):
        async with self.activity.business():
            if not self._maintenance() and await self.ctx.storage.getAlarm() is None:
                await self.ctx.storage.setAlarm(int(time.time() * 1000) + 60_000)

    @staticmethod
    def _run_tick(worker):
        try:
            worker.tick()
        except Exception as error:
            worker.record_tick_failure(error)

    async def poll_plans(self):
        async with self.activity.business():
            if self.plan_running or self._maintenance():
                return
            self.plan_running = True
            try:
                self._assemble()
                self._run_tick(self.plan)
            finally:
                self.plan_running = False

    async def alarm(self, *args):
        async with self.activity.business():
            if self._maintenance():
                return
            await self.ctx.storage.setAlarm(int(time.time() * 1000) + 60_000)
            self._assemble()
            self._run_tick(self.worker)
            local = datetime.now(UTC) + timedelta(hours=8)
            day = local.date().isoformat()
            if (
                local.hour >= 3
                and self._setting("backup_day") != day
                and getattr(self.env, "DAILY_BACKUP", "on") == "on"
            ):
                await self.env.BACKUPS.put(
                    f"ledger/{day}.jsonl", export_ledger(self.store)
                )
                self.store.atomic(lambda c: self._save(c, "backup_day", day))
