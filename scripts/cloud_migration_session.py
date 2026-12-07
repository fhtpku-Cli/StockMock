import argparse
from contextlib import closing
from datetime import date, datetime
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from zoneinfo import ZoneInfo

from cloud_rehearsal_ts import ROOT, export_ledger


class ReadOnlyLedger:
    def __init__(self, path):
        self.path = path.resolve(strict=True)

    def snapshot(self, operation):
        with closing(sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)) as connection:
            connection.execute("BEGIN")
            return operation(connection)


def rehearse_copy(directory, database):
    def command(label, script, *arguments):
        with (directory / (label + ".log")).open("ab") as log:
            subprocess.run(
                [sys.executable, "-u", script, *arguments],
                cwd=ROOT,
                stdout=log,
                stderr=subprocess.STDOUT,
                check=True,
            )

    site = directory / "site"
    admin = ROOT / "scripts/cloud_rehearsal_site.py"
    replay = ROOT / "scripts/cloud_rehearsal_remote.py"
    try:
        command("create", admin, "create", site)
        owned = json.loads((site / "owned.json").read_text())
        target = ["--origin", owned["origin"], "--secret-file", site / "secret.json"]
        command("synthetic", replay, "synthetic", *target, "--output", directory / "synthetic")
        command("verify", admin, "verify", site)
        backend = database.resolve(strict=True).parents[1]
        runtime = json.loads((backend / ".runtime.json").read_text())
        for key in ("PAPER_PAUSED_SYMBOLS", "STOCKMOCK_INSTRUMENTS_FILE"):
            os.environ.pop(key, None)
            if key in runtime:
                os.environ[key] = runtime[key]
        with TemporaryDirectory(dir=directory, prefix="private-") as temporary:
            initial = Path(temporary) / "initial.ndjson"
            initial.write_text(export_ledger(ReadOnlyLedger(database)))
            command(
                "replay",
                replay,
                "record",
                *target,
                "--initial",
                initial,
                "--count",
                "2",
                "--interval",
                "60",
                "--output",
                directory / "replay",
            )
    finally:
        if (site / "owned.json").is_file():
            for attempt in range(6):
                try:
                    if not (site / "verified-settings.json").exists():
                        command("verify", admin, "verify", site)
                    command("remove", admin, "remove", site)
                    break
                except subprocess.CalledProcessError:
                    if attempt == 5:
                        raise
                    time.sleep(15)
    print("正式副本核账、两轮回放与云端资源清理通过", flush=True)


def run(args):
    directory = args.directory.resolve()
    if datetime.now(ZoneInfo("Asia/Shanghai")).date() != args.day:
        raise ValueError("当前日期与安排的交易窗口不符")
    if not directory.is_relative_to(ROOT / ".omo"):
        raise ValueError("演练输出限本工作区的 .omo 子目录")
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    options = ["--borrow-staging-cron"] if args.borrow_staging_cron else []
    with (directory / "gap.log").open("ab") as log:
        subprocess.run(
            [sys.executable, ROOT / "probes/cloudflare-gap/run.py", "session", directory / "gap", *options],
            cwd=ROOT,
            stdout=log,
            stderr=subprocess.STDOUT,
            check=True,
        )
    rehearse_copy(directory, args.database)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--day", required=True, type=date.fromisoformat)
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("--borrow-staging-cron", action="store_true")
    os.umask(0o077)
    run(parser.parse_args())
