import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
BIN = REPO / "cloudflare/ledger-ts/node_modules/.bin"
sys.path.insert(0, str(REPO / "backend"))
sys.path.insert(0, str(REPO / "scripts"))
from cloud_validation_account import Account
from cloud_validation_cron import borrow, restore
from app.market_session import project
from app.worker import gap_markets


def run(directory, case, borrow_staging):
    now = datetime.now(UTC)
    if case == "session":
        for market in ("CN", "HK"):
            period = project(market, now).current_period
            if not period or period.end < now + timedelta(minutes=25):
                raise ValueError("当前不满足中港共同连续交易窗口")
    expected = ["CN", "HK"] if case == "session" else []
    if gap_markets(now, now + timedelta(minutes=20)) != expected:
        raise ValueError("当前时段与请求的市场不符")
    if not directory.is_relative_to(REPO / ".omo"):
        raise ValueError("演练输出限本工作区的 .omo 子目录")
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    os.environ["STOCKMOCK_GAP_RUN"] = str(directory)
    for name in ("gateway", "ledger"):
        (directory / name).mkdir()
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO)
    (directory / "revision").write_bytes(revision)
    shutil.copy(HERE / "entry.mjs", directory / "gateway/index.mjs")
    shutil.copy(REPO / "cloudflare/entry/index.mjs", directory / "gateway/production-entry.mjs")

    def command(label, *args, cwd=directory):
        with (directory / (label + ".log")).open("ab") as log:
            subprocess.run(args, cwd=cwd, stdout=log, stderr=subprocess.STDOUT, check=True)

    command(
        "build",
        BIN / "esbuild",
        HERE / "probe.mjs",
        "--bundle",
        "--format=esm",
        "--target=es2023",
        "--external:cloudflare:workers",
        "--outfile=ledger/index.mjs",
    )
    command("setup", sys.executable, HERE / "setup.py")
    try:
        for name in ("ledger", "gateway"):
            if name == "gateway" and borrow_staging:
                borrow(Account(), directory)
            for attempt in range(3):
                try:
                    command(
                        name + "-deploy",
                        BIN / "wrangler",
                        "deploy",
                        "--secrets-file",
                        directory / (name + "-secret.json"),
                        cwd=directory / name,
                    )
                    break
                except subprocess.CalledProcessError:
                    if attempt == 2:
                        raise
                    time.sleep(3)
        command("drill", sys.executable, "-u", HERE / "drill.py", case)
    finally:
        try:
            for attempt in range(8):
                try:
                    command("cleanup", sys.executable, HERE / "cleanup.py")
                    break
                except subprocess.CalledProcessError:
                    if attempt == 7:
                        raise
                    time.sleep(15)
        finally:
            if (directory / "borrow.json").exists():
                restore(Account(), directory)
        for name in (".key", "gateway-secret.json", "ledger-secret.json"):
            (directory / name).unlink()
    result = json.loads((directory / "result.json").read_text())
    cleanup = json.loads((directory / "cleanup-result.json").read_text())
    if not (
        result["case"] == case
        and result["markets"] == expected
        and result["real_hold_seconds"] >= 360
        and result["view_count"] == int(case == "session")
        and cleanup["own_workers_absent"]
        and cleanup["own_namespaces_absent"]
    ):
        raise ValueError("后台恢复或资源回收未通过")
    print(f"{case} 验收及清理通过", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=("closed", "session"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("--borrow-staging-cron", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    if args.borrow_staging_cron and args.case != "session":
        parser.error("只在实际盘中补测期间借用测试站名额")
    run(args.directory.resolve(), args.case, args.borrow_staging_cron)
