"""本机 HTTP/2 和 OpenD 取数。"""

import logging
import socket

import httpx2

from app.marketdata_futu import FutuOpenD
from app.marketdata_futu_parser import futu_port
from app.marketdata_models import MarketDataError


def _log_response(response: httpx2.Response) -> None:
    logging.getLogger(__name__).debug(
        "market_data_response host=%s status=%d", response.request.url.host, response.status_code
    )


def fetch_bytes(url: str, limit: int) -> bytes:
    """读取有界原始响应。"""
    if url.startswith("futu:"):
        return FutuOpenD(futu_port()).history_bytes(url.removeprefix("futu:"))
    transport = httpx2.HTTPTransport(
        http2=True,
        retries=3,
        limits=httpx2.Limits(max_connections=200, max_keepalive_connections=40, keepalive_expiry=30),
        socket_options=[(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)],
    )
    try:
        with (
            httpx2.Client(
                transport=transport,
                timeout=httpx2.Timeout(connect=5, read=15, write=10, pool=10),
                follow_redirects=True,
                event_hooks={"response": [_log_response]},
            ) as client,
            client.stream("GET", url) as response,
        ):
            _ = response.raise_for_status()
            chunks = bytearray()
            for chunk in response.iter_bytes():
                chunks.extend(chunk)
                if len(chunks) > limit:
                    raise MarketDataError("response_too_large", f"limit={limit}")
            return bytes(chunks)
    except httpx2.HTTPStatusError as exc:
        raise MarketDataError("http_error", str(exc.response.status_code)) from exc
    except httpx2.RequestError as exc:
        raise MarketDataError("network_error", type(exc).__name__) from exc
