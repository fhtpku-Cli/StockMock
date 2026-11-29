"""新建仅用于同输入回放的私有 Workers 工程。"""

import json
import secrets
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def prepare(target):
    if target.is_relative_to(ROOT) and not target.is_relative_to(ROOT / ".omo"):
        raise ValueError("演练构建只允许在仓库外或忽略的 .omo 目录中创建")
    target.mkdir(mode=0o700, parents=True, exist_ok=False)
    src = target / "src"
    (src / "app").mkdir(parents=True)
    for file in (ROOT / "backend/app").glob("*.py"):
        shutil.copyfile(file, src / "app" / file.name)
    for name in ("durable_store.py", "ledger_transfer.py"):
        shutil.copyfile(ROOT / "cloudflare" / name, src / name)
    for name in ("replay_core.py", "replay_worker.py"):
        shutil.copyfile(HERE / name, src / name)
    shutil.copyfile(ROOT / "cloudflare/pyproject.toml", target / "pyproject.toml")
    config = {
        "name": "stockmock-replay-" + secrets.token_hex(5),
        "main": "src/replay_worker.py",
        "compatibility_date": "2026-11-01",
        "compatibility_flags": ["python_workers"],
        "workers_dev": False,
        "preview_urls": False,
        "durable_objects": {
            "bindings": [{"name": "REPLAY", "class_name": "Rehearsal"}]
        },
        "migrations": [{"tag": "v1", "new_sqlite_classes": ["Rehearsal"]}],
        "observability": {"enabled": False},
    }
    (target / "wrangler.jsonc").write_text(json.dumps(config, indent=2))
    with (target / ".dev.vars").open("x") as fh:
        (target / ".dev.vars").chmod(0o600)
        fh.write("REPLAY_ADMIN_KEY=" + secrets.token_urlsafe(40) + "\n")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve())
