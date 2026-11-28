"""单一已知交易日的合成账户。使用真实模型、撮合与快照逻辑，行情和时钟固定。"""

from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace

import probe_core as core

NOW = datetime(2026, 11, 27, 2, 5, 1, tzinfo=UTC)
START = NOW.replace(minute=0, second=0)
END = NOW.replace(second=0)
SCHEMA = (
    "CREATE TABLE IF NOT EXISTS rounds(id TEXT PRIMARY KEY, active INTEGER, data TEXT)",
    "CREATE TABLE IF NOT EXISTS adjustments(round_id TEXT, data TEXT)",
    "CREATE TABLE IF NOT EXISTS snapshots(round_id TEXT, day TEXT, data TEXT)",
    "CREATE TABLE IF NOT EXISTS worker_heartbeat(id INTEGER PRIMARY KEY, last_success TEXT)",
    "CREATE TABLE IF NOT EXISTS worker_gaps(id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, markets TEXT, cause TEXT)",
)


class SampleClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz)


def sample_open(item, when):
    if item.market != "CN" or when.date() != NOW.date():
        raise ValueError("fixture calendar does not cover this date or market")
    return START <= when <= NOW


class Connection:
    def __init__(self, storage):
        self.sql = storage.sql

    def execute(self, query, params=()):
        cursor = self.sql.exec(query, *params)
        return SimpleNamespace(fetchall=lambda: cursor.raw().toArray())


class ProbeStore:
    def __init__(self, storage):
        self.connection = Connection(storage)

    def transaction(self):
        # 整个测量回调已在 DO 的 transactionSync 内。
        return nullcontext(self.connection)

    def read(self):
        return self.load(self.connection)

    def load(self, connection):
        return core.State.model_validate_json(
            connection.sql.exec("SELECT data FROM rounds WHERE active=1").one().data
        )

    def save(self, connection, state):
        connection.sql.exec(
            "INSERT OR REPLACE INTO rounds VALUES (?,1,?)",
            state.id,
            state.model_dump_json(),
        )


def prepare(storage):
    for statement in SCHEMA:
        storage.sql.exec(statement)
    for table in ("rounds", "snapshots", "worker_heartbeat", "worker_gaps"):
        storage.sql.exec("DELETE FROM " + table)
    order = core.Order(
        id="probe-order",
        request_id="probe-request",
        symbol="TEST199",
        side="buy",
        order_type="limit",
        quantity=100,
        price_bound=10,
        limit_price=10,
        currency="CNY",
        source="fixture",
        reserved_cny=1001,
        created_at=START,
        active_at=START,
        expires_at=END + timedelta(minutes=10),
    )
    note = core.Journal(id="probe-note", text="x" * 9500, created_at=START)
    state = core.State(id="probe", created_at=START, orders=[order], journal=[note])
    store = ProbeStore(storage)
    store.save(store.connection, state)
    return len(state.model_dump_json().encode())


def run(storage):
    core.datetime = SampleClock
    core.is_open = sample_open
    core.sellable_time = lambda item, event: datetime(2026, 11, 30, 1, 30, tzinfo=UTC)
    catalog = tuple(
        core.Instrument(
            symbol=f"TEST{i:03}",
            name="样本",
            market="CN",
            currency="CNY",
            kind="stock",
            lot_size=100,
            tick_size="0.01",
            tradable=True,
        )
        for i in range(200)
    )
    quote = core.Quote(
        "TEST199",
        Decimal(10),
        "CNY",
        END,
        NOW,
        "fixture",
        True,
        START,
        Decimal(1000),
    )
    provider = SimpleNamespace(
        intraday=lambda symbol: (quote,),
        quote=lambda symbol: quote,
        fx_rates=lambda: (),
    )
    engine = core.Engine()
    engine.store = ProbeStore(storage)
    engine.catalog = catalog
    engine.provider = provider
    worker = core.Worker(engine)
    worker.tick()
    state = engine.store.read()
    point = core.ValuationSnapshot.model_validate_json(
        storage.sql.exec("SELECT data FROM snapshots").one().data
    )
    heartbeat = (
        storage.sql.exec("SELECT last_success FROM worker_heartbeat").one().last_success
    )
    if (
        worker.view.status != "running"
        or state.orders[0].status != "filled"
        or state.cash["CNY"] != Decimal("998999.50")
        or len(state.lots) != 1
        or state.lots[0].quantity != 100
        or state.orders[0].fee != Decimal("0.50")
        or len(state.ledger) != 2
        or point.total_assets_cny != Decimal("999999.50")
        or point.status != "complete"
        or not heartbeat
    ):
        raise ValueError("synthetic tick result mismatch")
    return {
        "filled": 1,
        "cash_cny": str(state.cash["CNY"]),
        "quantity": state.lots[0].quantity,
        "fee_cny": str(state.orders[0].fee),
        "ledger": [(row.kind, str(row.amount)) for row in state.ledger],
        "total_assets_cny": str(point.total_assets_cny),
        "ledger_rows": len(state.ledger),
        "snapshot": point.status,
        "heartbeat": bool(heartbeat),
    }
