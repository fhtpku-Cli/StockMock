"""用旧 Python 交易引擎生成合成交易样本及其逐字段预期。"""

import json
import sys
from dataclasses import asdict, replace
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import UUID
from itertools import count

repo = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(repo / "backend"))
sys.path.insert(0, str(repo / "backend/tests"))

from app.engine import Engine
from app.models import State, OrderInput
from app.catalog import CATALOG
from app.storage import Store
from app.trading_routes import estimate_position
from test_engine import ControlledProvider, NOW


def encode(obj):
    if isinstance(obj, Decimal):
        return str(obj)
    return obj.isoformat()


def scenario(symbol, foreign):
    now = NOW.replace(hour=15 if foreign else 2)
    provider = ControlledProvider(quote_time=now - timedelta(minutes=1), price=Decimal("100"))
    initial = State(
        id="synthetic-round",
        created_at=NOW,
        cash={"CNY": Decimal("1000000.00"), "USD": Decimal("25.00"), "HKD": Decimal(0)},
    )
    with TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "ledger.sqlite3")

        def reset(c):
            c.execute("DELETE FROM rounds")
            store.save(c, initial)

        store.atomic(reset)
        engine = Engine(
            store, provider, tuple(i.model_copy(update={"tradable": True}) for i in CATALOG), clock=lambda: now
        )
        steps = []
        sequence = [(now, "buy", 100, "98.735"), (now + timedelta(days=1), "sell", 100, "102.015")]
        for i, (now, side, quantity, price) in enumerate(sequence):
            provider = replace(
                provider, quote_time=now - timedelta(minutes=1), history_day=(now - timedelta(days=1)).date()
            )
            engine.provider = provider
            r = OrderInput(
                request_id=f"synthetic-{symbol}-{i}",
                symbol=symbol,
                side=side,
                quantity=quantity,
                limit_price=Decimal("100"),
                reason="合成账本对照",
            )
            ctx = engine.preview_with_context(r, now)
            preview = estimate_position(ctx, r, None)
            o = engine.place(r, now)
            event = now + timedelta(minutes=5)
            sample = replace(
                provider.quote(symbol), price=Decimal(price), market_time=event, interval_start=now, retrieved_at=event
            )
            engine.process(symbol, (sample,), event)
            engine.process(symbol, (sample,), event)
            steps.append(
                dict(
                    now=now,
                    request=r.model_dump(mode="json"),
                    quote=asdict(provider.quote(symbol)),
                    history=[asdict(b) for b in provider.history(symbol)],
                    rates=[asdict(b) for b in provider.fx_rates()],
                    preview=preview.model_dump(mode="json"),
                    accepted=o.model_dump(mode="json"),
                    sample=asdict(sample),
                    state=store.read().model_dump(mode="json"),
                )
            )
        return dict(symbol=symbol, initial=initial.model_dump(mode="json"), steps=steps)


if __name__ == "__main__":
    sequence = count(1)

    def synthetic_id():
        return UUID(int=next(sequence))

    with patch("app.accounting.uuid4", synthetic_id), patch("app.order_builder.uuid4", synthetic_id):
        output = [scenario("600519.SS", False), scenario("AAPL", True)]
    print(json.dumps(output, default=encode, ensure_ascii=False))
