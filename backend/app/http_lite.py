"""轻量 HTTP 边界仅实现本应用声明使用的请求、响应和注册操作。"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from email.utils import formatdate
from http.cookies import SimpleCookie
from typing import TYPE_CHECKING, NamedTuple, final
from urllib.parse import urlsplit

from pydantic import Field as Query

if TYPE_CHECKING:
    from collections.abc import Sequence


__all__ = ["Depends", "Header", "Query", "Request", "Response", "Router"]


@dataclass(frozen=True, slots=True)
class Header:
    """从指定的请求头读取参数。"""

    alias: str


class Client(NamedTuple):
    """受信任入口报告的来源。"""

    host: str


@final
class Request:
    """向业务暴露请求的来源、协议和已解析会话。"""

    def __init__(self, url: str, client_ip: str, cookie: str) -> None:
        """按 HTTP Cookie 的有引号格式解码值。"""
        self.url = urlsplit(url)
        self.client = Client(client_ip)
        self.cookies: dict[str, str] = {}
        for fragment in cookie.split(";"):
            key, separator, raw = fragment.partition("=")
            if separator and key.strip():
                self.cookies[key.strip()] = SimpleCookie().value_decode(raw.strip())[0]


@final
class Response:
    """以字节保留 JSON/CSV 内容和业务处理函数设置的响应头。"""

    def __init__(
        self, content: str | bytes = b"", *, media_type: str | None = None, headers: dict[str, str] | None = None
    ) -> None:
        """CSV 等文本默认采用 UTF-8。"""
        self.body = content.encode() if isinstance(content, str) else content
        self.headers = dict(headers or {})
        if media_type:
            self.headers["content-type"] = media_type + ("; charset=utf-8" if media_type.startswith("text/") else "")

    def set_cookie(  # noqa: PLR0913
        self, key: str, value: str, *, httponly: bool, secure: bool, samesite: str, max_age: int
    ) -> None:
        """保留浏览器会话期限和安全属性。"""
        cookie = SimpleCookie()
        cookie[key] = value
        for name, setting in (
            ("path", "/"),
            ("samesite", samesite),
            ("max-age", max_age),
            ("httponly", httponly),
            ("secure", secure),
        ):
            cookie[key][name] = setting
        self.headers["set-cookie"] = cookie[key].OutputString()

    def delete_cookie(self, key: str) -> None:
        """用同一路径上的过期 Cookie 撤销浏览器会话。"""
        self.headers["set-cookie"] = f'{key}=""; expires={formatdate(usegmt=True)}; Max-Age=0; Path=/; SameSite=lax'


@dataclass(frozen=True, slots=True)
class Depends:
    """处理请求前应调用的已注册鉴权函数。"""

    dependency: Callable[[Request], None]


type Endpoint = Callable[..., object]


@dataclass(frozen=True, slots=True)
class Declaration:
    """业务处理函数及其注册顺序和鉴权依赖。"""

    method: str
    path: str
    endpoint: Endpoint
    dependencies: Sequence[Depends]


@final
class Router:
    """收集共用路由模块注册的处理函数。"""

    def __init__(self) -> None:
        """保留声明顺序以优先匹配固定路径。"""
        self.routes: list[Declaration] = []

    def _method(self, method: str, path: str, dependencies: Sequence[Depends]) -> Callable[[Endpoint], Endpoint]:
        def register(endpoint: Endpoint) -> Endpoint:
            self.routes.append(Declaration(method, path, endpoint, dependencies))
            return endpoint

        return register

    def get(self, path: str, *, dependencies: Sequence[Depends] = ()) -> Callable[[Endpoint], Endpoint]:
        """注册读取接口。"""
        return self._method("GET", path, dependencies)

    def post(self, path: str, *, dependencies: Sequence[Depends] = ()) -> Callable[[Endpoint], Endpoint]:
        """注册提交接口。"""
        return self._method("POST", path, dependencies)

    def put(self, path: str, *, dependencies: Sequence[Depends] = ()) -> Callable[[Endpoint], Endpoint]:
        """注册完整更新接口。"""
        return self._method("PUT", path, dependencies)

    def delete(self, path: str, *, dependencies: Sequence[Depends] = ()) -> Callable[[Endpoint], Endpoint]:
        """注册删除接口。"""
        return self._method("DELETE", path, dependencies)
