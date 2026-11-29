"""以同一合成账本和时钟核对本机 HTTP 与云端轻量分发结果。"""

from __future__ import annotations

import json
import re
import sys
from datetime import UTC, datetime
from pathlib import Path

import pytest
from app.engine import Engine
from app.main import create_app
from app.plan_worker import PlanWorker
from app.runtime_store import RuntimeStore
from app.storage import Store
from app.worker import Worker
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from tests.test_api import PASSWORD
from tests.test_engine import NOW, ControlledProvider, request

from cloudflare.http.router import build_router

BASE = "https://testserver"
UNKNOWN = "00000000-0000-4000-8000-000000000001"


class Clock(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz or UTC)


@pytest.fixture
def paired(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PAPER_ALLOWED_HOSTS", "testserver")
    for name, module in tuple(sys.modules.items()):
        if name.startswith("app.") and getattr(module, "datetime", None) is datetime:
            monkeypatch.setattr(module, "datetime", Clock)
    engine = Engine(Store(tmp_path / "synthetic.sqlite3"), ControlledProvider())
    runtime = RuntimeStore(engine.store)
    cloud = build_router(engine, Worker(engine, runtime), PlanWorker(engine, runtime), runtime, PASSWORD)
    app = create_app(engine, PASSWORD, run_worker=False, runtime=runtime)
    if not any(getattr(route, "path", None) == "" for route in app.routes):
        assets = tmp_path / "frontend"
        assets.mkdir()
        app.mount("/", StaticFiles(directory=assets), name="frontend")
    with TestClient(app, base_url=BASE) as native:
        yield native, cloud, engine


def compare(native, cloud, verb, path, *, payload=b"", headers=None):
    headers = dict(headers or {})
    if cookie := native.cookies.get("paper_session"):
        headers["cookie"] = "paper_session=" + cookie
    response = native.request(verb, path, content=payload, headers=headers, follow_redirects=False)
    code, out_headers, content = cloud.dispatch(verb, BASE + path, headers, payload, client_ip="testclient")
    assert response.status_code == code, (verb, path, response.text, content)
    if out_headers.get("content-type") == "application/json":
        assert response.json() == json.loads(content), (verb, path, response.text, content)
    else:
        assert response.content == content, (verb, path)
    for name in ("content-type", "content-disposition", "allow", "location"):
        assert response.headers.get(name) == out_headers.get(name), (verb, path, name)
    return code


def concrete(template, active):
    values = {"market": "CN", "symbol": "600519.SS", "round_id": active, "subject_type": "plan"}
    return re.sub(r"{(\w+)}", lambda m: values.get(m[1], UNKNOWN), template)


def test_route_inventory_and_all_protected_endpoints(paired):
    native, cloud, engine = paired
    routes = {(r.declaration.method, r.declaration.path) for r in cloud.routes}
    actual = {(method, r.path) for r in native.app.routes if r.path.startswith("/api/") for method in r.methods}
    assert routes == actual
    active = engine.store.read().id
    for verb, template in sorted(routes):
        if template.startswith("/api/auth/"):
            continue
        path = concrete(template, active)
        assert compare(native, cloud, verb, path) == 401
    assert native.post("/api/auth/login", json={"password": PASSWORD}).status_code == 200
    for verb, template in sorted(routes):
        if template.startswith("/api/auth/"):
            continue
        path = concrete(template, active)
        if path.endswith("/search"):
            path += "?q="
        compare(native, cloud, verb, path)


def test_declared_validation_and_csv_on_both_surfaces(paired):
    native, cloud, _engine = paired
    assert native.post("/api/auth/login", json={"password": PASSWORD}).status_code == 200
    for path in (
        "/api/ledger/page?limit=0&offset=-2",
        "/api/plans?unknown=1&unknown=2",
        "/api/instruments/search?q=" + "a" * 81,
        "/api/rounds/not-a-uuid/ledger",
        "/api/markets/ZZ/session",
        "/api/snapshots/range?start_date=2026-06-04&end_date=2026-06-01",
        "/api/ledger/page?limit=0&limit=2",
        "/api/ledger/export.csv",
        "/api/orders/",
        "/api/missing",
    ):
        compare(native, cloud, "GET", path)
    compare(native, cloud, "PUT", "/api/health")
    for payload in (b"", b"{}", b"null", b"{bad", b'{"symbol": 3}'):
        compare(
            native,
            cloud,
            "POST",
            "/api/orders/size?percent=102",
            payload=payload,
            headers={"content-type": "application/json"},
        )
    compare(native, cloud, "POST", "/api/orders", payload=b"test", headers={"content-type": "text/plain"})


def test_login_logout_session_cookies_and_cross_instance_revocation(paired):
    native, cloud, _engine = paired
    headers = {"content-type": "application/json"}
    code, response, _ = cloud.dispatch(
        "POST", BASE + "/api/auth/login", headers, json.dumps({"password": PASSWORD}).encode(), client_ip="testclient"
    )
    assert code == 200
    assert {"HttpOnly", "Secure", "Max-Age=43200", "Path=/", "SameSite=strict"} <= set(
        response["set-cookie"].split("; ")
    )
    cookie = response["set-cookie"].split(";", 1)[0]
    assert native.get("/api/auth/session", headers={"cookie": cookie}).json()["authenticated"]
    status, logout, _ = cloud.dispatch(
        "POST", BASE + "/api/auth/logout", {"cookie": cookie}, b"", client_ip="testclient"
    )
    assert status == 200
    assert "Max-Age=0" in logout["set-cookie"]
    assert not native.get("/api/auth/session", headers={"cookie": cookie}).json()["authenticated"]


def test_authentication_precedes_body_and_unknown_routes_do_not_authenticate(paired):
    native, cloud, _ = paired
    before_read = cloud.prepare("POST", BASE + "/api/orders", {}, client_ip="testclient")
    assert not callable(before_read)
    assert before_read[0] == 401
    assert json.loads(before_read[2])["detail"]["code"] == "login_required"
    assert cloud.dispatch("POST", BASE + "/api/orders", {}, b"{bad", client_ip="testclient")[0] == 401
    unknown = cloud.prepare("GET", BASE + "/api/not-a-route", {}, client_ip="testclient")
    assert not callable(unknown)
    assert unknown[0] == 404
    login = cloud.prepare(
        "POST", BASE + "/api/auth/login", {"content-type": "application/json"}, client_ip="testclient"
    )
    assert callable(login)
    assert login(b"{")[0] == 422
    assert native.post("/api/auth/login", json={"password": PASSWORD}).is_success
    headers = {"cookie": "paper_session=" + native.cookies["paper_session"]}
    authenticated = cloud.prepare("POST", BASE + "/api/orders", headers, client_ip="testclient")
    assert callable(authenticated)
    assert authenticated(b"{")[0] == 422


def test_order_write_receipt_replay_and_business_error(paired):
    native, cloud, engine = paired
    assert native.post("/api/auth/login", json={"password": PASSWORD}).is_success
    body = request()
    headers = {"content-type": "application/json", "X-StockMock-Retry": "1"}
    assert (
        compare(native, cloud, "POST", "/api/orders", payload=body.model_dump_json().encode(), headers=headers) == 200
    )
    assert len(engine.store.read().orders) == 1
    invalid = {**body.model_dump(mode="json"), "save_as_plan": True}
    assert compare(native, cloud, "POST", "/api/orders", payload=json.dumps(invalid).encode(), headers=headers) == 422
    assert compare(native, cloud, "GET", "/api/orders/receipts/" + body.request_id) == 200
    other = request().model_copy(update={"symbol": "SYNTHETIC.UNKNOWN"})
    code = compare(native, cloud, "POST", "/api/orders", payload=other.model_dump_json().encode(), headers=headers)
    assert 400 <= code < 500
    assert compare(native, cloud, "GET", "/api/orders/receipts/" + other.request_id) == code
    assert len(engine.store.read().orders) == 1
