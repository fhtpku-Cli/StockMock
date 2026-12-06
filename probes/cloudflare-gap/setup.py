from pathlib import Path
import sys
import os
import json
import hashlib
import secrets

repo = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repo / "scripts"))
from cloud_validation_account import Account

root = Path(os.environ["STOCKMOCK_GAP_RUN"]).resolve()
os.umask(0o077)


def inventory(get):
    return {
        "workers": sorted(w["id"] for w in get("/workers/scripts")),
        "spaces": sorted(s["id"] for s in get("/workers/durable_objects/namespaces")),
    }


def save(file, data):
    (root / file).write_text(json.dumps(data))


if __name__ == "__main__":
    account = Account()
    before = inventory(account.api)
    prefix = "stockmock-tsgap-" + secrets.token_hex(5)
    assert not any(n.startswith(prefix) for n in before["workers"])
    save("before.json", before)
    key = secrets.token_urlsafe(36)
    (root / ".key").write_text(key)
    secret = secrets.token_urlsafe(36)
    cfg = json.loads((repo / "cloudflare/ledger-ts/wrangler.jsonc").read_text())
    del cfg["services"], cfg["r2_buckets"]
    cfg.update(account_id=account.id, main="index.mjs", name=prefix + "-ledger", vars={"DAILY_BACKUP": "off"})
    save("ledger/wrangler.jsonc", cfg)
    save(
        "ledger-secret.json", dict(PAPER_PASSWORD=secrets.token_urlsafe(36), STOCKMOCK_MAINTENANCE_KEY=secret)
    )
    cfg = dict(
        account_id=account.id,
        name=prefix + "-entry",
        main="index.mjs",
        compatibility_date="2026-11-01",
        workers_dev=True,
        preview_urls=False,
        observability={"enabled": False},
        vars={"PROBE_DIGEST": hashlib.sha256(("Bearer " + key).encode()).hexdigest()},
        durable_objects={
            "bindings": [{"name": "LEDGER", "class_name": "Ledger", "script_name": prefix + "-ledger"}]
        },
        triggers={"crons": ["* * * * *"]},
    )
    save("gateway/wrangler.jsonc", cfg)
    save("gateway-secret.json", dict(PROBE_MGMT=secret))
