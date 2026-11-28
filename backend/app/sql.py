"""本机 SQLite 与云端账本共用的同步 SQL 接口。"""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING, Protocol

if sys.platform == "emscripten":
    from app.cloud_sql_errors import DatabaseError, IntegrityError, OperationalError
else:
    from sqlite3 import Error as DatabaseError
    from sqlite3 import IntegrityError, OperationalError

__all__ = ["Connection", "Cursor", "DatabaseError", "IntegrityError", "OperationalError", "SqlValue", "Transactions"]


if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

type SqlValue = str | bytes | int | float | None


class Cursor(Protocol):
    """按列的位置读取结果，所有读取方式共享当前位置。"""

    def fetchone(self) -> tuple[SqlValue, ...] | None:
        """取出下一行，结果耗尽时返回空值。"""
        ...

    def fetchall(self) -> list[tuple[SqlValue, ...]]:
        """取出所有剩余行。"""
        ...

    def __iter__(self) -> Iterator[tuple[SqlValue, ...]]:
        """从当前位置开始迭代剩余行。"""
        ...


class Connection(Protocol):
    """事务内可使用的单条参数化语句。"""

    def execute(self, sql: str, parameters: tuple[SqlValue, ...] = (), /) -> Cursor:
        """执行一条参数化语句。"""
        ...


class Transactions(Protocol):
    """一次同步回调在同一写事务或一致读快照中执行。"""

    def atomic[T](self, operation: Callable[[Connection], T]) -> T:
        """提交整个回调或在异常时回滚。"""
        ...

    def snapshot[T](self, operation: Callable[[Connection], T]) -> T:
        """在同一只读视图内完成回调。"""
        ...
