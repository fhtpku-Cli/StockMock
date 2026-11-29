"""路由声明在本机使用 FastAPI，在 Workers 使用同步 HTTP 类型。"""

import sys

if sys.platform == "emscripten":
    from app.http_lite import Depends, Header, Query, Request, Response, Router
else:
    from fastapi import Depends, Header, Query, Request, Response
    from fastapi import FastAPI as Router

__all__ = ["Depends", "Header", "Query", "Request", "Response", "Router"]
