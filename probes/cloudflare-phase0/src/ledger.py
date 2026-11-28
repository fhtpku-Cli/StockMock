import json
import sys
import time
from uuid import uuid4

import tick_fixture
from pyodide.ffi import JsException
from workers import DurableObject


class LedgerProbe(DurableObject):
    async def account_summary(self):
        state = tick_fixture.ProbeStore(self.ctx.storage).read()
        return json.dumps(
            {
                "cash_cny": str(state.cash["CNY"]),
                "quantity": sum(lot.quantity for lot in state.lots),
                "ledger_rows": len(state.ledger),
                "order_status": state.orders[0].status,
            }
        )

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
            except (ValueError, JsException) as exc:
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
        self.tick_count = getattr(self, "tick_count", 0) + 1
        result.update(
            wasm_bytes_before=before,
            wasm_bytes_after=linear_memory(),
            instance_tick=self.tick_count,
            fastapi_loaded="fastapi" in sys.modules,
        )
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
