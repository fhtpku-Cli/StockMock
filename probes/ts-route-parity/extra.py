import functools
import importlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from app import adjustments, personal_routes
from app.engine import Engine
from app.main import create_app
from app.storage import Store
from fastapi.testclient import TestClient
from ledger_transfer import export_ledger, restore_ledger
from tests.test_engine import ControlledProvider


def call(seed, endpoints, provider):
    with TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "synthetic.sqlite3")
        restore_ledger(store, seed)
        engine = Engine(store, provider)
        with TestClient(create_app(engine, "synthetic-local-test", run_worker=False)) as http:
            http.post("/api/auth/login", json={"password": "synthetic-local-test"}).raise_for_status()
            for method, url, body in endpoints:
                resp = http.request(method, url, json=body)
                resp.raise_for_status()
                if url.endswith("export.csv"):
                    assert len(resp.content) > 0


def pytest_configure(config):
    original = adjustments.receive_dividend

    @functools.wraps(original)
    def wrapper(engine, action_id, request, now):
        seed = export_ledger(engine.store)
        underlying = personal_routes.datetime

        class At(underlying):
            @classmethod
            def now(cls, tz=None):
                return now

        personal_routes.datetime = At
        try:
            call(
                seed,
                [("POST", "/api/adjustments/" + action_id + "/pay", request.model_dump(mode="json"))],
                engine.provider,
            )
        finally:
            personal_routes.datetime = underlying
        return original(engine, action_id, request, now)

    adjustments.receive_dividend = wrapper


if __name__ == "__main__":
    from tests.test_engine import NOW

    importlib.import_module("cf_route_capture")

    for line in (Path(os.environ["ROUTE_EVIDENCE"]) / "native.jsonl").open():
        r = json.loads(line)
        tables = [json.loads(l) for l in r["seed"].splitlines()[1:]]
        rs = next(t["rows"] for t in tables if t.get("table") == "rounds")
        archived = next((row[1] for row in rs if not row[2] and json.loads(row[3])["ledger"]), None)
        if archived and any(row[2] for row in rs):
            os.environ["PYTEST_CURRENT_TEST"] = r["test"] + "（同一已归档账本补查）"
            base = "/api/rounds/" + archived
            call(
                r["seed"],
                [
                    ("GET", s, None)
                    for s in ["/api/rounds", "/api/fx", base + "/cash-statement", base + "/ledger/export.csv"]
                ],
                ControlledProvider(quote_time=NOW),
            )
            break
    else:
        raise ValueError("找不到含历史流水的测试账本")
