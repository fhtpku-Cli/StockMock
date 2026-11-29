"""本机临时路径在测试中只标识同一临时 DO 的原账本。"""

import os
from pathlib import Path
from types import SimpleNamespace

from app.sql import Connection, DatabaseError, IntegrityError, OperationalError
from app.storage import Store
from ledger_transfer import TABLES, read_table

active_ctx = None
active_decoder = None
active_driver = None
active_path = None


def open_test_store(path):
    global active_path
    if not isinstance(path, Path):
        return Store(path)
    if active_path is not None and active_path != path:
        raise RuntimeError("原用例需要多份独立文件库")
    active_path = path
    return Store(active_driver)


sql_errors = SimpleNamespace(
    Connection=Connection, Error=DatabaseError, OperationalError=OperationalError, IntegrityError=IntegrityError
)


def dump_connection(conn):
    return [read_table(conn, name, data=True).model_dump_json() for name in TABLES]


def dump(store):
    return store.snapshot(lambda conn: "\n".join(dump_connection(conn)))


def preserve(_name, _store):
    if os.getenv("STOCKMOCK_EVIDENCE"):
        raise RuntimeError("此用例请求输出本机数据库文件")


def decode_daily(raw, sdk, symbol):
    from bridge import market_source

    return market_source(active_decoder).decode(raw, sdk, symbol)


def retry_in_new_process(*_args):
    raise RuntimeError("子进程重开由 restart_check.py 实际重启本地 workerd 验证")
