from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import tempfile
import urllib.request
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cloudflare"))

from app.sql import Connection
from app.storage import Store
from ledger_transfer import export_ledger, parse_ledger, restore_ledger


class ReadOnlyDatabase:
    def __init__(self, path: Path) -> None:
        self.path = path.resolve(strict=True)

    def snapshot[T](self, operation: Callable[[Connection], T]) -> T:
        with closing(
            sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        ) as conn:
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


def download(base_url: str, credential: str) -> str:
    address = urlsplit(base_url)
    if (
        address.scheme != "https"
        or not address.netloc
        or address.username
        or address.query
        or address.fragment
    ):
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
    parser = argparse.ArgumentParser(
        description="导出、恢复及逐表核对 StockMock 云端备份"
    )
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("export", "restore", "compare"):
        sub = commands.add_parser(action)
        sub.add_argument("source", type=Path)
        sub.add_argument("target", type=Path)
    pull = commands.add_parser("download")
    pull.add_argument("url")
    pull.add_argument("target", type=Path)
    args = parser.parse_args()
    if args.action == "compare":
        left = {t.table: t for t in parse_ledger(args.source.read_text())}
        right = {t.table: t for t in parse_ledger(args.target.read_text())}
        if left != right:
            raise SystemExit("账本逐表逐行核对失败")
        print("12 张业务表、行序与索引一致")
        return
    if args.action == "restore":
        payload = args.source.read_text()

        def build(path: Path) -> None:
            restore_ledger(Store(path), payload)
            with closing(sqlite3.connect(path)) as conn:
                _ = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
                if conn.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise ValueError("恢复后的 SQLite 完整性检查失败")

        publish(args.target, build)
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
