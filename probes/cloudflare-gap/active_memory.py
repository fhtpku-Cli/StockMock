import datetime
import json
import subprocess
import sys
import time
from pathlib import Path

base = Path(__file__).resolve().parent


def run(action):
    return subprocess.run(
        [sys.executable, base / "memory.py", action], capture_output=True, text=True, timeout=75
    )


def capture_identity():
    for n in range(3):
        try:
            r = run("identity")
            if r.returncode == 0:
                return
        except (OSError, subprocess.SubprocessError):
            pass
        time.sleep(2)
    print("部署身份采集暂时失败，将在同一窗口补读", flush=True)


def extra(out, call):
    with (out / "cf-memory-sampling.log").open("a") as log:
        for n in range(4):
            try:
                if not (out / "cf-memory-identity.json").exists():
                    capture_identity()
                r = run("read")
                print(r.stdout or r.stderr[-350:], file=log, flush=True)
                snap = json.loads((out / "cf-memory-window.json").read_text())
                if any("恢复心跳" in row["actions"] and row["matching"] for row in snap["minutes"]):
                    return
                if n == 3:
                    return
                started = datetime.datetime.now(datetime.UTC).isoformat()
                call()
                ended = datetime.datetime.now(datetime.UTC).isoformat()
                with (out / "cf-memory-actions.jsonl").open("a") as f:
                    f.write(
                        json.dumps(
                            dict(
                                method="POST",
                                route="恢复后只读状态补采",
                                start=started,
                                end=ended,
                            )
                        )
                        + "\n"
                    )
            except Exception as e:
                print("补采未成功", type(e).__name__, file=log, flush=True)
            time.sleep(45)
