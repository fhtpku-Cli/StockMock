from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from io import BytesIO
from itertools import batched
from typing import TYPE_CHECKING, ClassVar, Final, cast

from pydantic import BaseModel, ConfigDict, TypeAdapter

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from app.sql import Connection, SqlValue, Transactions

TABLES: Final = (
    "rounds",
    "requests",
    "snapshots",
    "adjustments",
    "observations",
    "activated_instruments",
    "worker_heartbeat",
    "worker_gaps",
    "review_conclusions",
    "plans",
    "plan_alerts",
    "plan_monitoring",
)
INDEXES: Final = {
    "one_active",
    "one_active_plan",
    "plans_round",
    "plan_alerts_round",
    "conclusions_subject",
}
type Cell = str | int | None


class TableCopy(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(strict=True, extra="forbid")
    table: str
    definition: str
    columns: list[str]
    indexes: dict[str, str]
    rows: list[list[Cell]]
    count: int


def canonical_definition(table: str, sql: str) -> str:
    if table == "requests" and sql.startswith("CREATE TABLE requests(id "):
        return sql.replace("requests(id ", "requests( id ", 1)
    return sql


def read_table(conn: Connection, table: str, *, data: bool) -> TableCopy:
    if table not in TABLES:
        raise ValueError("未知业务表")
    definition = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    if definition is None or not isinstance(definition[0], str):
        raise ValueError(f"缺少业务表 {table}")
    columns = [str(x[1]) for x in conn.execute(f'PRAGMA table_info("{table}")')]
    indexes = {
        str(row[0]): " ".join(str(row[1]).split())
        for row in conn.execute(
            "SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL",
            (table,),
        )
    }
    records = conn.execute(f'SELECT rowid,* FROM "{table}" ORDER BY rowid') if data else ()
    # 严格的 TableCopy 构造器一次验证所有单元格，同时固定导出的列序。
    rows = [list(row) for row in records]
    return TableCopy.model_validate(
        {
            "table": table,
            "definition": canonical_definition(table, " ".join(definition[0].split())),
            "columns": columns,
            "indexes": indexes,
            "rows": rows,
            "count": len(rows),
        }
    )


def export_ledger(store: Transactions) -> str:
    """在同一个只读快照中按 rowid 取数，保持版本一的表、行和字段顺序。"""

    def export(conn: Connection) -> str:
        buffer = BytesIO()
        header = json.dumps({"version": 1, "exported_at": datetime.now(UTC).isoformat()})
        _ = buffer.write(header.encode() + b"\n")
        for name in TABLES:
            table = read_table(conn, name, data=False)
            metadata = table.model_dump_json(exclude={"rows", "count"})
            _ = buffer.write(metadata[:-1].encode() + b',"rows":[')
            count = 0
            last: SqlValue = None
            while True:
                if last is None:
                    page = conn.execute(
                        f'SELECT rowid,* FROM "{name}" ORDER BY rowid LIMIT 32'
                    ).fetchall()
                else:
                    page = conn.execute(
                        f'SELECT rowid,* FROM "{name}" WHERE rowid>? ORDER BY rowid LIMIT 32',
                        (last,),
                    ).fetchall()
                if not page:
                    break
                for row in page:
                    checked = _ROW_VALUES.validate_python(list(row), strict=True)
                    if count:
                        _ = buffer.write(b",")
                    _ = buffer.write(_ROW_VALUES.dump_json(checked))
                    count += 1
                last = page[-1][0]
            _ = buffer.write(f'],"count":{count}}}\n'.encode())
        return buffer.getvalue().decode("utf-8")

    return store.snapshot(export)


# 标准导出的行只含字符串、整数和 null。匹配器识别转义字符串和行边界，
# 单元格的 JSON 语法及类型仍交由严格的 Pydantic 验证器。
_ROW = re.compile(rb'\[(?:[^\[\]"]++|"(?:[^"\\]++|\\[\s\S])*+")*+\]')
_COUNT = re.compile(rb'\],"count":[0-9]++\}\Z')
_ROW_VALUES: Final = TypeAdapter(list[Cell])
_ROW_MARKER = b',"rows":['


def _row_spans(payload: bytes, start: int, end: int) -> Iterator[tuple[int, int]]:
    while start < end:
        match = _ROW.match(payload, start, end)
        if match is None:
            raise ValueError("账本行格式不符")
        stop = match.end()
        yield start, stop
        if stop == end:
            return
        if payload[stop] != ord(",") or stop + 1 == end:
            raise ValueError("账本行分隔符不符")
        start = stop + 1


def _table_input(
    payload: bytes, start: int, end: int
) -> tuple[TableCopy, Callable[[], Iterator[list[Cell]]]]:
    marker = payload.find(_ROW_MARKER, start, end)
    footer = _COUNT.search(payload, start, end)
    if marker >= 0 and footer is not None and marker < footer.start():
        first = marker + len(_ROW_MARKER)
        last = footer.start()
        try:
            # 非规范布局仍由完整版本 1 解析器处理；推迟写事务内的表替换直到识别完边界。
            count = sum(1 for _ in _row_spans(payload, first, last))
        except ValueError:
            pass
        else:
            meta = TableCopy.model_validate_json(payload[start:first] + payload[last:end])
            if meta.count != count:
                raise ValueError(f"{meta.table} 行数不符")

            def rows() -> Iterator[list[Cell]]:
                for left, right in _row_spans(payload, first, last):
                    yield _ROW_VALUES.validate_json(payload[left:right], strict=True)

            return meta, rows
    table = TableCopy.model_validate_json(payload[start:end])
    if table.count != len(table.rows):
        raise ValueError(f"{table.table} 行数不符")
    return table, lambda: iter(table.rows)


def _restore_table(
    conn: Connection, source: TableCopy, rows: Callable[[], Iterator[list[Cell]]]
) -> None:
    schema = read_table(conn, source.table, data=False)
    if (canonical_definition(source.table, source.definition), source.columns, source.indexes) != (
        schema.definition,
        schema.columns,
        schema.indexes,
    ):
        raise ValueError(f"{source.table} 与目标表结构不符")
    _ = conn.execute(f'DELETE FROM "{schema.table}"')
    fields = ",".join(["rowid", *(f'"{col}"' for col in schema.columns)])
    width = len(schema.columns) + 1
    marks = "(" + ",".join("?" for _ in range(width)) + ")"
    # SQLite DO 单个查询最多 100 个绑定变量。
    per_batch = max(1, 100 // width)
    for batch in batched(rows(), per_batch):
        if any(len(row) != width for row in batch):
            raise ValueError(f"{schema.table} 列数不符")
        _ = conn.execute(
            f'INSERT INTO "{schema.table}" ({fields}) VALUES ' + ",".join([marks] * len(batch)),
            tuple(value for row in batch for value in row),
        )

    if conn.execute(f'SELECT count(*) FROM "{schema.table}"').fetchone() != (source.count,):
        raise ValueError(f"{schema.table} 恢复后行数不符")
    previous: Cell = None
    for batch in batched(rows(), per_batch):
        if previous is None:
            actual = conn.execute(
                f'SELECT rowid,* FROM "{schema.table}" ORDER BY rowid LIMIT ?', (len(batch),)
            )
        else:
            actual = conn.execute(
                f'SELECT rowid,* FROM "{schema.table}" WHERE rowid>? ORDER BY rowid LIMIT ?',
                (previous, len(batch)),
            )
        for row, expected in zip(actual, batch, strict=True):
            if any(
                type(value) is not type(wanted) or value != wanted
                for value, wanted in zip(row, expected, strict=True)
            ):
                raise ValueError(f"{schema.table} 恢复后逐行核对失败")
        previous = batch[-1][0]


def _tables(payload: str | bytes) -> Iterator[tuple[TableCopy, Callable[[], Iterator[list[Cell]]]]]:
    data = payload.encode() if isinstance(payload, str) else payload
    header_end = data.find(b"\n")
    if header_end < 0:
        raise ValueError("导出版本或业务表数量不符")
    header = cast("object", json.loads(data[:header_end].decode("utf-8")))
    if not isinstance(header, dict) or cast("dict[str, object]", header).get("version") != 1:
        raise ValueError("导出版本或业务表数量不符")
    seen: set[str] = set()
    indexes: set[str] = set()
    start = header_end + 1
    while start < len(data):
        end = data.find(b"\n", start)
        if end < 0:
            end = len(data)
        source, rows = _table_input(data, start, end)
        if source.table in seen:
            raise ValueError("业务表重复")
        seen.add(source.table)
        indexes.update(source.indexes)
        yield source, rows
        start = end + 1
    if seen != set(TABLES) or indexes != INDEXES:
        raise ValueError("业务表或索引不全")


def parse_ledger(payload: str | bytes) -> list[TableCopy]:
    """为离线比较和统计工具保留整份账本的接口。"""
    tables: list[TableCopy] = []
    for source, rows in _tables(payload):
        cells = list(rows())
        if any(len(row) != len(source.columns) + 1 for row in cells):
            raise ValueError(f"{source.table} 列数不符")
        tables.append(source.model_copy(update={"rows": cells}))
    return tables


def restore_payload(conn: Connection, payload: str | bytes) -> None:
    """在调用者的同一事务内解析并核对各表；任意一行错误均回滚全部写入。"""
    for source, rows in _tables(payload):
        _restore_table(conn, source, rows)
    _check_active(conn)


def restore_tables(conn: Connection, tables: list[TableCopy]) -> None:
    for table in tables:
        _restore_table(conn, table, lambda table=table: iter(table.rows))
    _check_active(conn)


def _check_active(conn: Connection) -> None:
    if conn.execute("SELECT COUNT(*) FROM rounds WHERE active=1").fetchone() != (1,):
        raise ValueError("必须有且仅有一个活动轮次")


def restore_ledger(store: Transactions, payload: str | bytes) -> None:
    store.atomic(lambda conn: restore_payload(conn, payload))
