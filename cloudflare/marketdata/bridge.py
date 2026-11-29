"""在 Python Worker 中将私有 service binding 装配为一个独立的行情来源。"""

import json

from pyodide.ffi import run_sync

from app.marketdata_cloud import CloudMarketSource
from app.marketdata_models import MarketDataError


def market_source(binding):
    """每种读取用途各建一份实例，传入 env.MARKETDATA。"""

    async def call(path, payload):
        try:
            response = await binding.fetch(
                "https://marketdata.internal/" + path,
                method="POST",
                body=json.dumps(payload),
                headers={"Content-Type": "application/json"},
            )
            if not response.ok:
                error = json.loads(await response.js_object.text())
                raise MarketDataError(error["code"], error["detail"])
            return await response.bytes()
        except MarketDataError:
            raise
        except Exception as exc:
            raise MarketDataError("network_error", "行情服务暂不可用") from exc

    async def fetch_bytes(url, limit):
        return await call("read", {"url": url, "limit": limit})

    async def decode_script(script):
        return (await call("decode", {"script": script})).decode("utf-8")

    return CloudMarketSource(fetch_bytes, decode_script, wait=run_sync)
