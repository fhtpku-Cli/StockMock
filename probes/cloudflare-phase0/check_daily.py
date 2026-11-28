"""同批公开样本在本机与云端各自获取；仅记录输入与解码输出是否逐字节一致。"""

import argparse
import hashlib
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from app.marketdata_daily import SDK_URL, decode_daily

SYMBOLS = "AAPL MSFT AMZN GOOG META NVDA AMD IBM INTC CSCO ORCL CRM QCOM TXN ADI DIS KO PEP MCD WMT".split()


def read(url, *, credential=None):
    headers = {"User-Agent": "StockMock-Phase0"}
    if credential:
        headers["Authorization"] = "Bearer " + credential
    request = Request(url, method="POST" if credential else "GET", headers=headers)
    with urlopen(request, timeout=35) as response:
        body = response.read(1_000_001)
    if len(body) > 1_000_000:
        raise ValueError("response_size")
    return body


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("symbols", nargs="*", choices=None)
    args = parser.parse_args()
    sdk = read(SDK_URL)
    base = os.environ["PROBE_URL"]
    credential = os.environ["PROBE_CREDENTIAL"]

    def compare(symbol):
        if symbol not in SYMBOLS:
            raise ValueError("symbol outside probe")
        try:
            raw = read(
                f"https://finance.sina.com.cn/us_stock/company/hisdata/klc_kl_{symbol}.js"
            )
            expected = decode_daily(raw, sdk, symbol).encode()
            actual = json.loads(read(f"{base}/decode/{symbol}", credential=credential))
            return {
                k: actual[k] == hashlib.sha256(v).hexdigest()
                for k, v in {"raw": raw, "sdk": sdk, "output": expected}.items()
            }
        except HTTPError as exc:
            return {"http": exc.code, "reason": exc.read(250).decode(errors="replace")}
        except (TimeoutError, OSError, ValueError, RuntimeError) as exc:
            return {"exception": type(exc).__name__}

    symbols = args.symbols or SYMBOLS
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = dict(zip(symbols, pool.map(compare, symbols), strict=True))
    args.output.write_text(json.dumps(results, indent=2) + "\n")
    passed = sum(
        all(result.get(k) is True for k in ("raw", "sdk", "output"))
        for result in results.values()
    )
    print(f"同输入且输出一致 {passed}/{len(symbols)}")
    return passed == len(symbols)


if __name__ == "__main__":
    raise SystemExit(0 if main() else 1)
