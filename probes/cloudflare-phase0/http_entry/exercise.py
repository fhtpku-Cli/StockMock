import argparse
import json
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("directory", type=Path)
parser.add_argument("workers_subdomain")
parser.add_argument("--pairs", type=int, default=8)
args = parser.parse_args()
root = args.directory
token = (root / ".env.probe-key").read_text()
urls = {
    role: "https://"
    + json.loads((root / role / "wrangler.jsonc").read_text())["name"]
    + "."
    + args.workers_subdomain
    + ".workers.dev"
    for role in ("fast", "native")
}
valid = {"symbol": "TEST199", "quantity": 100}
starting = {
    "cash_cny": "1000000.00",
    "quantity": 0,
    "ledger_rows": 0,
    "order_status": "accepted",
}
finished = {
    "cash_cny": "998999.50",
    "quantity": 100,
    "ledger_rows": 2,
    "order_status": "filled",
}


def call(role, method, route, expected, payload=None, authenticated=True):
    headers = {"User-Agent": "StockMock-Phase0"}
    if authenticated:
        headers["Authorization"] = "Bearer " + token
    body = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload).encode()
    request = urllib.request.Request(
        urls[role] + route, data=body, headers=headers, method=method
    )
    try:
        response = urllib.request.urlopen(request, timeout=35)
    except urllib.error.HTTPError as exc:
        response = exc
    with response:
        status = response.status
        result = response.read(32768)
    if status != expected:
        raise ValueError(f"{role} {route}: {status}; {result[:180]!r}")
    if status == 403 and result != b"Forbidden":
        raise ValueError(f"{role} {route}: authorization response did not match")
    return json.loads(result) if status == 200 else status


def exercise(role):
    begin = datetime.now(UTC).isoformat()
    blocked = call(role, "GET", "/account", 403, authenticated=False)
    prepared = call(role, "POST", "/prepare", 200)
    assert prepared == {"state_bytes": 10548, "catalog": 200}
    before = call(role, "GET", "/account", 200)
    assert before == starting
    denied = call(role, "POST", "/trade", 403, valid, authenticated=False)
    invalid = call(role, "POST", "/trade", 422, valid | {"quantity": 0})
    after_invalid = call(role, "GET", "/account", 200)
    assert before == after_invalid
    tick = call(role, "POST", "/trade", 200, valid)
    after = call(role, "GET", "/account", 200)
    assert after == finished
    assert tick["cash_cny"] == after["cash_cny"] and tick["quantity"] == 100
    assert tick["ledger"] == [["buy", "-1000.00"], ["fee", "-0.50"]]
    assert tick["total_assets_cny"] == "999999.50" and tick["snapshot"] == "complete"
    return {
        "from": begin,
        "to": datetime.now(UTC).isoformat(),
        "unauthorized_read": blocked,
        "unauthorized_trade": denied,
        "invalid_trade": invalid,
        "before": before,
        "after_invalid": after_invalid,
        "after": after,
        "tick": tick,
    }


with (root / "http-pairs.jsonl").open("x") as output:
    for index in range(args.pairs):
        roles = ("native", "fast") if index % 2 else ("fast", "native")
        results = {role: exercise(role) for role in roles}
        response_keys = ("before", "after", "after_invalid", "invalid_trade")
        assert all(results["fast"][k] == results["native"][k] for k in response_keys)
        output.write(json.dumps(results) + "\n")
        output.flush()
        print(f"已完成 {index + 1} 组", flush=True)
        if index + 1 < args.pairs:
            time.sleep(1)
