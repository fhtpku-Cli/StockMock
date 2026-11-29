"""逐批调用本机 workerd；保留每条原测试结果及实际读写回调次数。"""

import argparse
import json
from collections import Counter
from pathlib import Path
from urllib.request import urlopen


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--port", type=int, default=18994)
    opts = parser.parse_args()
    base = f"http://127.0.0.1:{opts.port}"
    inventory = json.loads((opts.evidence / "inventory.json").read_text())
    cases = [c for c in inventory if "index" in c]
    with urlopen(base + "/count", timeout=120) as reply:
        assert int(reply.read()) == len(cases)
    batches = [(i, min(i + 12, len(cases))) for i in range(0, len(cases), 12)]
    batches.sort(
        key=lambda pair: (
            not any(
                c["module"] in {"tests.test_engine", "tests.test_migration_runtime", "tests.test_observation_policy"}
                for c in cases[slice(*pair)]
            )
        )
    )
    actual = []
    out = opts.evidence / "results.ndjson"
    with out.open("w") as sink:
        for first, last in batches:
            with urlopen(f"{base}/{first}/{last}", timeout=120) as reply:
                rows = json.load(reply)
            assert [c["id"] for c in rows] == [c["id"] for c in cases[first:last]]
            for row in rows:
                sink.write(json.dumps(row, ensure_ascii=False) + "\n")
            sink.flush()
            actual.extend(rows)
    print("实际执行", len(actual), "通过", sum(x["ok"] for x in actual), "失败", sum(not x["ok"] for x in actual))
    print("通过且实际读取或写入账本", sum(x["ok"] and (x["read_callbacks"] + x["write_callbacks"] > 0) for x in actual))
    print("按失败类型", Counter(x["error"] for x in actual if not x["ok"]))

    return int(any(not row["ok"] for row in actual))


if __name__ == "__main__":
    raise SystemExit(main())
