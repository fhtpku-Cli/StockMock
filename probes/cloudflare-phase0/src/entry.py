"""用单个临时对象测试 Python 回调的 SQLite 提交与回滚。"""

import hashlib
import hmac
import json
import logging
import time
from datetime import UTC, datetime
from zoneinfo import ZoneInfo
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import FastAPI
from pydantic import BaseModel
import public_sources
import tick_fixture
from workers import asgi
from workers import Request
from workers import DurableObject, Response, WorkerEntrypoint, fetch


app = FastAPI()


class CatalogSummary(BaseModel):
    candidates: int


@app.post("/framework")
async def framework() -> CatalogSummary:
    return CatalogSummary(candidates=200)


class LedgerProbe(DurableObject):
    async def inspect_transactions(self):
        store = self.ctx.storage
        sql = store.sql
        sql.exec(
            "CREATE TABLE IF NOT EXISTS samples (id TEXT PRIMARY KEY, payload TEXT)"
        )
        run = uuid4().hex
        payload = json.dumps(
            {
                "catalog": [f"TEST-{i:03}" for i in range(200)],
                "round": {"synthetic_note": "x" * 10_240},
            }
        )

        def insert(key):
            sql.exec("INSERT INTO samples VALUES (?, ?)", run + key, payload)

        def rolled_back(operation):
            try:
                store.transactionSync(operation)
            except Exception as exc:
                return type(exc).__name__
            return None

        def abort():
            insert("-abort")
            raise ValueError("intentional rollback")

        def conflict():
            insert("-conflict")
            insert("-commit")

        store.transactionSync(lambda: insert("-commit"))
        abort_error = rolled_back(abort)
        conflict_error = rolled_back(conflict)
        rows = sql.exec(
            "SELECT id, payload FROM samples WHERE id LIKE ?", run + "%"
        ).toArray()
        committed_only = (
            len(rows) == 1
            and rows[0].id == run + "-commit"
            and rows[0].payload == payload
        )
        sql.exec("DELETE FROM samples WHERE id LIKE ?", run + "%")
        return json.dumps(
            {
                "commit_and_readback": committed_only,
                "abort": abort_error,
                "unique_conflict": conflict_error,
                "rolled_back_both": committed_only
                and bool(abort_error)
                and bool(conflict_error),
            }
        )

    async def prepare_tick(self):
        size = self.ctx.storage.transactionSync(
            lambda: tick_fixture.prepare(self.ctx.storage)
        )
        return json.dumps({"state_bytes": size, "catalog": 200})

    async def measure_tick(self):
        import pyodide_js

        def linear_memory():
            return pyodide_js._module.HEAP8.byteLength

        before = linear_memory()
        result = {}
        self.ctx.storage.transactionSync(
            lambda: result.update(tick_fixture.run(self.ctx.storage))
        )
        result.update(wasm_bytes_before=before, wasm_bytes_after=linear_memory())
        return json.dumps(result)

    async def arm(self):
        store = self.ctx.storage
        store.sql.exec(
            "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, at_ms INTEGER)"
        )
        store.sql.exec("DELETE FROM events")
        await store.setAlarm(int(time.time() * 1000) + 2000)
        return "armed"

    async def alarm(self, *args):
        store = self.ctx.storage
        now = int(time.time() * 1000)
        store.sql.exec("INSERT INTO events(at_ms) VALUES (?)", now)
        if store.sql.exec("SELECT COUNT(*) AS n FROM events").one().n == 1:
            await store.setAlarm(now + 45_000)
            raise RuntimeError("intentional alarm failure after reschedule")

    async def events(self):
        store = self.ctx.storage
        times = [
            row.at_ms
            for row in store.sql.exec("SELECT at_ms FROM events ORDER BY seq").toArray()
        ]
        return json.dumps({"events": times, "scheduled": await store.getAlarm()})


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        header = request.headers.get("Authorization") or ""
        if not hmac.compare_digest(
            hashlib.sha256(header.encode()).hexdigest(), self.env.PROBE_DIGEST
        ):
            return Response("Forbidden", status=403)
        path = urlsplit(request.url).path
        if request.method != "POST":
            return Response("Not found", status=404)
        if path.startswith("/decode/"):
            symbol = path.split("/")[-1]
            return await self.env.DECODER.fetch(
                Request("https://probe.invalid/" + symbol)
            )
        if path == "/sources":
            return Response(await public_sources.inspect())
        if path == "/framework":
            return await asgi.fetch(app, request, self.env, self.ctx)
        obj = self.env.LEDGER.getByName("synthetic")
        if path == "/transactions":
            return Response(await obj.inspect_transactions())
        if path == "/prepare":
            return Response(await obj.prepare_tick())
        if path == "/tick":
            return Response(await obj.measure_tick())
        if path == "/arm":
            return Response(await obj.arm())
        if path == "/events":
            return Response(await obj.events())
        if path == "/runtime":
            start = time.monotonic()
            fx = await fetch(
                "https://api.frankfurter.dev/v2/rates?base=CNY&quotes=USD,HKD"
            )
            rows = json.loads(await fx.text())
            zones = {}
            for zone in ("America/New_York", "Asia/Shanghai", "Asia/Hong_Kong"):
                try:
                    zones[zone] = [
                        datetime(2027, month, 15, tzinfo=ZoneInfo(zone))
                        .utcoffset()
                        .total_seconds()
                        for month in (1, 7)
                    ]
                except KeyError:
                    zones[zone] = "missing"
            logging.getLogger("phase0").info("synthetic runtime probe")
            return Response(
                json.dumps(
                    {
                        "zones": zones,
                        "ttl_elapsed": time.monotonic() - start,
                        "utc_year": datetime.now(UTC).year,
                        "uuid_version": uuid4().version,
                        "fx_status": fx.status,
                        "fx_rows": len(rows),
                    }
                )
            )
        return Response("Not found", status=404)
