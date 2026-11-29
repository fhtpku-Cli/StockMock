"""在新私有目录生成或录制行情，以相同账本、时钟和行情对照本机与演练 DO。"""

import argparse
import base64
import json
import logging
import os
import sys
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "cloudflare")]
from ledger_transfer import export_ledger, restore_ledger
from replay_core import Replay

from app.accounting import ACTIVE
from app.activated_registry import RuleProvider
from app.engine import Engine
from app.instrument_registry import catalog_rules
from app.marketdata import MarketDataClient, MarketDataError
from app.models import Order
from app.storage import Store


class Record(MarketDataClient):
    def __init__(self):
        super().__init__()
        self.records = {}

    def _get(self, url):
        if url.startswith("futu:"):
            raise MarketDataError("futu_not_configured", "云端演练无本机 OpenD")
        return super()._get(url)

    def _load(self, url, ttl, *, retrieved_not_before=None):
        try:
            raw, at = super()._load(url, ttl, retrieved_not_before=retrieved_not_before)
        except MarketDataError as exc:
            # _load 保存首次实际下载失败的时刻，后续 TTL 命中沿用该时间。
            at = self._cache[url][1]
            self.records[url] = {
                "error": [exc.code, exc.detail],
                "retrieved_at": at.isoformat(),
            }
            raise
        self.records[url] = encoded(raw, at)
        return raw, at


def encoded(raw, at):
    return {
        "body": base64.b64encode(raw).decode("ascii"),
        "retrieved_at": at.isoformat(),
    }


def write(path, value):
    with path.open("x", encoding="utf-8") as out:
        json.dump(value, out, ensure_ascii=False, separators=(",", ":"))


def synthetic(store):
    start = datetime(2026, 11, 27, 2, tzinfo=UTC)

    def seed(conn):
        state = store.load(conn)
        for sequence, symbol in enumerate(["600519.SS", "000001.SZ"]):
            state.orders.append(
                Order(
                    id=f"synthetic-order-{sequence}",
                    request_id=f"synthetic-request-{sequence}",
                    symbol=symbol,
                    side="buy",
                    order_type="limit",
                    quantity=100,
                    limit_price=Decimal("12.31"),
                    price_bound=Decimal("12.31"),
                    currency="CNY",
                    source="sina-public-5m",
                    reserved_cny=Decimal("1232.00"),
                    created_at=start,
                    active_at=start,
                    expires_at=start + timedelta(minutes=5),
                )
            )
        store.save(conn, state)

    store.atomic(seed)
    frames = []
    for minute in [5, 10, 15, 20, 25, 26, 30]:
        at = start + timedelta(minutes=minute)
        records = {}

        def minute_url(code):
            return (
                "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_data=/CN_MarketDataService.getKLineData"
                f"?symbol={code}&scale=5&ma=no&datalen=240"
            )

        raw = b'var _data=([{"day":"2026-11-27 10:05:00","open":12,"high":13,"low":12,"close":12.30,"volume":1000}]);'
        records[minute_url("sh600519")] = encoded(raw, at)
        records[minute_url("sz000001")] = (
            encoded(raw, at)
            if minute == 30
            else {
                "error": ["network_error", "synthetic_timeout"],
                "retrieved_at": at.isoformat(),
            }
        )
        fields = [""] * 50
        fields[3], fields[4], fields[30] = "12.30", "12.00", "20261127100500"
        records["https://qt.gtimg.cn/q=sh600519"] = encoded(
            ('v_sh600519="' + "~".join(fields) + '";').encode(), at
        )
        frames.append({"at": at.isoformat(), "records": records})
    return frames


def record_frame(client, store):
    provider = RuleProvider(Engine(store, client).registry, client)
    state = store.read()
    active = {o.symbol for o in state.orders if o.status in ACTIVE}
    possible_holdings = {lot.symbol for lot in state.lots} | {
        o.symbol for o in state.orders if o.status in ACTIVE and o.side == "buy"
    }
    client.records = {}

    def collect(operation, *args):
        try:
            operation(*args)
        except MarketDataError:
            pass  # 包含原始字节的解析失败或下载错误都已录入，回放端重新判断。

    for symbol in sorted(active):
        collect(provider.intraday, symbol)
    for symbol in sorted(possible_holdings):
        collect(provider.quote, symbol)
    collect(provider.fx_rates)
    return {"at": datetime.now(UTC).isoformat(), "records": client.records}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def invoke(url, secretfile, bundle):
    parts = urlsplit(url)
    if parts.scheme != "https" and not (
        parts.scheme == "http" and parts.hostname in {"127.0.0.1", "::1", "localhost"}
    ):
        raise ValueError("演练凭据仅经 HTTPS 或本机回环传输")
    key = secretfile.read_text().strip().removeprefix("REPLAY_ADMIN_KEY=")
    req = Request(
        url,
        data=json.dumps(bundle).encode(),
        method="POST",
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    try:
        response = build_opener(NoRedirect()).open(req, timeout=180)
    except HTTPError as exc:
        if exc.code != 409:
            raise RuntimeError(f"演练请求失败 HTTP {exc.code}") from None
        response = exc
    with response:
        return json.load(response)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["synthetic", "record", "repeat"])
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--initial", type=Path, help="个人授权的账本 NDJSON 副本")
    p.add_argument("--bundle", type=Path, help="上次生成的本机私有回放包")
    p.add_argument("--count", type=int, default=1)
    p.add_argument("--interval", type=float, default=60)
    p.add_argument("--url", required=True)
    p.add_argument("--key-file", type=Path, required=True)
    args = p.parse_args()
    if (
        args.count < 1
        or args.interval < 0
        or (args.mode == "record" and not args.initial)
        or (args.mode == "repeat" and not args.bundle)
    ):
        p.error("录制需账本副本，重播需先前输入包，轮数至少为一")
    os.umask(0o077)
    args.output = args.output.resolve()
    if args.output.is_relative_to(ROOT) and not args.output.is_relative_to(
        ROOT / ".omo"
    ):
        p.error("仓库中的私有输出仅可放在忽略的 .omo 目录，也可选仓库外的新私有目录")
    args.output.mkdir(parents=True, exist_ok=False)
    logging.getLogger("app.worker").disabled = True
    logging.getLogger("app.engine").disabled = True
    configuration = {
        "rules": [rule.model_dump(mode="json") for rule in catalog_rules()],
        "paused": sorted(
            filter(None, os.getenv("PAPER_PAUSED_SYMBOLS", "").split(","))
        ),
    }
    store = Store(args.output / "local.sqlite3")
    if args.mode == "repeat":
        previous = json.loads(args.bundle.read_text())
        configuration = previous["configuration"]
        initial = previous["initial"]
        frames = previous["frames"]
        restore_ledger(store, initial)
    elif args.mode == "synthetic":
        frames = synthetic(store)
        initial = export_ledger(store)
    else:
        initial = args.initial.read_text()
        restore_ledger(store, initial)
        frames = []
    replay = Replay(store, configuration)
    expected = []
    if args.mode == "record":
        recorder = Record()
        for idx in range(args.count):
            if idx:
                time.sleep(args.interval)
            frame = record_frame(recorder, store)
            frames.append(frame)
            expected.append(replay.tick(frame))
    else:
        expected = [replay.tick(frame) for frame in frames]
    bundle = {
        "configuration": configuration,
        "initial": initial,
        "frames": frames,
        "expected": expected,
    }
    write(args.output / "input.json", bundle)
    result = invoke(args.url, args.key_file, bundle)
    write(args.output / "comparison.json", result)
    if not result.get("match") or len(result["checks"]) != len(frames):
        raise SystemExit("双端回放有差异，详见私有 comparison.json")
    if args.mode == "synthetic":
        outcomes = [[o["status"] for o in step["orders"]] for step in expected]
        assert outcomes == [["filled", "accepted"]] * 5 + [["filled", "terminated"]] * 2
        assert [e["amount"] for e in expected[-1]["ledger"]] == ["-1230.00", "-0.62"]
        assert expected[-1]["cash"]["CNY"] == "998769.38"
    print(
        json.dumps(
            {"frames": len(frames), "match": True, "fields": list(result["checks"][0])}
        )
    )


if __name__ == "__main__":
    main()
