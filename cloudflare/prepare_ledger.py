from __future__ import annotations

import argparse
import json
import secrets
import shutil
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(
        description="组装云端账本，只纳入应用代码和指定依赖"
    )
    parser.add_argument("target", type=Path)
    parser.add_argument("--site", choices=("staging", "rehearsal", "production"), default="staging")
    args = parser.parse_args()
    source = Path(__file__).resolve().parent
    target = args.target.resolve()
    target.mkdir(mode=0o700, exist_ok=False, parents=True)
    app = target / "src" / "app"
    app.mkdir(parents=True)
    for path in (source.parent / "backend" / "app").glob("*.py"):
        shutil.copyfile(path, app / path.name)
    for name in ("durable_store.py", "ledger_transfer.py", "ledger_worker.py"):
        shutil.copyfile(source / name, target / "src" / name)
    shutil.copyfile(source / "marketdata" / "bridge.py", target / "src" / "bridge.py")
    http = target / "src" / "cloudflare" / "http"
    http.mkdir(parents=True)
    for name in ("router.py", "parameters.py"):
        shutil.copyfile(source / "http" / name, http / name)
    shutil.copyfile(source / "pyproject.toml", target / "pyproject.toml")
    config = {
        "name": f"stockmock-ledger-{args.site}",
        "main": "src/ledger_worker.py",
        "compatibility_date": "2026-11-01",
        "compatibility_flags": ["python_workers"],
        "workers_dev": False,
        "preview_urls": False,
        "durable_objects": {"bindings": [{"name": "LEDGER", "class_name": "Ledger"}]},
        "migrations": [{"tag": "v1", "new_sqlite_classes": ["Ledger"]}],
        "services": [
            {
                "binding": "MARKETDATA",
                "service": "stockmock-marketdata-test"
                if args.site != "production"
                else "stockmock-marketdata",
            }
        ],
        "r2_buckets": [
            {"binding": "BACKUPS", "bucket_name": f"stockmock-backups-{args.site}"}
        ],
        "observability": {"enabled": False},
    }
    if args.site == "rehearsal":
        config["name"] = "stockmock-ledger-rehearsal-" + secrets.token_hex(5)
        config["vars"] = {"DAILY_BACKUP": "off"}
        del config["r2_buckets"]
    (target / "wrangler.jsonc").write_text(json.dumps(config, indent=2) + "\n")


if __name__ == "__main__":
    main()
