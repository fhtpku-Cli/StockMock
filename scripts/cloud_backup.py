from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
import tempfile
import urllib.request
from collections.abc import Callable
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cloudflare"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.sql import Connection
from app.storage import Store
from ledger_transfer import export_ledger, parse_ledger, restore_ledger
from scripts.backup_runtime import database


class ReadOnlyDatabase:
    def __init__(self, path: Path) -> None:
        self.path = path.resolve(strict=True)

    def snapshot[T](self, operation: Callable[[Connection], T]) -> T:
        with closing(sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)) as conn:
            _ = conn.execute("BEGIN")
            return operation(conn)

    def atomic[T](self, operation: Callable[[Connection], T]) -> T:
        raise ValueError("源账本仅供读取")


def publish(output: Path, build: Callable[[Path], None]) -> None:
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        scratch = Path(temp) / "copy"
        build(scratch)
        scratch.chmod(0o600)
        os.link(scratch, output)


def recover(payload: str, target: Path) -> None:
    counts = {table.table: table.count for table in parse_ledger(payload)}

    def build(path: Path) -> None:
        restore_ledger(Store(path), payload)
        with closing(sqlite3.connect(path)) as conn:
            if conn.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                raise ValueError("恢复副本未完成 SQLite 合并")
        path.chmod(0o600)
        if database(path.resolve()) != counts:
            raise ValueError("恢复副本业务表行数不符")

    publish(target, build)


def collect(url: str, directory: Path) -> None:
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_mode & 0o077:
        raise ValueError("请指定仅本人可访问的备份目录")
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    recover(download(url, os.environ["STOCKMOCK_BACKUP_KEY"]), directory / f"stockmock-cloud-{stamp}.sqlite3")
    copies = sorted(
        path
        for path in directory.iterdir()
        if re.fullmatch(r"stockmock-cloud-\d{8}T\d{12}Z\.sqlite3", path.name)
        and path.is_file()
        and not path.is_symlink()
    )
    for old in copies[:-10]:
        old.unlink(missing_ok=True)


def download(base_url: str, credential: str) -> str:
    address = urlsplit(base_url)
    if address.scheme != "https" or not address.netloc or address.username or address.query or address.fragment:
        raise ValueError("导出地址必须是 HTTPS 站点")
    request = urllib.request.Request(
        base_url.rstrip("/") + "/_maintenance/export",
        headers={
            "Authorization": f"Bearer {credential}",
            "User-Agent": "StockMock-Backup",
        },
    )

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args: object, **kwargs: object) -> None:
            return None

    with urllib.request.build_opener(NoRedirect).open(request, timeout=60) as response:
        return response.read().decode()


def main() -> None:
    parser = argparse.ArgumentParser(description="导出、恢复及逐表核对 StockMock 云端备份")
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("export", "restore", "compare"):
        sub = commands.add_parser(action)
        sub.add_argument("source", type=Path)
        sub.add_argument("target", type=Path)
    pull = commands.add_parser("download")
    pull.add_argument("url")
    pull.add_argument("target", type=Path)
    archive = commands.add_parser("collect", help="下载并核对 SQLite 副本，专用目录保留最近十份")
    archive.add_argument("url")
    archive.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.action == "compare":
        left = {t.table: t for t in parse_ledger(args.source.read_text())}
        right = {t.table: t for t in parse_ledger(args.target.read_text())}
        if left != right:
            raise SystemExit("账本逐表逐行核对失败")
        print("12 张业务表、行序与索引一致")
        return
    if args.action == "restore":
        recover(args.source.read_text(), args.target)
        return
    if args.action == "collect":
        collect(args.url, args.directory)
        return
    payload = (
        export_ledger(ReadOnlyDatabase(args.source))
        if args.action == "export"
        else download(args.url, os.environ["STOCKMOCK_BACKUP_KEY"])
    )
    tables = parse_ledger(payload)
    publish(args.target, lambda p: p.write_text(payload))
    print(json.dumps({"tables": len(tables), "rows": sum(t.count for t in tables)}))


if __name__ == "__main__":
    main()
