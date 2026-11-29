"""本机与云端共享同一组业务路由和注册顺序。"""

from app.activated_registry import RuleProvider
from app.admission_routes import register as register_admission_routes
from app.analysis_routes import register as register_analysis_routes
from app.archive_routes import register as register_archive_routes
from app.asset_routes import register as register_asset_routes
from app.auth import Auth
from app.auth_routes import register as register_auth_routes
from app.discovery import Discovery
from app.engine import Engine
from app.http_bindings import Router
from app.market_routes import register as register_market_routes
from app.personal_routes import register as register_personal_routes
from app.plan_routes import register as register_plan_routes
from app.plan_worker import PlanWorker
from app.record_routes import register as register_record_routes
from app.review_routes import register as register_review_routes
from app.trading_routes import register as register_trading_routes
from app.views import ValuationCache
from app.worker import Worker


def register_routes(  # noqa: PLR0913
    app: Router,
    engine: Engine,
    auth: Auth,
    worker: Worker,
    plan_worker: PlanWorker,
    *,
    cache: ValuationCache,
    display: RuleProvider | None,
) -> None:
    """为同一引擎、后台、估值缓存和登录接口注册业务操作。"""
    register_auth_routes(app, auth)
    register_market_routes(app, engine, auth, display)
    register_admission_routes(app, engine, auth, Discovery(display.client.source) if display is not None else None)
    register_trading_routes(app, engine, auth, worker, cache)
    register_record_routes(app, engine, auth)
    register_asset_routes(app, engine, auth, worker, plan_worker, cache=cache, display=display)
    register_personal_routes(app, engine, auth)
    register_plan_routes(app, engine, auth)
    register_review_routes(app, engine, auth, worker)
    register_archive_routes(app, engine, auth)
    register_analysis_routes(app, engine, auth)
