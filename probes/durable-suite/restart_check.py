"""仅在本机同一持久目录，分两次启动 workerd 验证旧格式成交回执。"""

import argparse
import json
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("stage", choices=("seed", "verify"))
    parser.add_argument("record", type=Path)
    parser.add_argument("--port", type=int, default=19472)
    args = parser.parse_args()
    states = {} if args.stage == "seed" else json.loads(args.record.read_text())
    for terminal in ("filled", "cancelled", "terminated"):
        for schema in ("current", "legacy"):
            key = terminal + "/" + schema
            state = states.setdefault(key, {"fixture": str(uuid4())})
            verify_case(args, state, terminal, schema)
    if args.stage == "seed":
        args.record.write_text(json.dumps(states))
    print(args.stage, "完成六组归档回执核对")


def verify_case(args, state, terminal, schema):
    cookie = ""

    def send(path, payload=None, expected=200):
        nonlocal cookie
        headers = {"X-Fixture": state["fixture"], "Cookie": cookie, "Content-Type": "application/json"}
        req = Request(
            f"http://127.0.0.1:{args.port}" + path,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers=headers,
        )
        try:
            response = urlopen(req, timeout=240)
        except HTTPError as error:
            response = error
        with response:
            content = response.read()
            assert response.status == expected, (path, response.status, content[:300])
            if header := response.headers.get("set-cookie"):
                cookie = header.split(";", 1)[0]
            return json.loads(content) if content.startswith((b"{", b"[")) else None

    if args.stage == "seed":
        send("/_fixture/setup")
    send("/api/auth/login", {"password": "local-synthetic-password-3817"})
    if args.stage == "seed":
        state.update(send("/_fixture/archive/" + terminal + "/" + schema))
        assert state["order"]["status"] == terminal
        send("/api/rounds/reset", {"request_id": str(uuid4()), "confirmation": "重新开始"})
        state.update(send("/_fixture/round-data"))
        print(terminal, schema, "已归档")
        return
    start = send("/_fixture/round-data")
    assert start["instance"] != state["instance"] and start["rounds"] == state["rounds"]
    for result in (
        send("/api/orders/receipts/" + state["payload"]["request_id"]),
        send("/api/orders", state["payload"]),
    ):
        assert result.pop("waiting") is None
        result.pop("first_candidate_interval")
        assert result == state["order"]
    send("/api/orders", {**state["payload"], "quantity": 200}, 409)
    assert send("/_fixture/round-data")["rounds"] == state["rounds"]
    print("新对象实例返回相同终态、相同请求返回原成交、不同请求返回 409、归档原始行与顺序完全相同。")


if __name__ == "__main__":
    main()
