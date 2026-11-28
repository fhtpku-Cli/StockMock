"""在独立目录生成一次性探测名称和凭据；账号信息和凭据不进入 Git。"""

import hashlib
import json
import os
import secrets
from pathlib import Path

HERE = Path(__file__).resolve().parent
config = HERE / "wrangler.jsonc"
secret = HERE / ".env.probe-key"
decoder_config = HERE / "decoder/wrangler.local.json"
if any(p.exists() for p in (config, secret, decoder_config)):
    raise SystemExit("目标目录已有本轮配置，请沿用原配置。")
name = "stockmock-p0-" + secrets.token_hex(5)
key = secrets.token_urlsafe(48)
with open(
    secret, "x", opener=lambda path, flags: os.open(path, flags, 0o600)
) as handle:
    handle.write(key)
decoder = name + "-js"
decoder_config.write_text(
    json.dumps(
        {
            "name": decoder,
            "main": "index.mjs",
            "compatibility_date": "2026-11-01",
            "workers_dev": False,
            "preview_urls": False,
        },
        indent=2,
    )
)
config.write_text(
    json.dumps(
        {
            "name": name,
            "main": "src/entry.py",
            "compatibility_date": "2026-11-01",
            "compatibility_flags": ["python_workers"],
            "workers_dev": True,
            "preview_urls": False,
            "vars": {
                "PROBE_DIGEST": hashlib.sha256(("Bearer " + key).encode()).hexdigest()
            },
            "services": [{"binding": "DECODER", "service": decoder}],
            "durable_objects": {
                "bindings": [{"name": "LEDGER", "class_name": "LedgerProbe"}]
            },
            "migrations": [{"tag": "v1", "new_sqlite_classes": ["LedgerProbe"]}],
            "observability": {"enabled": True, "head_sampling_rate": 1},
        },
        indent=2,
    )
)
