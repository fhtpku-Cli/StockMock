"""验证 workerd 同步存储回调可观察到的读隔离和提交取时边界。"""

import asyncio
from datetime import timedelta
from unittest.mock import patch

from app import review_conclusions
from app.catalog import CATALOG
from app.engine import Engine
from app.models import DomainError
from app.plans import create_plan
from app.review_conclusions import save_conclusion
from app.review_repository import read_context
from app.storage import Store
from durable_store import DurableStore
from pyodide.ffi import run_sync
from tests.test_engine import ControlledProvider, NOW
from tests.test_plans import body
from tests.test_review_conclusions import submission
from tests.test_review_edges import BeforeMidnight, AfterMidnight


async def check(ctx):
    store = Store(DurableStore(ctx.storage))
    engine = Engine(store, ControlledProvider(), CATALOG)
    before = store.read()
    reading = asyncio.Event()
    steps = []

    def read_twice(conn):
        assert store.load(conn) == before
        steps.append("first_read")
        reading.set()
        assert store.load(conn) == before
        cursor = conn.execute("SELECT 1,NULL UNION ALL SELECT 2,'文字' UNION ALL SELECT 3,0")
        assert cursor.fetchone() == (1, None) and next(iter(cursor)) == (2, "文字")
        assert cursor.fetchall() == [(3, 0)] and cursor.fetchone() is None
        steps.append("second_read")

    async def write():
        await reading.wait()
        store.atomic(lambda conn: store.save(conn, before.model_copy(update={"watchlist": ["000001.SZ"]})))
        steps.append("write_committed")

    writer = asyncio.create_task(write())
    await asyncio.sleep(0)
    store.snapshot(read_twice)
    await writer
    assert steps == ["first_read", "second_read", "write_committed"] and store.read().watchlist == ["000001.SZ"]

    plan = create_plan(engine, body().model_copy(update={"review_date": NOW.date() + timedelta(days=1)}), NOW)
    payload = submission(engine, plan.id)
    now = [BeforeMidnight.now()]
    entered = asyncio.Event()
    released = asyncio.Event()
    atomic = store.atomic

    def pending(callback):
        entered.set()
        run_sync(released.wait())
        return atomic(callback)

    class Clock:
        @staticmethod
        def now(_tz=None):
            return now[0]

    async def submit():
        try:
            save_conclusion(store, ("plan", plan.id), payload)
        except DomainError as err:
            return err.code
        raise AssertionError("跨日旧复盘提交被接受")

    with patch.object(store, "atomic", pending), patch.object(review_conclusions, "datetime", Clock):
        task = asyncio.create_task(submit())
        await entered.wait()
        now[0] = AfterMidnight.now()
        released.set()
        result = await task
    assert result == "review_conflict" and not read_context(store).conclusions
    return {"read_order": steps, "cursor_values": 3, "after_midnight": result, "saved_conclusions": 0}
