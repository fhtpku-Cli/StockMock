"""通过本机 HTTPS 入口、账本与独立受控 HTTP 服务核对刷新、准入和搜索。"""

import argparse
import json
import ssl
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from pathlib import Path
from uuid import uuid4

parser = argparse.ArgumentParser()
parser.add_argument("record", type=Path)
parser.add_argument("--ledger-port", type=int, default=19472)
parser.add_argument("--edge-port", type=int, default=19463)
args = parser.parse_args()
direct = f"http://127.0.0.1:{args.ledger_port}"
public = f"https://localhost:{args.edge_port}"
ctx = ssl._create_unverified_context()
out = {}


def case(key, market):
    cookie = ""

    def send(path, body=None, headers=None, expected=200, edge=False):
        nonlocal cookie
        h = {"Cookie": cookie, "Content-Type": "application/json", "X-Fixture": key, **(headers or {})}
        try:
            res = urlopen(
                Request(
                    (public if edge else direct) + path,
                    headers=h,
                    data=json.dumps(body).encode() if body is not None else None,
                ),
                context=ctx,
                timeout=35,
            )
        except HTTPError as err:
            res = err
        with res:
            b = res.read()
            assert res.status in ((expected,) if isinstance(expected, int) else expected), (path, res.status, b[:450])
            if header := res.headers.get("set-cookie"):
                cookie = header.split(";")[0]
            return json.loads(b) if b.startswith((b"[", b"{")) else None

    send("/_fixture/setup")
    if market == "discovery":
        send("/api/instruments/search?q=688981", expected=401, edge=True)
    send("/api/auth/login", {"password": "local-synthetic-password-3817"}, edge=market == "discovery")
    if market == "discovery":
        send("/api/rounds/reset", {"request_id": str(uuid4()), "confirmation": "重新开始"}, edge=True)
    warm = send("/_fixture/http/start")
    assert warm["close"] == "100" and warm["purposes"] == 3
    if market == "concurrent":
        result = send("/_fixture/http/concurrent")
        bars = result["bars"]
        assert len(bars) == 8 and len(set(tuple(b) for b in bars)) == 1
        assert bars[0][0] == "105" and warm["acquired"] < result["bound"] <= bars[0][1]
        assert send("/_fixture/http/status")["calls"] == ["history", "history"]
        out[market] = {"requests": 8, "history_downloads": 2, "distinct_fresh_values": 1}
    elif market == "order":
        b = {
            "request_id": str(uuid4()),
            "symbol": "600519.SS",
            "side": "buy",
            "order_type": "limit",
            "quantity": 100,
            "limit_price": "112",
        }
        for path in ["/api/orders/preview", "/api/orders/size", "/api/orders"]:
            response = send(path, b)
        assert response["daily_upper"] == "115.50" and response["daily_lower"] == "94.50", response
        snap = send("/_fixture/http/status")
        assert snap["close"] == "105" and snap["acquired"] > warm["acquired"] and snap["calls"].count("history") == 2
        assert send("/api/orders")[0]["first_candidate_interval"]["status"] == "available"
        assert (
            send("/_fixture/http/status")["database"] == snap["database"]
            and "first_candidate_interval" not in snap["database"]
        )
        out[market] = dict(
            upper=response["daily_upper"], lower=response["daily_lower"], history_downloads=2, immutable=True
        )
    else:
        search = send("/api/instruments/search?q=688981", edge=True)
        assert "688981.SS" in [i["symbol"] for i in search["items"]]
        assert "首次模拟买入时" in search["message"]
        send("/api/watchlist", {"symbol": "688981.SS"}, {"Origin": "https://else.invalid"}, expected=403, edge=True)
        send("/api/watchlist", {"symbol": "688981.SS"}, edge=True)
        send(
            "/api/orders/preview",
            {
                "symbol": "688981.SS",
                "side": "buy",
                "quantity": 100,
                "request_id": "observation-test",
                "order_type": "market",
            },
            expected=(404, 409),
            edge=True,
        )
        assert not json.loads(send("/_fixture/http/status")["database"])["orders"]
        send("/_fixture/http/start")
        watch = send("/api/watchlist", edge=True)
        found = next(i for i in watch if i["symbol"] == "688981.SS")
        assert not found["tradable"] and found["lot_size"] is None
        out[market] = dict(source="workerd service binding", watch_persisted=True, order_count=0, cross_origin=403)
    args.record.write_text(json.dumps(out, indent=2))


for market in ["concurrent", "order", "discovery"]:
    case("account" if market == "discovery" else str(uuid4()), market)
print(out)
