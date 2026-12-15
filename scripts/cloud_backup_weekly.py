"""每周把云端正式账本另存一份到本机（账号外备份）。

`run` 读取本机私有密钥文件中的导出密钥，调用 `cloud_backup.collect` 下载、重建并核对 SQLite 副本，
专用目录保留最近 10 份，并在同目录 `weekly.log` 追加一行结果（只记时间、结果和错误类型）。
`install` 生成并加载每周日 10:17 运行的 launchd 任务；Mac 当时休眠则在唤醒后补跑。
"""

from __future__ import annotations

import argparse
import json
import os
import plistlib
import subprocess
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

SITE = "https://stockmock.personal-knowledge.workers.dev"
KEYS = Path.home() / ".config/stockmock/cloud-production.json"
DIRECTORY = Path.home() / "Library/Application Support/StockMock/cloud-weekly"
LABEL = "local.stockmock.cloud-weekly-backup"
PLIST = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"


def log(directory: Path, result: str) -> None:
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "weekly.log").open("a") as out:
        out.write(f"{datetime.now().astimezone().isoformat(timespec='seconds')} {result}\n")
    (directory / "weekly.log").chmod(0o600)


def run(keys: Path = KEYS, directory: Path = DIRECTORY, site: str = SITE) -> None:
    from scripts.cloud_backup import collect

    try:
        if keys.stat().st_mode & 0o077:
            raise PermissionError("密钥文件权限过宽")
        os.environ["STOCKMOCK_BACKUP_KEY"] = json.loads(keys.read_text())["STOCKMOCK_BACKUP_KEY"]
        collect(site, directory)
    except Exception as error:
        log(directory, f"failed {type(error).__name__}")
        raise SystemExit(1) from None
    log(directory, "ok")


def install() -> None:
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    plist = {
        "Label": LABEL,
        "ProgramArguments": [str(ROOT / "backend/.venv/bin/python"), str(Path(__file__).resolve()), "run"],
        "WorkingDirectory": str(ROOT),
        "StartCalendarInterval": {"Weekday": 0, "Hour": 10, "Minute": 17},
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": "/dev/null",
    }
    PLIST.write_bytes(plistlib.dumps(plist))
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], capture_output=True)
    subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(PLIST)], check=True)
    print("已安装每周日 10:17 的云端备份任务", PLIST)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="每周保存一份 StockMock 云端账本到本机")
    parser.add_argument("action", choices=["run", "install"])
    if parser.parse_args().action == "run":
        run()
    else:
        install()
