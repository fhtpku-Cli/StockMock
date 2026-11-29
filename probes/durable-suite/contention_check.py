"""向同一个本地对象并发发送真实请求；不共享不同场景的数据库。"""

import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4


def scenario(base, mode, password, legacy):
    account = str(uuid4())
    cookie = ""

    def send(path, payload=None, maintenance=False):
        body = json.dumps(payload).encode() if payload is not None else None
        req = Request(
            base + path,
            data=body,
            headers={
                "X-Fixture": account,
                "Cookie": cookie,
                "Content-Type": "application/json",
                "Authorization": "Bearer local-synthetic-maintenance" if maintenance else "",
            },
        )
        try:
            response = urlopen(req, timeout=150)
        except HTTPError as exc:
            response = exc
        with response:
            return response.status, response.read().decode(), response.headers.get("set-cookie")

    assert send("/_fixture/setup")[0] == 200
    status, _, header = send("/api/auth/login", {"password": password})
    assert status == 200
    cookie = header.split(";", 1)[0]
    assert send("/_fixture/" + ("order" if mode == "maintenance" else mode))[0] == 200
    with ThreadPoolExecutor(3) as pool:
        duplicate = None
        if mode in {"order", "maintenance"}:
            initial = pool.submit(
                send,
                "/api/orders",
                {
                    "request_id": str(uuid4()),
                    "symbol": "AAPL",
                    "side": "buy",
                    "order_type": "limit",
                    "quantity": 1,
                    "limit_price": "1",
                },
            )
        else:
            initial = pool.submit(send, "/_fixture/alarm" if legacy else "/_fixture/poll")
        deadline = time.monotonic() + 8
        while not json.loads(send("/_fixture/status")[1])["entered"]:
            if time.monotonic() >= deadline:
                raise RuntimeError("来源没有实际进入等待")
            time.sleep(0.05)
        if mode == "maintenance":
            other = pool.submit(send, "/_maintenance/enable", {}, True)
        elif mode == "order":
            other = pool.submit(send, "/api/rounds/reset", {"request_id": str(uuid4()), "confirmation": "重新开始"})
        else:
            if not legacy:
                duplicate = pool.submit(send, "/_fixture/poll")
            assert send("/_fixture/seed")[0] == 200
            other = pool.submit(send, "/_fixture/alarm")
        try:
            other.result(timeout=1)
            completed = True
        except TimeoutError:
            completed = False
        during = json.loads(send("/_fixture/status")[1])["orders"]
        assert send("/_fixture/release")[0] == 200
        first, second = initial.result(), other.result()
        if duplicate:
            assert duplicate.result()[0] == 200
        last = json.loads(send("/_fixture/status")[1])
        after = last["orders"]
    blocked = None
    if mode == "maintenance":
        blocked = send(
            "/api/orders",
            {
                "request_id": str(uuid4()),
                "symbol": "AAPL",
                "side": "buy",
                "order_type": "limit",
                "quantity": 1,
                "limit_price": "1",
            },
        )[0]
        assert json.loads(send("/_fixture/status")[1])["orders"] == after
    return {
        "source_calls": last.get("source_calls"),
        "rejected_round_change": "round_changed" in first[1],
        "post_maintenance_status": blocked,
        "input_awaited": True,
        "completed_while_waiting": completed,
        "orders_during_wait": during,
        "orders_after_release": after,
        "pending_status": first[0],
        "second_status": second[0],
    }


def concurrent_sdk_failure(base):
    fixture = str(uuid4())

    def read(_):
        req = Request(base + "/_fixture/market-failure", headers={"X-Fixture": fixture})
        with urlopen(req, timeout=30) as res:
            return json.load(res)

    with ThreadPoolExecutor(8) as pool:
        return list(pool.map(read, range(8)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--port", type=int, default=19474)
    parser.add_argument("--legacy-alarm", action="store_true")
    args = parser.parse_args()
    data = {
        k: scenario(f"http://127.0.0.1:{args.port}", k, "local-synthetic-password-3817", args.legacy_alarm)
        for k in ("order", "plan", "maintenance")
    }
    if not args.legacy_alarm:
        data["sdk_errors"] = concurrent_sdk_failure(f"http://127.0.0.1:{args.port}")
    args.output.write_text(json.dumps(data, indent=2))
    print(json.dumps(data))
    assert data["maintenance"]["post_maintenance_status"] == 503 and not data["maintenance"]["completed_while_waiting"]
    assert data["maintenance"]["pending_status"] == 200 and data["maintenance"]["second_status"] == 200
    assert (
        data["order"]["completed_while_waiting"]
        and data["order"]["second_status"] == 200
        and data["order"]["pending_status"] == 409
    )
    assert data["order"]["rejected_round_change"]
    assert data["plan"]["orders_during_wait"] == ["filled"]
    assert data["plan"]["source_calls"] == 1
    assert data["sdk_errors"] == [{"type": "MarketDataError", "code": "decoder_source_changed", "downloads": 1}] * 8
