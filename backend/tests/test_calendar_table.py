"""与锁定的交易所库逐日、按时段边界核对发布日历。"""

from datetime import UTC, date, datetime, time, timedelta
from typing import Protocol

import exchange_calendars as xcals
import pytest

from app.calendar import calendar
from tools.generate_calendars import EXCHANGES, FIRST


class Stamp(Protocol):
    def to_pydatetime(self) -> datetime: ...


def instant(stamp: Stamp | None) -> datetime | None:
    if stamp is None:
        return None
    value = stamp.to_pydatetime()
    return None if value.isoformat() == "NaT" else value


@pytest.mark.parametrize("market", EXCHANGES)
def test_published_days_and_minutes(market: str) -> None:
    cal = calendar(market)
    published_end = cal.last_session.to_pydatetime().date()
    oracle_end = date(2026, 12, 31) if market == "CN" else published_end
    oracle = xcals.get_calendar(EXCHANGES[market], start=FIRST, end=oracle_end.isoformat())
    first, last = oracle.first_session.to_pydatetime().date(), oracle.last_session.to_pydatetime().date()
    assert cal.first_session.to_pydatetime().date() == first
    assert last == oracle_end
    sessions = probes = 0
    days = (last - first).days + 1
    for offset in range(days):
        day = first + timedelta(days=offset)
        label = day.isoformat()
        assert cal.is_session(label) == oracle.is_session(label)
        if not cal.is_session(label):
            point = datetime.combine(day, time(12), UTC)
            assert cal.is_open_on_minute(point) == oracle.is_open_on_minute(point)
            probes += 1
            continue
        sessions += 1
        expected, actual = oracle.date_to_session(label, direction="none"), cal.date_to_session(label, direction="none")
        expected_bounds = tuple(
            instant(fn(expected))
            for fn in (oracle.session_open, oracle.session_break_start, oracle.session_break_end, oracle.session_close)
        )
        actual_bounds = tuple(
            instant(fn(actual))
            for fn in (cal.session_open, cal.session_break_start, cal.session_break_end, cal.session_close)
        )
        assert actual_bounds == expected_bounds, label
        for bound in (value for value in expected_bounds if value is not None):
            for distance in (-1, 0, 1):
                point = bound + timedelta(minutes=distance)
                for ignore_breaks in (False, True):
                    try:
                        opened = oracle.is_open_on_minute(point, ignore_breaks=ignore_breaks)
                    except ValueError:
                        if day == last < published_end and point >= oracle.session_close(expected).to_pydatetime():
                            assert not cal.is_open_on_minute(point, ignore_breaks=ignore_breaks)
                        else:
                            with pytest.raises(ValueError, match="calendar_unavailable"):
                                _ = cal.is_open_on_minute(point, ignore_breaks=ignore_breaks)
                    else:
                        assert cal.is_open_on_minute(point, ignore_breaks=ignore_breaks) == opened, point
                    probes += 1
    for outside in (first - timedelta(days=1), published_end + timedelta(days=1)):
        with pytest.raises(ValueError, match="calendar_unavailable"):
            _ = cal.date_to_session(str(outside), direction="next")
    print(f"{market} {first}..{last} days={days} sessions={sessions} minutes={probes}")  # noqa: T201


@pytest.mark.parametrize("market", EXCHANGES)
def test_published_horizon(market: str) -> None:
    published_end = calendar(market).last_session.to_pydatetime().date()
    if market == "CN":
        assert published_end == date(2027, 12, 31)
        with pytest.raises(ValueError, match="calendar_unavailable"):
            _ = calendar(market).is_open_on_minute(datetime(2027, 12, 31, 7, tzinfo=UTC))
    else:
        assert published_end >= date(2028, 1, 3)
