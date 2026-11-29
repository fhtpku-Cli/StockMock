"""用同一行情包和交易时钟，在本机 Python 及独立 workerd SQLite 账本执行交易和计划。"""

import argparse
import json
import logging
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import traceback
from contextlib import contextmanager
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

sys.path.insert(
    0, str(Path(__file__).resolve().parents[1] / "probes/cloudflare-replay")
)
from run import (
    Record,
    Replay,
    catalog_rules,
    export_ledger,
    record_frame,
    restore_ledger,
    synthetic,
    write,
)
from app.activated_registry import RuleProvider
from app.engine import Engine
from app.marketdata import MarketDataClient, MarketDataError
from app.plan_alerts import alerts
from app.plan_models import PlanInput
from app.plan_worker import BATCH_SIZE, PlanWorker
from app.plans import create_plan, round_plans
from app.storage import Store

ROOT = Path(__file__).resolve().parents[1]


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("演练请求禁止重定向")


@contextmanager
def workerd(directory):
    tools = ROOT / "cloudflare/ledger-ts/node_modules/.bin/wrangler"
    if not tools.exists():
        raise RuntimeError("请先在 cloudflare/ledger-ts 执行 npm ci")
    token = secrets.token_urlsafe(36)
    name = "stockmock-offline-replay-" + secrets.token_hex(8)
    config = {
        "name": name,
        "main": str(ROOT / "scripts/cloud_rehearsal_worker.ts"),
        "compatibility_date": "2026-11-01",
        "workers_dev": False,
        "preview_urls": False,
        "observability": {"enabled": False},
        "durable_objects": {
            "bindings": [{"name": "REPLAY", "class_name": "Rehearsal"}]
        },
        "migrations": [{"tag": "v1", "new_sqlite_classes": ["Rehearsal"]}],
    }
    write(directory / "wrangler.json", config)
    key_file = directory / ".dev.vars"
    key_file.write_text("REPLAY_ADMIN_KEY=" + token + "\n")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = "http://127.0.0.1:" + str(port)
    client = build_opener(ProxyHandler({}), LocalOnly())

    def invoke(path, data=None, *, authorized=True):
        content = json.dumps(data, ensure_ascii=False).encode()
        req = Request(
            origin + path,
            data=content,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + (token if authorized else "invalid"),
            },
        )
        try:
            with client.open(req, timeout=120) as resp:
                return json.loads(resp.read()) if resp.status == 200 else None
        except HTTPError as exc:
            raise RuntimeError(f"演练 HTTP {exc.code}") from None

    with (directory / "workerd.log").open("w") as logs:
        process = subprocess.Popen(
            [
                tools,
                "dev",
                "--local",
                "--ip",
                "127.0.0.1",
                "--port",
                str(port),
                "--inspector-port",
                "0",
                "--persist-to",
                str(directory / "state"),
                "--config",
                str(directory / "wrangler.json"),
            ],
            cwd=directory,
            stdout=logs,
            stderr=logs,
            start_new_session=True,
        )
        ready = False
        try:
            for _ in range(120):
                if process.poll() is not None:
                    raise RuntimeError("演练 workerd 启动失败")
                try:
                    invoke("/init", {}, authorized=False)
                except URLError:
                    time.sleep(0.5)
                    continue
                except RuntimeError as exc:
                    if str(exc) != "演练 HTTP 403":
                        raise
                    ready = True
                    break
                raise RuntimeError("演练鉴权未生效")
            if not ready:
                raise TimeoutError("演练 workerd 未就绪")
            yield invoke
        finally:
            try:
                if ready:
                    invoke("/stop")
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait()
                key_file.unlink(missing_ok=True)
                local_state = directory / "state"
                if local_state.is_dir():
                    shutil.rmtree(local_state)


def input_data(args, store):
    if args.mode == "repeat":
        previous = json.loads(args.bundle.read_text())
        restore_ledger(store, previous["initial"])
        return previous["configuration"], previous["initial"], previous["frames"]
    config = {
        "rules": [rule.model_dump(mode="json") for rule in catalog_rules()],
        "paused": sorted(
            filter(None, os.environ.get("PAPER_PAUSED_SYMBOLS", "").split(","))
        ),
    }
    if args.mode == "record":
        initial = args.initial.read_text()
        restore_ledger(store, initial)
        return config, initial, []
    frames = synthetic(store)
    engine = Engine(store, MarketDataClient())
    create_plan(
        engine,
        PlanInput(
            symbol="600519.SS",
            direction="watch",
            status="active",
            target_price=Decimal("12.00"),
            reason="合成回放计划",
            review_date=datetime.fromisoformat(frames[0]["at"]).date(),
        ),
        datetime.fromisoformat(frames[0]["at"]),
    )
    # 第一轮消费时间晚于取得时间，证明成交凭据保留来源原时刻。
    frames[0]["at"] = (
        datetime.fromisoformat(frames[0]["at"]) + timedelta(seconds=2)
    ).isoformat()
    return config, export_ledger(store), frames


def record_all(client, store, provider, cursor, paused):
    frame = record_frame(client, store)
    active = [p for p in round_plans(store, store.read().id) if p.status == "active"]
    start = cursor % len(active) if active else 0
    for p in (active[start:] + active[:start])[:BATCH_SIZE]:
        if p.symbol not in paused:
            try:
                provider.intraday(p.symbol)
            except MarketDataError:
                pass
    frame["at"] = datetime.now().astimezone().isoformat()
    return frame


DECIMALS = {
    "price",
    "fill_price",
    "limit_price",
    "target_price",
    "stop_price",
    "price_bound",
    "reserved_cny",
    "reserved_foreign",
    "cost_basis",
    "realized_pnl",
    "daily_lower",
    "daily_upper",
    "reserved_foreign_cash",
    "fx_rate",
    "fee",
    "amount",
    "unit_cost",
    "cost",
    "cost_cny",
    "cost_per_share",
    "volume",
    "cny_per_unit",
}


def canonical(value, key):
    if isinstance(value, dict):
        child = {"cash": "cash_value", "failed_since": "last_tick"}.get(key)
        return {k: canonical(v, child or k) for k, v in value.items()}
    if isinstance(value, list):
        return [canonical(v, key) for v in value]
    if not isinstance(value, str):
        return value
    if key.endswith(("_at", "_time")) or key in {
        "last_tick",
        "last_run",
        "interval_start",
        "sellable_from",
        "last_checked_end",
        "cancel_cutoff",
        "next_interval_end",
    }:
        try:
            stamp = datetime.fromisoformat(value)
            if stamp.utcoffset() is not None:
                return stamp
        except ValueError:
            pass
    if key in DECIMALS or key == "cash_value":
        return Decimal(value)
    return value


def drop_new_ids(rows, original, previous):
    ids = set()
    for r in rows:
        identity = r["id"]
        if identity in ids:
            raise ValueError("流水或提示 ID 重复")
        ids.add(identity)
        if identity not in original:
            r.pop("id")
    if previous and not previous.issubset(ids):
        raise ValueError("原有或已追加的流水/提示丢失")
    return ids


def compare(args):
    os.umask(0o077)
    output = args.output.resolve()
    if output.is_relative_to(ROOT) and not output.is_relative_to(ROOT / ".omo"):
        raise ValueError("仓库内的私有输出必须置于忽略的 .omo/ 目录")
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    try:
        return run_replay(args, output)
    except Exception:
        # 详细异常可能含证券或账本字段，只写本次新建的 0700 目录。
        with (output / "failure.log").open("x") as private:
            traceback.print_exc(file=private)
        raise


def run_replay(args, output):
    logging.disable(logging.CRITICAL)
    store = Store(output / "python.sqlite3")
    config, initial, frames = input_data(args, store)
    replay = Replay(store, config)
    engine = replay.worker.engine
    engine.plan_provider = engine.provider
    plans = PlanWorker(engine, replay.runtime, clock=replay.clock)
    original_ledger = {e.id for e in store.read().ledger}
    original_alerts = {a.id for a in alerts(store, store.read().id)}
    ts_entries = original_ledger
    py_alerts = original_alerts
    ts_alerts = original_alerts
    history = []
    recorder = Record()
    with workerd(output) as invoke:
        invoke("/init", {"initial": initial, "configuration": config})
        for i in range(args.count if args.mode == "record" else len(frames)):
            if args.mode == "record":
                if i:
                    time.sleep(args.interval)
                frames.append(
                    record_all(
                        recorder,
                        store,
                        RuleProvider(engine.registry, recorder),
                        plans.cursor,
                        engine.paused,
                    )
                )
            frame = frames[i]
            expected = replay.tick(frame)
            plans.tick()
            if replay.tape.missing:
                raise ValueError("计划观察所需行情缺失")
            state = store.read()
            expected.update(
                plans=[p.model_dump(mode="json") for p in round_plans(store, state.id)],
                alerts=[a.model_dump(mode="json") for a in alerts(store, state.id)],
                plan_cursor=plans.cursor,
                plan_status=plans.view.status,
            )
            actual = invoke("/frame", frame)
            ts_entries = drop_new_ids(actual["ledger"], original_ledger, ts_entries)
            py_alerts = drop_new_ids(expected["alerts"], original_alerts, py_alerts)
            ts_alerts = drop_new_ids(actual["alerts"], original_alerts, ts_alerts)
            for snapshot in (expected, actual):
                snapshot["fees"] = [
                    row for row in snapshot["ledger"] if row.get("kind") == "fee"
                ]
            if expected.keys() != actual.keys():
                raise ValueError("回放结果类别不一致")
            checks = {
                k: canonical(v, k) == canonical(actual[k], k)
                for k, v in expected.items()
            }
            if not all(checks.values()):
                write(
                    output / f"difference-{i + 1}.json",
                    {
                        k: {"python": expected[k], "typescript": actual[k]}
                        for k, v in checks.items()
                        if not v
                    },
                )
            history.append(checks)
            if args.mode == "synthetic":
                assert [o.status for o in state.orders] == [
                    "filled",
                    "accepted" if i < 5 else "terminated",
                ]
        if args.mode == "synthetic":
            assert [o.status for o in state.orders] == ["filled", "terminated"]
            record = state.orders[0].fill_observation
            assert record and record.source == "sina-public-5m"
            assert record.retrieved_at < datetime.fromisoformat(frames[0]["at"])
            assert [e.amount for e in state.ledger] == [
                Decimal("-1230.00"),
                Decimal("-0.62"),
            ]
            assert (
                state.cash["CNY"] == Decimal("998769.38")
                and sum(lot.quantity for lot in state.lots) == 100
            )
            assert {a["condition"] for a in expected["alerts"]} == {
                "target",
                "review_due",
            }
    if not history:
        raise ValueError("回放没有任何交易轮次")
    write(
        output / "input.json",
        {"configuration": config, "initial": initial, "frames": frames},
    )
    differences = {k: sum(not r[k] for r in history) for k in history[0]}
    summary = {
        "frames": len(history),
        "differing_frames": differences,
        "match": not any(differences.values()),
    }
    write(output / "comparison.json", summary)
    print(json.dumps(summary, ensure_ascii=False))
    return 0 if summary["match"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog=(
            "示例：synthetic --output .omo/ts-synthetic；"
            "record --initial /私有目录/副本.ndjson --count 2 --output .omo/ts-record；"
            "repeat --bundle .omo/ts-record/input.json --output .omo/ts-repeat。"
            "服务只监听本机回环，输入包及详细差异属于私有文件。"
        ),
    )
    parser.add_argument("mode", choices=["synthetic", "record", "repeat"])
    parser.add_argument("--output", type=Path, required=True, help="新建的私有输出目录")
    parser.add_argument("--initial", type=Path, help="record 所需的获授权 NDJSON 副本")
    parser.add_argument("--bundle", type=Path, help="repeat 所需的私有 input.json")
    parser.add_argument("--count", type=int, default=1)
    parser.add_argument("--interval", type=float, default=60)
    args = parser.parse_args()
    if (
        args.count < 1
        or args.interval < 0
        or (args.mode == "record" and not args.initial)
        or (args.mode == "repeat" and not args.bundle)
    ):
        parser.error("请提供对应的账本或录制包，且轮数为正、间隔非负")
    try:
        result = compare(args)
    except Exception as error:
        print("回放未完成：" + type(error).__name__, file=sys.stderr)
        result = 2
    raise SystemExit(result)
