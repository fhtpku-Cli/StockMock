"""用合成回执核对每批的行序、旧格式兼容和尾表损坏时的整笔回滚。"""

import json

import pytest
from app.storage import Store

from cloudflare.ledger_transfer import TABLES, export_ledger, restore_ledger


def body(store):
    return export_ledger(store).splitlines()[1:]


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
