"""获取原版跨午夜锁等待的请求、提交前后的真实 SQLite 账本及业务拒绝。"""

import json
import os
from pathlib import Path

from app import review_conclusions
from app.catalog import CATALOG
from app.models import DomainError
from ledger_transfer import export_ledger
from tests.test_review_edges import AfterMidnight, BeforeMidnight


def pytest_configure(config):
    from tests import test_review_edges

    original = review_conclusions.save_conclusion

    def capture(store, subject, request):
        before = export_ledger(store)
        try:
            return original(store, subject, request)
        except DomainError as error:
            assert error.code == "review_conflict"
            data = dict(
                test=os.environ["PYTEST_CURRENT_TEST"],
                path=f"/api/reviews/{subject[0]}/{subject[1]}/conclusions",
                route="/api/reviews/{subject_type}/{subject_id}/conclusions",
                method="POST",
                query="",
                now=BeforeMidnight.now().isoformat(),
                transactionTime=AfterMidnight.now().isoformat(),
                body=request.model_dump_json(),
                status=error.status,
                response=json.dumps({"detail": {"code": error.code, "message": error.message}}),
                seed=before,
                final=export_ledger(store),
                hasSession=True,
                validSession=True,
                rejectedHost=False,
                display=False,
                tape=[],
                catalog=[i.model_dump(mode="json") for i in CATALOG],
                paused=[],
                failures={},
            )
            (Path(os.environ["ROUTE_EVIDENCE"]) / "midnight.jsonl").write_text(json.dumps(data) + "\n")
            raise

    test_review_edges.save_conclusion = capture
