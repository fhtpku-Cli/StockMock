"""新解释器中实际选择 Workers 路由声明，并禁止导入本机网页框架。"""

import subprocess
import sys
import textwrap
from pathlib import Path


def test_no_native_http_framework_or_thread_pool(tmp_path: Path):
    source = textwrap.dedent("""
        import json, sys
        from pathlib import Path
        from app import http_lite

        original = sys.platform
        sys.platform = "emscripten"
        from app import http_bindings
        sys.platform = original
        assert http_bindings.Router is http_lite.Router

        class NoNativeHTTP:
            def find_spec(self, fullname, path=None, target=None):
                if fullname.split(".")[0] in {"fastapi", "starlette"} or fullname == "concurrent.futures.thread":
                    raise AssertionError("禁止导入：" + fullname)
        sys.meta_path.insert(0, NoNativeHTTP())
        from app.engine import Engine
        from app.plan_worker import PlanWorker
        from app.runtime_store import RuntimeStore
        from app.storage import Store
        from app.worker import Worker
        from cloudflare.http.router import build_router

        class EmptyProvider:
            def fx_rates(self): return ()
        engine = Engine(Store(Path(sys.argv[1])), EmptyProvider())
        rt = RuntimeStore(engine.store)
        router = build_router(engine, Worker(engine, rt), PlanWorker(engine, rt), rt, "only-for-synthetic-tests")
        def call(method, path, headers=None, body=b""):
            return router.dispatch(method, "https://testserver"+path, headers or {}, body, client_ip="local-test")
        assert call("GET", "/api/auth/session")[0] == 200
        assert "app.review_routes" not in sys.modules and "app.trading_routes" not in sys.modules
        assert call("GET", "/api/orders")[0] == 401
        assert "app.trading_routes" in sys.modules and "app.review_routes" not in sys.modules
        assert call("GET", "/api/health")[0] == 401
        status, headers, body = call("POST", "/api/auth/login", {"content-type":"application/json"},
            b'{"password":"only-for-synthetic-tests"}')
        assert status == 200 and json.loads(body)["authenticated"]
        cookie = {"cookie": headers["set-cookie"].split(";",1)[0]}
        assert call("GET", "/api/health", cookie)[0] == 200
        assert call("GET", "/api/instruments/search?q="+"x"*81, cookie)[0] == 422
        assert call("POST", "/api/orders", cookie, b"null")[0] == 422
        assert call("GET", "/api/plans?limit=0", cookie)[0] == 422
        status, headers, body = call("GET", "/api/ledger/export.csv", cookie)
        assert status == 200 and body.startswith(b"\\xef\\xbb\\xbf")
        assert headers["content-type"] == "text/csv; charset=utf-8"
        assert len(router.routes) >= 60
        assert not ({"fastapi", "starlette", "concurrent.futures.thread"} & set(sys.modules))
        print(f"{len(router.routes)} 个业务接口，轻量绑定实际登录、校验和 CSV 导出通过，无 FastAPI/Starlette/线程池。")
    """)
    completed = subprocess.run(
        [sys.executable, "-c", source, str(tmp_path / "synthetic.sqlite3")], check=True, capture_output=True, text=True
    )
    print(completed.stdout.strip())
