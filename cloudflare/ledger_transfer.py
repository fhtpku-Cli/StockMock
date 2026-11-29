from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING, ClassVar, Final, cast

from pydantic import BaseModel, ConfigDict

if TYPE_CHECKING:
    from app.sql import Connection, Transactions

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
    records = (
        conn.execute(f'SELECT rowid,* FROM "{table}" ORDER BY rowid')
        if data
        else ()
    )
    # 严格的 TableCopy 构造器一次验证所有单元格，同时固定导出的列序。
    rows = [list(row) for row in records]
    return TableCopy.model_validate(
        {
            "table": table,
            "definition": " ".join(definition[0].split()),
            "columns": columns,
            "indexes": indexes,
            "rows": rows,
            "count": len(rows),
        }
    )


def export_ledger(store: Transactions) -> str:
    def export(conn: Connection) -> str:
        header = json.dumps(
            {"version": 1, "exported_at": datetime.now(UTC).isoformat()}
        )
        return "\n".join(
            [header, *(read_table(conn, t, data=True).model_dump_json() for t in TABLES), ""]
        )

    return store.snapshot(export)


def parse_ledger(payload: str | bytes) -> list[TableCopy]:
    # 每次只保留一行原文，已解析的表对象由同一个恢复事务使用。
    def next_line(start: int) -> int:
        return payload.find(b"\n", start) if isinstance(payload, bytes) else payload.find("\n", start)

    end = next_line(0)
    if end < 0:
        raise ValueError("导出版本或业务表数量不符")
    raw_header = payload[:end]
    header = cast("object", json.loads(raw_header.decode("utf-8") if isinstance(raw_header, bytes) else raw_header))
    if not isinstance(header, dict) or cast("dict[str, object]", header).get("version") != 1:
        raise ValueError("导出版本或业务表数量不符")
    tables: list[TableCopy] = []
    start = end + 1
    while start < len(payload) and len(tables) < len(TABLES):
        end = next_line(start)
        if end < 0:
            end = len(payload)
        tables.append(TableCopy.model_validate_json(payload[start:end]))
        start = end + 1
    if len(tables) != len(TABLES) or start < len(payload):
        raise ValueError("导出版本或业务表数量不符")
    if {t.table for t in tables} != set(TABLES) or {
        i for t in tables for i in t.indexes
    } != INDEXES:
        raise ValueError("业务表或索引不全")
    for table in tables:
        if table.count != len(table.rows) or any(
            len(row) != len(table.columns) + 1 for row in table.rows
        ):
            raise ValueError(f"{table.table} 行数或列数不符")
    return tables


def restore_tables(conn: Connection, tables: list[TableCopy]) -> None:
    for source in tables:
        schema = read_table(conn, source.table, data=False)
        if (source.definition, source.columns, source.indexes) != (
            schema.definition,
            schema.columns,
            schema.indexes,
        ):
            raise ValueError(f"{source.table} 与目标表结构不符")
        _ = conn.execute(f'DELETE FROM "{schema.table}"')
        fields = ",".join(["rowid", *(f'"{col}"' for col in schema.columns)])
        marks = ",".join("?" for _ in range(1 + len(schema.columns)))
        for row in source.rows:
            _ = conn.execute(
                f'INSERT INTO "{schema.table}" ({fields}) VALUES ({marks})',
                tuple(row),
            )
        # 逐行核对避免在目标行之外再构造一份完整的 TableCopy。
        actual = conn.execute(f'SELECT rowid,* FROM "{schema.table}" ORDER BY rowid')
        for row, expected in zip(actual, source.rows, strict=True):
            if len(row) != len(expected) or any(
                type(value) is not type(wanted) or value != wanted
                for value, wanted in zip(row, expected, strict=True)
            ):
                raise ValueError(f"{schema.table} 恢复后逐行核对失败")
    if conn.execute("SELECT COUNT(*) FROM rounds WHERE active=1").fetchone() != (1,):
        raise ValueError("必须有且仅有一个活动轮次")


def restore_ledger(store: Transactions, payload: str) -> None:
    tables = parse_ledger(payload)
    store.atomic(lambda conn: restore_tables(conn, tables))
