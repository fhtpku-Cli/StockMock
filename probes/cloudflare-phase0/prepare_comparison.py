import argparse
import hashlib
import json
import secrets
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("destination", type=Path)
parser.add_argument("--http-entry", action="store_true")
args = parser.parse_args()
probe = Path(__file__).resolve().parent
destination = args.destination.resolve()
destination.mkdir(mode=0o700, parents=True, exist_ok=False)
subprocess.run([sys.executable, probe / "build_tick.py"], check=True)
prefix = "stockmock-p0-" + secrets.token_hex(5)
key = secrets.token_urlsafe(48)
(destination / ".env.probe-key").write_text(key)
web = ["gateway.py", "public_sources.py"]
business = ["ledger.py", "tick_fixture.py", "probe_core.py"]
lock = tomllib.loads((probe / "pylock.toml").read_text())
versions = {pkg["name"]: pkg["version"] for pkg in lock["packages"]}

layouts = (
    ("combined", ["entry.py", *web, *business], "entry.py"),
    ("ledger", business, "ledger.py"),
    ("gateway", web, "gateway.py"),
)
if args.http_entry:
    layouts = (
        ("ledger", business, "ledger.py"),
        ("fast", [*web, "http_entry/fast.py"], "fast.py"),
        ("native", ["http_entry/native.mjs"], "native.mjs"),
    )
for role, sources, main in layouts:
    project = destination / role
    src = project / "src"
    src.mkdir(parents=True)
    for filename in sources:
        source = (probe if "/" in filename else probe / "src") / filename
        shutil.copyfile(source, src / source.name)
    if role == "ledger":
        deps = ["anyio", "pydantic", "workers-runtime-sdk", "tzdata"]
        pins = [f"{name}=={versions[name]}" for name in deps]
        (project / "pyproject.toml").write_text(
            '[project]\nname = "stockmock-p0-ledger"\nversion = "0.0.1"\n'
            'requires-python = ">=3.14"\ndependencies = ' + json.dumps(pins) + "\n"
        )
    elif role != "native":
        for filename in ("pyproject.toml", "pylock.toml"):
            shutil.copyfile(probe / filename, project / filename)
    binding = {"name": "LEDGER", "class_name": "LedgerProbe"}
    config = {
        "name": f"{prefix}-{role}",
        "main": f"src/{main}",
        "compatibility_date": "2026-11-01",
        "compatibility_flags": [] if role == "native" else ["python_workers"],
        "workers_dev": role != "ledger",
        "preview_urls": False,
        "durable_objects": {"bindings": [binding]},
        "observability": {"enabled": True, "head_sampling_rate": 1},
    }
    if role != "ledger":
        config["vars"] = {
            "PROBE_DIGEST": hashlib.sha256(f"Bearer {key}".encode()).hexdigest()
        }
    if role in ("gateway", "fast", "native"):
        binding["script_name"] = f"{prefix}-ledger"
    else:
        config["migrations"] = [{"tag": "v1", "new_sqlite_classes": ["LedgerProbe"]}]
    (project / "wrangler.jsonc").write_text(json.dumps(config, indent=2))
