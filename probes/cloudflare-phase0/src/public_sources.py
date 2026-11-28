"""固定的八个公开行情样本，用于检查异步预取是否得到预期数据类型。"""

import asyncio
import json

from js import AbortSignal
from workers import fetch

SAMPLES = {
    "cn_quote": ("https://qt.gtimg.cn/q=sh601398", b'v_sh601398="'),
    "us_quote": ("https://qt.gtimg.cn/q=usIBM", b'v_usIBM="'),
    "cn_daily": (
        "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=sh601398,day,,,30",
        b'"day":',
    ),
    "cn_intraday": (
        "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_data=/CN_MarketDataService.getKLineData?symbol=sh601398&scale=5&ma=no&datalen=240",
        b'"close":',
    ),
    "us_intraday": (
        "https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_data=/US_MinKService.getMinK?symbol=IBM&type=5&___qn=3",
        b'"c":',
    ),
    "us_daily": (
        "https://finance.sina.com.cn/us_stock/company/hisdata/klc_kl_IBM.js",
        b'var KLC_KL_IBM="',
    ),
    "sdk": (
        "https://finance.sina.com.cn/sinafinancesdk/js/sf_sdk.js",
        b"this.xh5_S_KLC_D=",
    ),
    "fx": ("https://api.frankfurter.dev/v2/rates?base=CNY&quotes=USD,HKD", b'"rate":'),
}


async def check(name, url, marker):
    response = await fetch(url, signal=AbortSignal.timeout(12000))
    content = await response.bytes()
    return name, {
        "status": response.status,
        "expected_content": marker in content,
        "size": len(content),
    }


async def inspect():
    results = await asyncio.gather(
        *(check(name, *sample) for name, sample in SAMPLES.items())
    )
    return json.dumps(dict(results))
