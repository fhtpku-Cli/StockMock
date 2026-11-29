"""在账本实例内同步调用共用业务路由，网络和来源校验由私有入口完成。"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import cached_property, partial
from typing import TYPE_CHECKING, cast, final
from urllib.parse import parse_qs, unquote, urlsplit

from app.auth import Auth
from app.auth_routes import register as register_auth_routes
from app.http_bindings import Response as RouteResponse
from app.http_lite import Declaration, Request, Response, Router
from app.marketdata import MarketDataError
from app.models import DomainError
from app.views import ValuationCache
from pydantic_core import to_json

from .parameters import MISSING, Inputs, InputValidationError, Parameter, parameters

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from app.activated_registry import RuleProvider
    from app.engine import Engine
    from app.http_bindings import Router as BoundRouter
    from app.plan_worker import PlanWorker
    from app.runtime_store import RuntimeStore
    from app.worker import Worker

type Reply = tuple[int, dict[str, str], bytes]


@dataclass
class Route:
    """路由声明和编译后的路径模式。"""

    declaration: Declaration
    pattern: re.Pattern[str]

    @cached_property
    def params(self) -> list[Parameter]:
        """只在该路由首次被访问时解析类型。"""
        return parameters(self.declaration.endpoint, set(self.pattern.groupindex))


def _reply(status: int, headers: dict[str, str], body: bytes) -> Reply:
    result = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-length": str(len(body)),
    }
    result.update({k.lower(): v for k, v in headers.items()})
    return status, result, body


def _error_context(value: object) -> object:
    if isinstance(value, ValueError):
        return {}
    raise TypeError(type(value).__name__)


def _json(status: int, value: object, headers: dict[str, str] | None = None) -> Reply:
    return _reply(
        status, {"content-type": "application/json", **(headers or {})}, to_json(value, fallback=_error_context)
    )


def _decode(body: bytes, media_type: str) -> object:
    if not body:
        return MISSING
    mime = media_type.lower().split(";", 1)[0].strip()
    if mime and mime != "application/json" and not (mime.startswith("application/") and mime.endswith("+json")):
        return body
    try:
        return cast("object", json.loads(body))
    except json.JSONDecodeError as exc:
        raise InputValidationError(
            [
                {
                    "type": "json_invalid",
                    "loc": ("body", exc.pos),
                    "msg": "JSON decode error",
                    "input": {},
                    "ctx": {"error": exc.msg},
                }
            ]
        ) from exc


@final
class Dispatcher:
    """按原声明顺序分发。参数与验证器仅为实际使用过的接口构造。"""

    def __init__(self, table: Router, load_full: Callable[[], Router], load_trading: Callable[[], Router]) -> None:
        """匹配顺序与共用声明完全一致。"""
        self._load_full: Callable[[], Router] | None = load_full
        self._load_trading: Callable[[], Router] | None = load_trading
        self._active = self._compile(table)

    @staticmethod
    def _compile(table: Router) -> list[Route]:
        return [
            Route(
                d,
                re.compile(
                    "/".join(f"(?P<{s[1:-1]}>[^/]+)" if s.startswith("{") else re.escape(s) for s in d.path.split("/"))
                ),
            )
            for d in table.routes
        ]

    @property
    def routes(self) -> list[Route]:
        """需要完整路由时才加载资产、历史和复盘等处理模块。"""
        if self._load_full is not None:
            self._active = self._compile(self._load_full())
            self._load_full = None
            self._load_trading = None
        return self._active

    def _candidates(self, path: str) -> Iterator[Route]:
        if self._load_full is None:
            yield from self._active
            return
        if path.startswith(("/api/orders", "/api/positions/")) and self._load_trading is not None:
            self._active.extend(self._compile(self._load_trading()))
            self._load_trading = None
        if path.startswith(("/api/auth/", "/api/orders", "/api/positions/")):
            yield from self._active
        # 快速匹配未命中时始终回到共用完整注册表。
        yield from self.routes

    def dispatch(self, method: str, url: str, headers: dict[str, str], body: bytes, *, client_ip: str) -> Reply:
        """接收网关已验证的 URL 和客户端地址，返回状态、响应头及原始字节。"""
        prepared = self.prepare(method, url, headers, client_ip=client_ip)
        return prepared(body) if callable(prepared) else prepared

    def prepare(
        self, method: str, url: str, headers: dict[str, str], *, client_ip: str
    ) -> Reply | Callable[[bytes], Reply]:
        """在读取请求体前匹配路径和鉴权；只有获准执行的请求返回处理函数。"""
        parts = urlsplit(url)
        path = unquote(parts.path)
        headers = {k.lower(): v for k, v in headers.items()}
        for route in self._candidates(path):
            if route.declaration.method == method and (match := route.pattern.fullmatch(path)):
                request = Request(url, client_ip, headers.get("cookie", ""))
                try:
                    for dependency in route.declaration.dependencies:
                        dependency.dependency(request)
                except DomainError as error:
                    return _domain_error(error)
                inputs = Inputs(
                    match.groupdict(), parse_qs(parts.query, keep_blank_values=True), headers, None, request, Response()
                )
                return partial(_handle, route, inputs)
        # 正式网页挂载在根路径，所有未处理路径落到静态资源的 GET/HEAD 规则。
        if method not in {"GET", "HEAD"}:
            return _json(405, {"detail": "Method Not Allowed"}, {"allow": "GET, HEAD"})
        return _json(404, {"detail": "Not Found"})


def _domain_error(error: DomainError) -> Reply:
    return _json(error.status, {"detail": {"code": error.code, "message": error.message}})


def _handle(route: Route, inputs: Inputs, body: bytes) -> Reply:
    try:
        if any(p.source == "body" for p in route.params):
            inputs.body = _decode(body, inputs.headers.get("content-type", ""))
        result = route.declaration.endpoint(**inputs.arguments(route.params))
        if isinstance(result, RouteResponse):
            return _reply(200, dict(result.headers), bytes(result.body))
        return _json(200, result, inputs.response.headers)
    except InputValidationError as error:
        return _json(422, {"detail": error.errors})
    except DomainError as error:
        return _domain_error(error)
    except MarketDataError as error:
        return _json(503, {"detail": {"code": error.code, "message": "外部行情暂不可用，未使用替代假数据"}})
    except UnicodeDecodeError:
        return _json(400, {"detail": "There was an error parsing the body"})


def build_router(  # noqa: PLR0913
    engine: Engine,
    worker: Worker,
    plan_worker: PlanWorker,
    runtime: RuntimeStore,
    password: str,
    *,
    display: RuleProvider | None = None,
    cache: ValuationCache | None = None,
) -> Dispatcher:
    """装配一次，供同一账本实例的后续请求复用。"""
    auth = Auth(password, secure=True, runtime=runtime)
    session_routes = Router()
    register_auth_routes(cast("BoundRouter", cast("object", session_routes)), auth)

    cache = cache if cache is not None else ValuationCache()

    def trading_table() -> Router:
        from app.trading_routes import register

        table = Router()
        register(cast("BoundRouter", cast("object", table)), engine, auth, worker, cache)
        return table

    def full_table() -> Router:
        from app.api_routes import register_routes

        table = Router()
        register_routes(
            cast("BoundRouter", cast("object", table)),
            engine,
            auth,
            worker,
            plan_worker,
            cache=cache,
            display=display,
        )
        return table

    return Dispatcher(session_routes, full_table, trading_table)
