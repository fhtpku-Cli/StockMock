"""从同一构建提交的 Python 日历和证券规则生成 Workers 使用的静态数据。"""

import json
import sys
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[2] / "backend"))
from app.admission_etfs import ETF_METADATA
from app.calendar_data import TABLES
from app.instrument_rules import CATALOG_RULES

calendars = {
    market: {
        "first": table.first.isoformat(),
        "timezone": table.timezone,
        "schedules": table.schedules,
        "days": table.days,
    }
    for market, table in TABLES.items()
}
etfs = {
    k: {
        "source": v.source,
        "price_limit_ratio": str(v.price_limit_ratio) if v.price_limit_ratio else None,
    }
    for k, v in ETF_METADATA.items()
}
for name, value in (
    ("etf-data", etfs),
    ("calendar-data", calendars),
    ("rules-data", [rule.model_dump(mode="json") for rule in CATALOG_RULES]),
):
    (here / f"{name}.json").write_text(
        json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
