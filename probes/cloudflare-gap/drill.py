from setup import root, repo, Account
from datetime import datetime, UTC
import json
import re
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, str(repo / "backend"))
from app.worker import GAP_THRESHOLD, gap_markets

case = sys.argv[1]
assert case in {"closed", "session"}
name = json.loads((root / "gateway/wrangler.jsonc").read_text())["name"]
base = re.search(
    r"https://" + re.escape(name) + r"\.[a-z0-9-]+\.workers\.dev", (root / "gateway-deploy.log").read_text()
).group()
key = (root / ".key").read_text()


def record(label, data):
    (root / (label + ".json")).write_text(json.dumps(data, indent=2, ensure_ascii=False, default=str))


def events(label, **data):
    with (root / "events.jsonl").open("a") as out:
        out.write(
            json.dumps(dict(time=datetime.now(UTC).isoformat(), event=label, **data), ensure_ascii=False)
            + "\n"
        )
    print(label, data, flush=True)


def request(req):
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            data = e.read().decode()
            if e.code in (502, 503, 504) and data.startswith("<") and attempt < 4:
                continue
            try:
                b = json.loads(data)
            except ValueError:
                b = data[:550]
            return e.code, b
        except OSError:
            if attempt == 4:
                raise
            time.sleep(2)


def call(path, status=200):
    req = urllib.request.Request(
        base + "/" + path,
        method="POST",
        headers={"Authorization": "Bearer " + key, "User-Agent": "StockMock-fixed-synthetic-probe"},
    )
    code, data = request(req)
    if code != status:
        raise RuntimeError((path, code, str(data)[:500]))
    return data


def configured_cron(method="GET", expr=None):
    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/accounts/"
        + account.id
        + "/workers/scripts/"
        + name
        + "/schedules",
        method=method,
        headers={"Authorization": "Bearer " + account.token, "Content-Type": "application/json"},
        data=json.dumps(expr).encode() if expr is not None else None,
    )
    code, body = request(req)
    if code != 200 or not body["success"]:
        raise ValueError((method, code, str(body)[:250]))
    data = body["result"]
    data = data.get("schedules", []) if isinstance(data, dict) else data
    return sorted(r["cron"] for r in data)


def set_cron(expr):
    configured_cron("PUT", [{"cron": v} for v in expr])
    for _ in range(10):
        if configured_cron() == expr:
            return
        time.sleep(2)
    raise AssertionError("Cron 配置回读不一致")


def stamp(x):
    return datetime.fromisoformat(x)


def normal_tables(r):
    return {t["table"]: t for t in r["tables"] if t["table"] not in ("worker_heartbeat", "worker_gaps")}


def fingerprint(r):
    return dict(orders=r["orders"], lots=r["lots"], cash=r["cash"], ledger=r["ledger"])


def pending_heartbeat(old=None):
    for _ in range(40):
        r = call("facts")
        if r["heartbeat"] is not None and (old is None or stamp(r["heartbeat"]) > stamp(old)):
            return r
        time.sleep(4)
    raise AssertionError("平台闹钟未写心跳")


account = Account()
from active_memory import capture_identity, extra


def run():
    capture_identity()
    initial = call("facts")
    assert (
        initial["maintenance"]
        and initial["alarm"] is None
        and not initial["gaps"]
        and not initial["heartbeat"]
    )
    assert len(initial["tables"]) == 12 and fingerprint(initial)["orders"] == 0 and initial["r2"] is False
    record("initial", initial)
    cron = configured_cron()
    assert cron == ["* * * * *"], cron
    events("初始隔离站维护状态", cron=cron, tables=12)
    call("resume")
    baseline = pending_heartbeat()
    assert not baseline["maintenance"] and baseline["alarm"] and not baseline["gaps"]
    record("baseline", baseline)
    call("hold")
    set_cron([])
    held = call("facts")
    record("hold", held)
    assert held["heartbeat"] == baseline["heartbeat"] and held["maintenance"] and held["alarm"] is None
    assert normal_tables(held) == normal_tables(baseline) and fingerprint(held) == fingerprint(baseline)
    call("closed-write", 503)
    events(
        "已停写、移除闹钟与 Cron",
        reason="隔离演练手动暂停，模拟后台离线",
        cron=[],
        alarm=held["alarm"],
        write_probe=503,
        heartbeat=held["heartbeat"],
    )
    start = stamp(held["now"])
    while True:
        time.sleep(30)
        paused = call("facts")
        elapsed = (stamp(paused["now"]) - start).total_seconds()
        assert paused["maintenance"] and paused["alarm"] is None and paused["heartbeat"] == held["heartbeat"]
        assert normal_tables(paused) == normal_tables(held) and paused["gaps"] == held["gaps"]
        events("停写状态复读", elapsed=elapsed, unchanged=True)
        if elapsed >= 360:
            break
    record("hold-end", paused)
    assert configured_cron() == []
    call("resume")
    set_cron(["* * * * *"])
    resumed = pending_heartbeat(held["heartbeat"])
    record("resumed", resumed)
    prev, end = stamp(held["heartbeat"]), stamp(resumed["heartbeat"])
    elapsed = (end - prev).total_seconds()
    markets = gap_markets(prev, end)
    assert end - prev > GAP_THRESHOLD and len(resumed["tables"]) == 12
    assert normal_tables(resumed) == normal_tables(held) and fingerprint(resumed) == fingerprint(held)
    if case == "closed":
        assert not markets and not resumed["gaps"] and not resumed["view_count"]
    else:
        assert markets == ["CN", "HK"] and resumed["view_count"] == 1 and len(resumed["gaps"]) == 1, (
            markets,
            resumed["gaps"],
        )
        a, b, raw, cause = resumed["gaps"][0]
        assert (
            stamp(a) == prev and stamp(b) == end and json.loads(raw) == markets and cause == "paused_or_down"
        )
    events("平台原生闹钟恢复", gap_seconds=elapsed, markets=markets, record_count=resumed["view_count"])
    replay = call("wake")
    assert replay["first_alarm"] and replay["first_alarm"] == replay["second_alarm"]
    final = call("facts")
    record("after-repeat", final)
    assert stamp(final["heartbeat"]) >= end and normal_tables(final) == normal_tables(resumed)
    assert (
        fingerprint(final) == fingerprint(resumed)
        and final["gaps"] == resumed["gaps"]
        and final["view_count"] == resumed["view_count"]
    )
    assert configured_cron() == ["* * * * *"]
    events(
        "恢复后重复唤醒对账",
        alarm_idempotent=True,
        business_tables_equal=len(normal_tables(final)),
        securities=final["lots"],
        orders=final["orders"],
        ledger=final["ledger"],
        no_duplicate_gaps=True,
    )
    record(
        "result",
        dict(
            case=case,
            real_hold_seconds=(stamp(paused["now"]) - start).total_seconds(),
            heartbeat_gap_seconds=elapsed,
            markets=markets,
            records=final["gaps"],
            view_count=final["view_count"],
            replayed_alarms=2,
            ensure_calls=2,
            business_tables_equal=10,
            settled_cash=fingerprint(final)["cash"],
            before=baseline["now"],
            after=final["now"],
        ),
    )
    extra(root, lambda: call("facts"))


run()
