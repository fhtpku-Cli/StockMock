"""用原生公司行动测试的请求和账本复制一次成功的 HTTP 写入。"""

from functools import wraps

from app import adjustments, personal_routes
from extra import call
from ledger_transfer import export_ledger


def pytest_configure(config):
    original = adjustments.apply_action

    @wraps(original)
    def mirror(engine, body, now):
        before = export_ledger(engine.store)
        result = original(engine, body, now)
        underlying = personal_routes.datetime

        class At(underlying):
            @classmethod
            def now(cls, tz=None):
                return now

        personal_routes.datetime = At
        try:
            call(before, [("POST", "/api/adjustments", body.model_dump(mode="json"))], engine.provider)
        finally:
            personal_routes.datetime = underlying
        return result

    adjustments.apply_action = mirror
