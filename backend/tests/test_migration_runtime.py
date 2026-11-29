"""用合成账本验证驱动注入、跨实例恢复及部分成交重放。"""

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.auth import MAX_LOGIN_ATTEMPTS
from app.engine import Engine
from app.main import create_app
from app.marketdata import Quote
from app.models import DomainError
from app.plan_worker import BATCH_SIZE, PlanWorker
from app.plans import create_plan
from app.runtime_store import RuntimeStore
from app.sql import Connection, OperationalError
from app.storage import Store
from app.worker import Worker
from tests.test_api import PASSWORD
from tests.test_engine import NOW, ControlledProvider, request, sample
from tests.test_plan_alerts import CountedProvider
from tests.test_plans import body


def test_injected_driver_rolls_back_whole_callback_and_rejects_snapshot_writes(tmp_path: Path) -> None:
    native = Store(tmp_path / "synthetic.sqlite3")
    injected = Store(native)
    original = injected.read()

    def abort(connection: Connection) -> None:
        injected.save(connection, original.model_copy(update={"watchlist": ["000001.SZ"]}))
        raise DomainError("abort", "中途取消")

    with pytest.raises(DomainError, match="中途取消"):
        injected.atomic(abort)
    with pytest.raises(OperationalError):
        injected.snapshot(lambda connection: injected.save(connection, original))
    assert native.read() == original


def test_snapshot_keeps_first_read_when_separate_writer_commits(tmp_path: Path) -> None:
    store = Store(tmp_path / "synthetic.sqlite3")
    driver = Store(store)
    before = driver.read()

    def read_twice(connection: Connection) -> None:
        assert driver.load(connection) == before
        driver.atomic(lambda c: driver.save(c, before.model_copy(update={"watchlist": ["000001.SZ"]})))
        assert driver.load(connection) == before
        cursor = connection.execute("SELECT 1,NULL UNION ALL SELECT 2,'文字' UNION ALL SELECT 3,0")
        assert cursor.fetchone() == (1, None)
        assert next(iter(cursor)) == (2, "文字")
        assert cursor.fetchall() == [(3, 0)]
        assert cursor.fetchone() is None

    driver.snapshot(read_twice)
    assert driver.read().watchlist == ["000001.SZ"]


def test_persistent_auth_reopens_after_restart_and_logout_revokes(engine: Engine) -> None:
    runtime = RuntimeStore(engine.store)
    with TestClient(create_app(engine, PASSWORD, run_worker=False, runtime=runtime)) as first:
        assert first.post("/api/auth/login", json={"password": PASSWORD}).is_success
        token = first.cookies["paper_session"]
    with TestClient(
        create_app(engine, PASSWORD, run_worker=False, runtime=RuntimeStore(Store(engine.store)))
    ) as second:
        second.cookies.set("paper_session", token)
        assert second.get("/api/auth/session").json()["authenticated"]
        assert second.post("/api/auth/logout").is_success
        second.cookies.set("paper_session", token)
        assert not second.get("/api/auth/session").json()["authenticated"]
    assert not runtime.valid(token, datetime.now(UTC))


def test_persistent_rate_window_and_session_expiry(engine: Engine) -> None:
    runtime = RuntimeStore(engine.store)
    for _ in range(MAX_LOGIN_ATTEMPTS):
        assert runtime.login("test-client", NOW, MAX_LOGIN_ATTEMPTS, None) == "invalid"
    restored = RuntimeStore(Store(engine.store))
    assert restored.login("test-client", NOW, MAX_LOGIN_ATTEMPTS, "opaque") == "limited"
    later = NOW + timedelta(minutes=5)
    assert restored.login("test-client", later, MAX_LOGIN_ATTEMPTS, "opaque") == "ok"
    rows = engine.store.snapshot(lambda c: c.execute("SELECT token FROM runtime_sessions").fetchall())
    assert len(rows) == 1
    assert rows[0][0] != "opaque"
    assert runtime.valid("opaque", later)
    assert not runtime.valid("opaque", later + timedelta(hours=12))


@pytest.mark.parametrize("gap", [1, 6, -1])
def test_failure_timer_survives_short_restart_and_resets_after_gap(
    engine: Engine, monkeypatch: pytest.MonkeyPatch, gap: int
) -> None:
    order = engine.place(request(), NOW)
    _ = engine.cancel(order.id, NOW + timedelta(minutes=10))
    clock = [NOW + timedelta(minutes=30)]

    def offline(_provider: ControlledProvider, _symbol: str) -> tuple[Quote, ...]:
        raise RuntimeError

    monkeypatch.setattr(ControlledProvider, "intraday", offline)
    runtime = RuntimeStore(engine.store)
    Worker(engine, runtime, clock=lambda: clock[0]).tick()
    started = clock[0]
    clock[0] += timedelta(minutes=gap)
    Worker(engine, RuntimeStore(Store(engine.store)), clock=lambda: clock[0]).tick()
    expected = started if gap == 1 else clock[0]
    assert runtime.trade().failed_since == {order.symbol: expected}
    for elapsed in range(2, 21):
        clock[0] = expected + timedelta(minutes=elapsed)
        Worker(engine, runtime, clock=lambda: clock[0]).tick()
        assert engine.store.read().orders[0].status == ("terminated" if elapsed == 20 else "cancel_pending")
    assert not engine.store.read().ledger


def test_crash_between_two_symbols_replays_only_uncommitted_trade(
    engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    orders = [
        engine.place(request().model_copy(update={"symbol": symbol}), NOW) for symbol in ("600519.SS", "000001.SZ")
    ]
    quotes = {order.symbol: sample(engine, order) for order in orders}

    def read_time() -> datetime:
        return NOW + timedelta(minutes=6)

    def intraday(_provider: ControlledProvider, symbol: str) -> tuple[Quote, ...]:
        return (quotes[symbol],)

    monkeypatch.setattr(ControlledProvider, "intraday", intraday)
    original = Engine.process

    def crash_after_commit(
        engine: Engine, symbol: str, samples: tuple[Quote, ...], now: datetime, *, allow_timeout: bool = True
    ) -> None:
        original(engine, symbol, samples, now, allow_timeout=allow_timeout)
        raise InterruptedError

    runtime = RuntimeStore(engine.store)
    monkeypatch.setattr(Engine, "process", crash_after_commit)
    with pytest.raises(InterruptedError):
        Worker(engine, runtime, clock=read_time).tick()
    partial = engine.store.read()
    assert sorted(o.status for o in partial.orders) == ["accepted", "filled"]
    assert partial.orders[0].status == "filled"
    assert [entry.order_id for entry in partial.ledger] == [orders[0].id] * 2
    assert len(partial.ledger) == 2
    assert not engine.store.snapshot(lambda c: c.execute("SELECT * FROM worker_heartbeat").fetchall())
    monkeypatch.setattr(Engine, "process", original)
    Worker(engine, RuntimeStore(Store(engine.store)), clock=read_time).tick()
    final = engine.store.read()
    assert [(o.id, o.status) for o in final.orders] == [(o.id, "filled") for o in orders]
    assert [entry.order_id for entry in final.ledger] == [orders[0].id] * 2 + [orders[1].id] * 2
    assert len(final.ledger) == 4
    assert final.ledger[:2] == partial.ledger
    assert {lot.symbol: lot.quantity for lot in final.lots} == dict.fromkeys(quotes, 100)
    assert final.cash["CNY"] == Decimal("980190.10")
    Worker(engine, runtime, clock=read_time).tick()
    assert engine.store.read() == final


def test_plan_cursor_restored_and_reset_when_plans_empty(engine: Engine) -> None:
    runtime = RuntimeStore(engine.store)
    runtime.save_plan_cursor(7)
    worker = PlanWorker(engine, RuntimeStore(Store(engine.store)))
    assert worker.cursor == 7
    worker.tick()
    assert runtime.plan_cursor() == 0


def test_plan_restart_visits_remainder_after_first_batch(engine: Engine) -> None:
    runtime = RuntimeStore(engine.store)
    symbols = [item.symbol for item in engine.catalog[: BATCH_SIZE + 3]]
    for symbol in symbols:
        _ = create_plan(engine, body().model_copy(update={"symbol": symbol}), NOW)
    seen: list[str] = []
    engine.plan_provider = CountedProvider(seen=seen, failed_symbol="")
    PlanWorker(engine, runtime).tick()
    assert len(seen) == BATCH_SIZE
    assert runtime.plan_cursor() == BATCH_SIZE
    PlanWorker(engine, RuntimeStore(Store(engine.store))).tick()
    assert set(seen) == set(symbols)
