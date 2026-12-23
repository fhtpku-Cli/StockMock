"""用锁定的交易所日历构建三市场离线日程。在 backend 运行 python -m tools.generate_calendars。"""

from calendar import SATURDAY
from datetime import date, datetime, timedelta
from pathlib import Path
from textwrap import wrap
from typing import Final

import exchange_calendars as xcals

from app.calendar_table import Schedule, TableDefinition

EXCHANGES: Final = {"CN": "XSHG", "HK": "XHKG", "US": "XNYS"}
FIRST: Final = "2006-11-29"
CN_END: Final = date(2027, 12, 31)
# 上证函〔2026〕4229 号、深证会〔2026〕492 号。仅列休市工作日，调休周末仍休市。
CN_CLOSED_2027: Final = frozenset(
    {
        "01-01",
        "02-05",
        "02-08",
        "02-09",
        "02-10",
        "02-11",
        "02-12",
        "04-05",
        "05-03",
        "05-04",
        "05-05",
        "06-09",
        "09-15",
        "10-01",
        "10-04",
        "10-05",
        "10-06",
        "10-07",
    }
)


def source(market: str) -> xcals.ExchangeCalendar:
    """港美保留原覆盖，A 股优先使用上游已收录的完整年度。"""
    name = EXCHANGES[market]
    cal = xcals.get_calendar(name)
    if market == "CN":
        bound = cal.bound_max()
        end = CN_END if bound is None or bound.to_pydatetime().date() >= CN_END else date(2026, 12, 31)
    else:
        end = max(cal.default_end().to_pydatetime().date(), date(2028, 1, 3))
    return xcals.get_calendar(name, start=FIRST, end=end.isoformat())


def minute(value: datetime, day: date) -> int:
    """日程使用同一 UTC 日期内的整分钟，不截断跨日或秒级信息。"""
    if value.utcoffset() != timedelta() or value.date() != day or value.second or value.microsecond:
        raise ValueError("交易所时刻超出日程格式")
    return value.hour * 60 + value.minute


def build(market: str) -> TableDefinition:
    """从真实交易日和时段生成逐日索引。"""
    cal = source(market)
    first, last = cal.first_session.to_pydatetime().date(), cal.last_session.to_pydatetime().date()
    schedules: list[Schedule] = []
    days: list[str] = []
    for offset in range((last - first).days + 1):
        day = first + timedelta(days=offset)
        if not cal.is_session(str(day)):
            days.append(".")
            continue
        session = cal.date_to_session(str(day), direction="none")
        opening, closing = cal.session_open(session).to_pydatetime(), cal.session_close(session).to_pydatetime()
        start, end = cal.session_break_start(session).to_pydatetime(), cal.session_break_end(session).to_pydatetime()
        schedule = Schedule(
            minute(opening, day),
            None if start.isoformat() == "NaT" else minute(start, day),
            None if end.isoformat() == "NaT" else minute(end, day),
            minute(closing, day),
        )
        if schedule not in schedules:
            schedules.append(schedule)
        days.append(chr(ord("A") + schedules.index(schedule)))
    if market == "CN" and last == date(2026, 12, 31):
        session_code = days[-1]
        for offset in range(1, (CN_END - last).days + 1):
            day = last + timedelta(days=offset)
            closed = day.weekday() >= SATURDAY or day.strftime("%m-%d") in CN_CLOSED_2027
            days.append("." if closed else session_code)
    return TableDefinition(first, str(cal.tz), tuple(schedules), "".join(days))


def render() -> str:
    """生成可随 Python Worker 一并发布的静态模块。"""
    lines = [
        '"""交易所逐日日程，由 tools.generate_calendars 生成。"""',
        "",
        "from datetime import date",
        "from typing import Final",
        "",
        "from app.calendar_table import Schedule, TableDefinition",
        "",
        "TABLES: Final = {",
    ]
    for market in EXCHANGES:
        table = build(market)
        lines.extend(
            [
                f'    "{market}": TableDefinition(',
                f'        date.fromisoformat("{table.first}"),',
                f'        "{table.timezone}",',
            ]
        )
        if len(table.schedules) == 1:
            lines.append(f"        (Schedule{tuple(table.schedules[0])},),")
        else:
            lines.append("        (")
            lines.extend(f"            Schedule{tuple(schedule)}," for schedule in table.schedules)
            lines.append("        ),")
        lines.extend(
            [
                "        (",
                *(f'            "{part}"' for part in wrap(table.days, 96)),
                "        ),",
                "    ),",
            ]
        )
    return "\n".join([*lines, "}", ""])


if __name__ == "__main__":
    _ = (Path(__file__).resolve().parents[1] / "app/calendar_data.py").write_text(render(), encoding="utf-8")
