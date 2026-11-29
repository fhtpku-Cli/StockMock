"""通过独立演练入口录制真实行情，用同一输入比较 Cloudflare 和本机 Python。

先用 cloud_rehearsal_site.py create <私有目录> 建站，从 owned.json 取 origin。
record --initial 读取授权副本，repeat --bundle 读取录制的 input.json，synthetic 生成演练账本。
每次指定 --origin、同目录的 --secret-file secret.json 和新的 --output。
默认清理原始录制包、本机账本与差异明细。
需稍后重播时可显式使用 --retain-bundle。结束后用 remove <私有目录> 回收云资源。
"""

import argparse
import base64
import json
import os
import time
from tempfile import TemporaryDirectory
from shutil import copyfile
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from collections import Counter
from urllib.parse import urlsplit

import httpx

from cloud_rehearsal_ts import ROOT, MarketDataClient, MarketDataError, run_replay


class CloudRecorder(MarketDataClient):
    def __init__(self, invoke):
        super().__init__()
        self.invoke = invoke
        self.records = {}

    def _load(self, url, ttl, *, retrieved_not_before=None):
        point = self.records.get(url)
        if point is None:
            point = self.invoke("/read", {"url": url, "limit": self.response_limit})
            if point.pop("source") != url:
                raise ValueError("录制来源不符")
            self.records[url] = point
        received = datetime.fromisoformat(point["retrieved_at"])
        if received.utcoffset() is None or (retrieved_not_before and received < retrieved_not_before):
            raise ValueError("录制取得时刻不在输入窗口")
        if "error" in point:
            raise MarketDataError(*point["error"])
        return base64.b64decode(point["body"], validate=True), received


def reconcile(initial, exported):
    def unpack(text):
        header, *tables = [json.loads(line) for line in text.rstrip("\n").split("\n")]
        if header["version"] != 1:
            raise ValueError("账本导出版本不符")
        by_name = {table["table"]: table for table in tables}
        if len(tables) != 12 or len(by_name) != 12:
            raise ValueError("账本表数不符")
        return by_name

    expected = unpack(initial)
    actual = unpack(exported)
    different = sum(
        json.dumps(table, ensure_ascii=False, sort_keys=True)
        != json.dumps(actual.get(name), ensure_ascii=False, sort_keys=True)
        for name, table in expected.items()
    )
    indexes = sum(len(table["indexes"]) for table in expected.values())
    if indexes != 5 or different:
        raise ValueError(f"初始账本对账失败，差异表数 {different}，索引数 {indexes}")
    return {
        "tables": len(expected),
        "indexes": indexes,
        "rows": sum(len(t["rows"]) for t in expected.values()),
        "different_tables": different,
    }


def run(args):
    os.umask(0o077)
    origin = urlsplit(args.origin)
    if origin.scheme != "https" or origin.path or origin.username or origin.password or origin.query or origin.fragment:
        raise ValueError("演练站须为独立 HTTPS 源")
    output = args.output.resolve()
    if output.is_relative_to(ROOT) and not output.is_relative_to(ROOT / ".omo"):
        raise ValueError("仓库内私有文件限于 .omo/")
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    with TemporaryDirectory(prefix="private-", dir=output) as directory:
        private = Path(directory)
        try:
            result = run_private(args, private)
        finally:
            for name in ("initial-check.json", "comparison.json", "guards.json", "source-check.json"):
                if (private / name).is_file():
                    copyfile(private / name, output / name)
            if args.retain_bundle and (private / "input.json").is_file():
                copyfile(private / "input.json", output / "input.json")
    if private.exists():
        raise RuntimeError("本轮临时账本文件清理未完成")
    user_input = args.initial or args.bundle
    cleanup = {
        "private_directory_removed": True,
        "bundle_retained": args.retain_bundle,
        "source_retained": user_input.is_file() if user_input else None,
    }
    (output / "local-cleanup.json").write_text(json.dumps(cleanup))
    return result


def run_private(args, output):
    site = args.secret_file.resolve().parent
    ownership = json.loads((site / "owned.json").read_text())
    settings = json.loads((site / "verified-settings.json").read_text())
    if ownership["origin"] != args.origin or set(ownership["scripts"]) != set(settings["scripts"]):
        raise ValueError("演练地址与本次控制面已复核的私有站不符")
    key = json.loads(args.secret_file.read_text())["REPLAY_ADMIN_KEY"]
    client = httpx.Client(base_url=args.origin, timeout=180, follow_redirects=False)
    guards = {"denied": 0, "duplicate_init": 0, "duplicate_frame": 0, "older_frame": 0}

    def request(path, data, *, expected=None, authorized=True):
        headers = {
            "Authorization": "Bearer " + (key if authorized else "invalid"),
            "User-Agent": "StockMock-Rehearsal/1",
        }
        for attempt in range(5):
            try:
                response = client.post(path, json=data, headers=headers)
                break
            except httpx.ConnectError:
                if attempt == 4:
                    raise
                time.sleep(1 + attempt)
        if expected is not None and response.status_code == expected:
            return None
        if expected is not None or response.status_code not in (200, 204):
            raise RuntimeError(f"云演练 {path} HTTP {response.status_code}")
        if path == "/initial-export":
            return response.content.decode("utf-8")
        return response.json() if response.status_code == 200 else None

    @contextmanager
    def transport(_):
        request("/clock", {}, expected=403, authorized=False)
        guards["denied"] += 1
        initialized = False

        def invoke(path, data):
            nonlocal initialized
            response = request(path, data)
            if path == "/init":
                initialized = True
                request("/initial-export", {}, expected=403, authorized=False)
                checked = reconcile(data["initial"], request("/initial-export", {}))
                (output / "initial-check.json").write_text(json.dumps(checked))
                request(path, data, expected=409)
                guards["duplicate_init"] += 1
            if path == "/frame":
                if not guards["duplicate_frame"]:
                    request("/initial-export", {}, expected=409)
                request(path, data, expected=422)
                guards["duplicate_frame"] += 1
                request(path, {**data, "at": "1970-01-01T00:00:00Z"}, expected=422)
                guards["older_frame"] += 1
            return response

        try:
            yield invoke
        finally:
            if initialized:
                request("/stop", {})
        (output / "guards.json").write_text(json.dumps(guards))

    with client:
        result = run_replay(args, output, transport, CloudRecorder, lambda invoke: invoke("/clock", {})["at"])
    origins = Counter()
    successes = 0
    points = 0
    previous = None
    for frame in json.loads((output / "input.json").read_text())["frames"]:
        at = datetime.fromisoformat(frame["at"])
        if at.utcoffset() is None or (previous and previous >= at):
            raise ValueError("交易时钟必须按取得顺序递增")
        previous = at
        for url, point in frame["records"].items():
            received = datetime.fromisoformat(point["retrieved_at"])
            if received.utcoffset() is None or received > at:
                raise ValueError("行情时刻晚于消费时钟")
            source = urlsplit(url)
            if source.scheme != "https" and source.scheme != "futu":
                raise ValueError("演练包中的来源协议无效")
            origins[source.hostname if source.scheme == "https" else "futu"] += 1
            points += 1
            if "body" in point and base64.b64decode(point["body"], validate=True):
                successes += 1
    if args.mode == "record" and not successes:
        raise ValueError("全部实际行情下载失败，无法验收录制")
    (output / "source-check.json").write_text(
        json.dumps({"origins": origins, "timestamped": points, "nonempty": successes})
    )
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["synthetic", "record", "repeat"])
    parser.add_argument("--retain-bundle", action="store_true", help="显式保留含私有数据的 input.json 供后续重播")
    parser.add_argument("--origin", required=True)
    parser.add_argument("--secret-file", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--initial", type=Path)
    parser.add_argument("--bundle", type=Path)
    parser.add_argument("--count", type=int, default=1)
    parser.add_argument("--interval", type=float, default=60)
    args = parser.parse_args()
    if (
        args.count < 1
        or args.interval < 0
        or (args.mode == "record" and not args.initial)
        or (args.mode == "repeat" and not args.bundle)
    ):
        parser.error("请提供对应的输入，轮数至少为一且间隔非负")
    raise SystemExit(run(args))
