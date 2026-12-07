"""用合成回执核对每批的行序、旧格式兼容和尾表损坏时的整笔回滚。"""

import json

import pytest
from app.storage import Store

from cloudflare.ledger_transfer import TABLES, export_ledger, read_table, restore_ledger


def body(store):
    return export_ledger(store).splitlines()[1:]


def test_export_historical_requests_ddl_and_preserve_constraints(tmp_path):
    source, target = Store(tmp_path / "old"), Store(tmp_path / "new")

    def historical(conn):
        conn.execute("DROP TABLE requests")
        conn.execute("CREATE TABLE requests(id TEXT PRIMARY KEY, payload TEXT NOT NULL, response TEXT NOT NULL)")
        conn.execute("INSERT INTO requests VALUES('old', 'payload', 'response')")

    source.atomic(historical)
    exported = export_ledger(source)
    restore_ledger(target, exported)
    assert body(source) == body(target)
    restore_ledger(source, exported.replace("CREATE TABLE requests( id ", "CREATE TABLE requests(id "))
    assert body(source) == body(target)
    altered = exported.replace("payload TEXT NOT NULL", "payload TEXT")
    with pytest.raises(ValueError, match="requests 与目标表结构不符"):
        restore_ledger(target, altered)
    assert body(source) == body(target)


def test_chunked_restore_preserves_rowids_escaped_cells_and_legacy_layout(tmp_path):
    source = Store(tmp_path / "source")
    target = Store(tmp_path / "target")
    note = r'含行边界 ],[ 和带引号的 "rows":[]，以及反斜线 \ 和 emoji 🗒️'

    def seed(conn):
        for key in range(-20, 114):
            conn.execute(
                "INSERT INTO requests(rowid,id,payload,response) VALUES(?,?,?,?)",
                (key, str(key), note, ""),
            )

    source.atomic(seed)
    canonical = export_ledger(source)
    # 直接比较原整表序列化结果，以覆盖分页跨越和特殊字符串的精确 JSON 表示。
    assert canonical.splitlines()[1:] == source.snapshot(
        lambda conn: [read_table(conn, name, data=True).model_dump_json() for name in TABLES]
    )
    legacy = "\n".join(
        json.dumps(dict(reversed(list(json.loads(line).items()))))
        for line in canonical.splitlines()
    )
    for payload in (canonical.encode(), legacy):
        restore_ledger(target, payload)
        assert body(target) == body(source)


@pytest.mark.parametrize("bad", [True, 1.25, None])
def test_bad_last_table_rolls_back_prior_replacements(tmp_path, bad):
    original = Store(tmp_path / "original")
    replacement = Store(tmp_path / "replacement")
    before = body(original)
    lines = export_ledger(replacement).splitlines()
    last = json.loads(lines[-1])
    assert last["table"] == TABLES[-1]
    # 前面的轮次 ID 不同，最后一表的错误必须撤销它们的替换。
    last.update(rows=[[bad, "example", "value"]], count=1)
    lines[-1] = json.dumps(last, separators=(",", ":"))
    with pytest.raises(ValueError):
        restore_ledger(original, "\n".join(lines).encode())
    assert body(original) == before
