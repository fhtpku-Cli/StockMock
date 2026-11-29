"""向同一个测试对象注入一次提交后的异常并核对独立后台恢复和账本内容。"""

import argparse
import json
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4


def scenario(base, task):
    fixture = str(uuid4())
    cookie = ""

    def send(path, payload=None):
        nonlocal cookie
        headers = {"Content-Type": "application/json", "X-Fixture": fixture, "Cookie": cookie}
        try:
            res = urlopen(
                Request(base + path, headers=headers, data=json.dumps(payload).encode() if payload else None),
                timeout=30,
            )
        except HTTPError as error:
            res = error
        with res:
            if header := res.headers.get("set-cookie"):
                cookie = header.split(";", 1)[0]
            content = res.read()
            return res.status, json.loads(content) if content.startswith(b"{") else None

    assert send("/_fixture/setup")[0] == 200
    assert send("/api/auth/login", {"password": "local-synthetic-password-3817"})[0] == 200
    assert send("/_fixture/recovery/" + task)[0] == 200
    trade, plan = "/_fixture/alarm", "/_fixture/poll"
    calls = [send(trade)[0], send(plan)[0]]
    backup = send("/_fixture/recovery-backup")[1]
    view = send("/api/health")[1]
    before = send("/_fixture/outcome")[1]
    state = json.loads(before["state"])
    assert [o["status"] for o in state["orders"]] == ["filled"] and len(state["ledger"]) == 2
    assert state["lots"][0]["quantity"] == 100 and state["cash"]["CNY"] == "990095.05"
    assert sorted(json.loads(item)["condition"] for item in before["alerts"]) == ["review_due", "target"]
    other, failed = (plan, trade) if task == "Worker" else (trade, plan)
    calls.append(send(other)[0])
    partial = send("/_fixture/outcome")[1]
    calls.append(send(failed)[0])
    after = send("/_fixture/outcome")[1]
    recovered = send("/api/health")[1]
    return {
        "backup_bytes": backup["bytes"],
        "codes": calls,
        "health": [view["status"], view["plan_worker"]["status"]],
        "last_run": [view["last_run"], view["plan_worker"]["last_run"]],
        "partial": partial["attempts"],
        "calls": after["attempts"],
        "persisted": before["state"] == after["state"] and before["alerts"] == after["alerts"],
        "recovered": [recovered["status"], recovered["plan_worker"]["status"]],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("record", type=Path)
    parser.add_argument("--port", type=int, default=19467)
    args = parser.parse_args()
    out = {name: scenario(f"http://127.0.0.1:{args.port}", name) for name in ("Worker", "PlanWorker")}
    args.record.write_text(json.dumps(out, ensure_ascii=False, indent=2))
    print(out)
    for i, name in enumerate(("Worker", "PlanWorker")):
        row = out[name]
        assert row["backup_bytes"] > 0
        assert row["codes"] == [200] * 4 and row["health"][i] != "running" and row["health"][1 - i] == "running"
        assert all(row["last_run"]) and row["recovered"] == ["running", "running"] and row["persisted"]
        assert row["partial"][name] == 1 and row["calls"] == {"Worker": 2, "PlanWorker": 2}
