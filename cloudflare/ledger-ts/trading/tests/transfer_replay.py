"""运行两个方向的真实 SQLite 导出、恢复及幂等回执验收。"""

import json
import subprocess
import sys
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from oracle import CATALOG, ControlledProvider, Engine, NOW, OrderInput, State, Store, repo

sys.path.insert(0, str(repo / "cloudflare"))
from app.api_models import ConvertInput, ResetInput
from app.models import DomainError
from app.operations import convert, reset
from app.order_requests import order_receipt
from app.trading_routes import place_order
from ledger_transfer import export_ledger, parse_ledger, restore_ledger


def request_inputs():
    return (
        OrderInput(
            request_id="replay-sync-buy",
            symbol="600519.SS",
            side="buy",
            quantity=100,
            limit_price="100.00",
            reason="合成计划",
            save_as_plan=True,
            expected_round_id="synthetic-round",
        ),
        ConvertInput(request_id="replay-convert", currency="USD", amount="5.00", expected_round_id="synthetic-round"),
        ResetInput(request_id="replay-reset", confirmation="重新开始"),
        OrderInput(request_id="replay-rejection", symbol="600519.SS", side="buy", quantity=1, limit_price="100.0"),
    )


def exercise(store, new):
    e = Engine(
        store, ControlledProvider(), tuple(i.model_copy(update={"tradable": True}) for i in CATALOG), clock=lambda: NOW
    )
    r, ex, restart, bad = request_inputs()
    if new:
        initial = State(id="synthetic-round", created_at=NOW, cash={"CNY": "1000000.00", "USD": "25.00", "HKD": "0"})

        def seed(c):
            c.execute("DELETE FROM rounds")
            store.save(c, initial)

        store.atomic(seed)
    before = parse_ledger(export_ledger(store))
    o = e.place(r, NOW)
    assert o.plan_snapshot and o.plan_snapshot.id == o.plan_id
    if new:
        e.cancel(o.id, NOW)
    assert e.place(r, NOW).status == "cancelled"
    convert(e, ex, NOW)
    try:
        place_order(e, bad, NOW, retry=True)
    except DomainError as err:
        assert err.code == "order_receipt_rejected"
    else:
        raise AssertionError("必须保存最终拒绝")
    fresh = reset(e, restart, NOW + timedelta(minutes=1))
    assert reset(e, restart, NOW).round_id == fresh.round_id
    assert e.place(r, NOW).status == "cancelled"
    convert(e, ex, NOW)
    for request in (ex, restart):
        assert store.snapshot(lambda c: order_receipt(c, request.request_id)) is None
        try:
            e.place(r.model_copy(update={"request_id": request.request_id}), NOW)
        except DomainError as err:
            assert err.code == "idempotency_conflict"
        else:
            raise AssertionError("跨操作编号必须冲突")
    assert store.snapshot(lambda c: c.execute("SELECT COUNT(*) FROM plans").fetchone()[0]) == 1
    if not new:
        assert before == parse_ledger(export_ledger(store))
    print(
        "Python SQLite",
        "写入" if new else "导入并重试",
        "下单同步计划/撤单/换汇/拒绝/重开/历史回执/跨操作编号全部通过",
        flush=True,
    )


if __name__ == "__main__":
    with TemporaryDirectory() as temp:
        directory = Path(temp)
        origin = Store(directory / "python.sqlite3")
        exercise(origin, True)
        (directory / "source.ndjson").write_text(export_ledger(origin))
        subprocess.run(["bun", str(Path(__file__).with_name("transfer-replay.mjs")), temp], check=True)
        backup = (directory / "return.ndjson").read_bytes()
        recovered = Store(directory / "reverse.sqlite3")
        restore_ledger(recovered, backup)
        assert parse_ledger(backup) == parse_ledger(export_ledger(recovered))
        exercise(recovered, False)
