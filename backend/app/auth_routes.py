"""启动：uv run uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000。"""

from app.api_models import (
    Ok,
)
from app.auth import Auth, Login, SessionView
from app.http_bindings import Request, Response, Router


def register(app: Router, auth: Auth) -> None:
    """注册本模块的个人账户 HTTP 接口。"""

    @app.get("/api/auth/session")
    def session(request: Request) -> SessionView:
        return SessionView(authenticated=auth.valid(request), configured=auth.configured())

    @app.post("/api/auth/login")
    def login(body: Login, request: Request, response: Response) -> SessionView:
        """限流并校验密码，生成十二小时会话。"""
        token = auth.login(request, body.password)
        response.set_cookie(
            "paper_session",
            token,
            httponly=True,
            secure=auth.secure or request.url.scheme == "https",
            samesite="strict",
            max_age=43200,
        )
        return SessionView(authenticated=True, configured=True)

    @app.post("/api/auth/logout")
    def logout(request: Request, response: Response) -> Ok:
        auth.logout(request)
        response.delete_cookie("paper_session")
        return Ok()
