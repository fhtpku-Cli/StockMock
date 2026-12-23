"""按沪深交易所 2026-12-23 发布的休市区间独立核对 2027 全年。"""

from datetime import date, datetime, time, timedelta
from typing import Final
from zoneinfo import ZoneInfo

import pytest

from app.calendar import calendar, is_open, window
from app.catalog import instrument

# 按公告的自然日区间检查，不复用生成器的工作日列表。
HOLIDAYS: Final = (
    ("01-01", "01-03"),
    ("02-05", "02-13"),
    ("04-03", "04-05"),
    ("05-01", "05-05"),
    ("06-09", "06-09"),
    ("09-15", "09-15"),
    ("10-01", "10-07"),
)
MAKEUP_WEEKENDS: Final = ("01-31", "02-14", "05-08", "09-26", "10-09")
SHANGHAI: Final = ZoneInfo("Asia/Shanghai")
CN: Final = instrument("600519.SS")


@pytest.mark.parametrize("offset", range(365))
def test_daily_session_and_hours(offset: int) -> None:
    day = date(2027, 1, 1) + timedelta(days=offset)
    local = datetime.combine(day, time(10), SHANGHAI)
    holiday = any(start <= day.strftime("%m-%d") <= end for start, end in HOLIDAYS)
    trading = day.weekday() < 5 and not holiday
    assert calendar("CN").is_session(str(day)) is trading
    assert is_open(CN, local) is trading
    if trading:
        assert window(CN, local) == (local.replace(hour=9, minute=30), local.replace(hour=14, minute=57))
        assert not is_open(CN, local.replace(hour=11, minute=30))
        assert is_open(CN, local.replace(hour=13))
        assert is_open(CN, local.replace(hour=14, minute=56))
        assert not is_open(CN, local.replace(hour=14, minute=57))


def test_session_count_and_makeup_weekends() -> None:
    cal = calendar("CN")
    days = [date(2027, 1, 1) + timedelta(days=i) for i in range(365)]
    assert len(cal.sessions_in_range("2027-01-01", "2027-12-31")) == 243
    assert sum(day.weekday() < 5 and not cal.is_session(str(day)) for day in days) == 18
    assert all(not cal.is_session(f"2027-{day}") for day in MAKEUP_WEEKENDS)
