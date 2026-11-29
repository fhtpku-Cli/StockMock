"""云端异步取数后沿用同步行情解析；每个用途保有独立缓存。"""

from __future__ import annotations

from asyncio import Lock, shield, wrap_future
from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from sys import getsizeof
from time import monotonic
from typing import TYPE_CHECKING, Final, Protocol

from app.marketdata_daily import SDK_URL, decoder_script, extract_decoder
from app.marketdata_models import MarketDataError

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Generator
    from concurrent.futures import Future

_MAX_ENTRIES: Final = 256
_MAX_DECODED: Final = 32
_CACHE_BYTES: Final = 2 * 1024 * 1024

type _DecodedEntry = tuple[tuple[bytes, bytes], str | MarketDataError, float]
type _ReadEntry = tuple[float, datetime, bytes | MarketDataError]
_MAX_OUTPUT: Final = 1_000_000


_IN_LEDGER_CALLBACK: Final = ContextVar("in_ledger_callback", default=False)


@contextmanager
def ledger_callback() -> Generator[None]:
    """在账本同步读写回调内禁止行情 I/O，避免破坏事务原子性或快照一致性。"""
    token = _IN_LEDGER_CALLBACK.set(True)
    try:
        yield
    finally:
        _IN_LEDGER_CALLBACK.reset(token)


def _allow_market_io() -> None:
    if _IN_LEDGER_CALLBACK.get():
        raise RuntimeError("同步账本回调禁止等待行情")


class WaitForMarket(Protocol):
    """运行时可从同步业务栈等待一个只读行情操作。"""

    def __call__[T](self, operation: Awaitable[T], /) -> T:
        """仅挂起当前调用栈，不重放调用方。"""
        ...


@dataclass(frozen=True, slots=True)
class _Read:
    url: str
    ttl: int
    limit: int


@dataclass(frozen=True, slots=True)
class _Decode:
    symbol: str
    raw: bytes
    sdk: bytes

    def identity(self) -> tuple[bytes, bytes]:
        return sha256(self.raw).digest(), sha256(self.sdk).digest()


@dataclass(frozen=True, slots=True)
class _WaitFailure:
    error: Exception


class _PendingError(Exception):
    def __init__(self, operation: _Read | _Decode) -> None:
        self.operation: _Read | _Decode = operation
        super().__init__()


class CloudMarketSource:
    """用私有服务执行 I/O；prepare 只能包装可重复调用的只读行情操作。"""

    def __init__(
        self,
        fetch_bytes: Callable[[str, int], Awaitable[bytes]],
        decode_script: Callable[[str], Awaitable[str]],
        *,
        wait: WaitForMarket | None = None,
    ) -> None:
        """在交易、展示和计划分别构造实例，限定错误、原始响应与解码结果的可见范围。"""
        self._fetch: Callable[[str, int], Awaitable[bytes]] = fetch_bytes
        self._evaluate: Callable[[str], Awaitable[str]] = decode_script
        self._wait: WaitForMarket | None = wait
        self._lock: Lock = Lock()
        self._reads: OrderedDict[str, _ReadEntry] = OrderedDict()
        self._decoded: OrderedDict[str, _DecodedEntry] = OrderedDict()
        self._sizes: OrderedDict[tuple[bool, str], int] = OrderedDict()
        self._size: int = 0
        self._fresh_decodes: ContextVar[dict[str, _DecodedEntry] | None] = ContextVar("fresh_decodes", default=None)
        self._fresh: ContextVar[dict[str, _ReadEntry] | None] = ContextVar("fresh_market_reads", default=None)

    async def prepare[T](self, read: Callable[[], T]) -> T:
        """解析器请求的每个数据源只在未命中时读取，重试只读函数直至解析完成。"""
        async with self._lock:
            token = self._fresh.set({})
            decodes = self._fresh_decodes.set({})
            try:
                while True:
                    try:
                        return read()
                    except _PendingError as pending:
                        operation = pending.operation
                    if isinstance(operation, _Read):
                        await self._download(operation)
                    else:
                        await self._decode(operation)
            finally:
                self._fresh.reset(token)
                self._fresh_decodes.reset(decodes)

    def load(self, url: str, ttl: int, limit: int, boundary: datetime | None) -> tuple[bytes, datetime]:
        """保留实际取得时间；日线的时间条件只能刷新成功结果。"""
        if url.startswith("futu:"):
            raise MarketDataError("futu_not_configured", "云端无法连接本机 OpenD，港股五分钟区间不可用")
        fresh = self._fresh.get()
        entry = (fresh or {}).get(url) or self._reads.get(url)
        if entry is not None:
            expiry, retrieved_at, value = entry
            if expiry > monotonic():
                if isinstance(value, MarketDataError):
                    raise MarketDataError(value.code, value.detail)
                if boundary is None or retrieved_at >= boundary or (fresh is not None and url in fresh):
                    return value, retrieved_at
        _allow_market_io()
        if fresh is None:
            return self._prepare_missing(lambda: self.load(url, ttl, limit, boundary))
        raise _PendingError(_Read(url, ttl, limit))

    def decode(self, raw: bytes, sdk: bytes, symbol: str) -> str:
        """仅复用与原始载荷和 SDK 完全对应的沙箱结果。"""
        work = _Decode(symbol, raw, sdk)
        entry = (self._fresh_decodes.get() or {}).get(symbol) or self._decoded.get(symbol)
        if entry is not None and entry[0] == work.identity() and (isinstance(entry[1], str) or entry[2] > monotonic()):
            value = entry[1]
            if isinstance(value, MarketDataError):
                raise MarketDataError(value.code, value.detail)
            return value
        _allow_market_io()
        if self._fresh.get() is None:
            return self._prepare_missing(lambda: self.decode(raw, sdk, symbol))
        raise _PendingError(work)

    def wait_for_shared[T](self, future: Future[T]) -> T:
        """重复准入只挂起本次请求，首个核验可继续完成或失败。"""
        _allow_market_io()

        async def shared_result() -> T:
            return await shield(wrap_future(future))

        return self._wait_for(shared_result)

    def _prepare_missing[T](self, read: Callable[[], T]) -> T:
        return self._wait_for(lambda: self.prepare(read))

    def _wait_for[T](self, operation: Callable[[], Awaitable[T]]) -> T:
        if self._wait is None:
            raise MarketDataError("market_data_not_prepared", "行情尚未取得")

        async def settled() -> T | _WaitFailure:
            try:
                return await operation()
            except Exception as error:  # noqa: BLE001 -- JSPI 重入可能丢失 Python 异常类型，在本调用栈原样重抛。
                return _WaitFailure(error)

        result = self._wait(settled())
        if isinstance(result, _WaitFailure):
            raise result.error
        return result

    async def _download(self, work: _Read) -> None:
        ttl = work.ttl
        value: bytes | MarketDataError
        try:
            value = await self._fetch(work.url, work.limit)
            if len(value) > work.limit:
                value, ttl = MarketDataError("response_too_large", f"limit={work.limit}"), 15
            elif work.url == SDK_URL:
                _ = extract_decoder(value)
        except MarketDataError as error:
            value, ttl = MarketDataError(error.code, error.detail), 15
        self._reads[work.url] = (monotonic() + ttl, datetime.now(UTC), value)
        self._reads.move_to_end(work.url)
        entry = self._reads[work.url]
        self._trim(decoded=False, key=work.url, value=value)
        fresh = self._fresh.get()
        if fresh is not None:
            fresh[work.url] = entry

    async def _decode(self, work: _Decode) -> None:
        value: str | MarketDataError
        try:
            value = await self._evaluate(decoder_script(work.raw, work.sdk, work.symbol))
            if len(value) > _MAX_OUTPUT:
                value = MarketDataError("invalid_daily_decoded", "解码结果不是有界 JSON")
        except MarketDataError as error:
            value = MarketDataError(error.code, error.detail)
        self._decoded[work.symbol] = (work.identity(), value, monotonic() + 15)
        self._decoded.move_to_end(work.symbol)
        fresh = self._fresh_decodes.get()
        if fresh is not None:
            fresh[work.symbol] = self._decoded[work.symbol]
        self._trim(decoded=True, key=work.symbol, value=value)

    def _trim(self, *, decoded: bool, key: str, value: bytes | str | MarketDataError) -> None:
        slot = (decoded, key)
        self._size -= self._sizes.pop(slot, 0)
        size = getsizeof(value) if isinstance(value, (str, bytes)) else getsizeof(value.detail) + getsizeof(value.code)
        self._sizes[slot] = size
        self._size += size
        entries = self._decoded if decoded else self._reads
        if len(entries) > (_MAX_DECODED if decoded else _MAX_ENTRIES):
            oldest, _ = entries.popitem(last=False)
            self._size -= self._sizes.pop((decoded, oldest))
        while self._size > _CACHE_BYTES:
            (is_decoded, oldest), size = self._sizes.popitem(last=False)
            del (self._decoded if is_decoded else self._reads)[oldest]
            self._size -= size
