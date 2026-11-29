"""在真实同一 DO 触发两个重叠的准入请求；行情释放前还原同一时间线。"""

import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4


def scenario(base, fail):
    account = str(uuid4())
    cookie = ""

    def send(path, data=None):
        headers = {"X-Fixture": account, "Cookie": cookie, "Content-Type": "application/json"}
        body = json.dumps(data).encode() if data is not None else None
        try:
            response = urlopen(Request(base + path, data=body, headers=headers), timeout=25)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.read(), response.headers.get("set-cookie")

    assert send("/_fixture/setup")[0] == 200
    status, _, header = send("/api/auth/login", {"password": "local-synthetic-password-3817"})
    assert status == 200
    cookie = header.split(";", 1)[0]
    assert send("/_fixture/admission/" + ("fail" if fail else "success"))[0] == 200
    endpoint = "/api/instruments/600000.SS/enable"
    with ThreadPoolExecutor(3) as pool:
        first = pool.submit(send, endpoint, {})
        for _ in range(100):
            if json.loads(send("/_fixture/status")[1])["entered"]:
                break
            time.sleep(0.02)
        else:
            raise RuntimeError("核验未到达行情等待点")
        second = pool.submit(send, endpoint, {})
        time.sleep(0.3)
        release = pool.submit(send, "/_fixture/release")
        results = [f.result() for f in (first, second, release)]
    state = json.loads(send("/_fixture/status")[1])
    prior = [r[0] for r in results]
    same = results[0][1] == results[1][1]
    retried = send(endpoint, {})[0]
    after = json.loads(send("/_fixture/status")[1])
    return dict(
        status=prior,
        same=same,
        calls=state["source_calls"],
        rows=state["activated"],
        retry=retried,
        calls_after=after["source_calls"],
        rows_after=after["activated"],
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("record", type=Path)
    p.add_argument("--port", type=int, default=19469)
    args = p.parse_args()
    output = {}
    for fail in (False, True):
        label = "failure" if fail else "success"
        try:
            output[label] = scenario(f"http://127.0.0.1:{args.port}", fail)
        except (OSError, RuntimeError) as error:
            output[label] = {"error": repr(error)}
        args.record.write_text(json.dumps(output, indent=2))
    print(output)
    for fail in (False, True):
        row = output["failure" if fail else "success"]
        assert row["status"] == ([503, 503, 200] if fail else [200, 200, 200]) and row["same"]
        assert row["calls"] == 1 and row["rows"] == int(not fail)
        assert row["retry"] == 200 and row["calls_after"] == 1 + int(fail) and row["rows_after"] == 1
