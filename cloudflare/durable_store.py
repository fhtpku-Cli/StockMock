"""在 Durable Object 的同步回调中执行账本读写，保留 SQLite 的列序和错误类型。"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterator

from pyodide.ffi import JsException, JsProxy, jsnull, to_js

from app.marketdata_cloud import ledger_callback
from app.sql import Connection, IntegrityError, OperationalError, SqlValue


class Rows:
    def __init__(self, rows: Iterator[tuple[SqlValue, ...]]) -> None:
        self._rows = rows

    def fetchone(self) -> tuple[SqlValue, ...] | None:
        return next(self._rows, None)

    def fetchall(self) -> list[tuple[SqlValue, ...]]:
        return list(self._rows)

    def __iter__(self) -> Iterator[tuple[SqlValue, ...]]:
        return self._rows


def _cell(value):
    if value is jsnull or value is None:
        return None
    if isinstance(value, JsProxy):
        return bytes(value.to_py())
    return value


class DurableConnection:
    def __init__(self, sql: JsProxy, *, readonly: bool) -> None:
        self._sql = sql
        self._readonly = readonly

    def execute(self, sql: str, parameters: tuple[SqlValue, ...] = (), /) -> Rows:
        statement = sql.strip().removesuffix(";").strip()
        if ";" in statement:
            raise OperationalError("每次只能执行一条账本语句")
        if self._readonly and not (
            re.match(r"SELECT\s", statement, re.IGNORECASE)
            or re.fullmatch(r'PRAGMA table_info\("[a-z_]+"\)', statement, re.IGNORECASE)
        ):
            raise OperationalError("只读快照禁止修改数据库")
        bindings = [
            jsnull if x is None else to_js(x) if isinstance(x, bytes) else x
            for x in parameters
        ]
        try:
            cursor = self._sql.exec(statement, *bindings)
            return Rows(
                iter([tuple(_cell(cell) for cell in row) for row in cursor.raw()])
            )
        except JsException as error:
            if "constraint failed" in str(error).lower() or "SQLITE_CONSTRAINT" in str(
                error
            ):
                raise IntegrityError("账本约束冲突") from error
            raise OperationalError("云端 SQLite 执行失败") from error


class DurableStore:
    def __init__(self, storage: JsProxy) -> None:
        self.storage = storage

    def atomic[T](self, operation: Callable[[Connection], T]) -> T:
        results: list[T] = []
        errors: list[Exception] = []

        def run() -> None:
            try:
                with ledger_callback():
                    results.append(
                        operation(DurableConnection(self.storage.sql, readonly=False))
                    )
            except Exception as error:
                errors.append(error)
                raise

        try:
            self.storage.transactionSync(run)
        except Exception:
            if errors:
                raise errors[0]
            raise
        return results[0]

    def snapshot[T](self, operation: Callable[[Connection], T]) -> T:
        # 此回调全程同步，直至返回前其他请求无法改动这个 DO 的账本。
        with ledger_callback():
            return operation(DurableConnection(self.storage.sql, readonly=True))
