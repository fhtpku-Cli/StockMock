"""读取构建时生成的交易所逐日日程，时段边界使用 UTC 分钟。"""

from bisect import bisect_left
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Final, Literal, NamedTuple, final
from zoneinfo import ZoneInfo


class Schedule(NamedTuple):
    """单日开市、午休开始、午休结束和收市的 UTC 分钟数。"""

    opening: int
    break_start: int | None
    break_end: int | None
    closing: int


class TableDefinition(NamedTuple):
    """每个字符对应一天，点表示休市，字母对应一种日程。"""

    first: date
    timezone: str
    schedules: tuple[Schedule, ...]
    days: str


@dataclass(frozen=True, slots=True)
class Timestamp:
    """向既有业务提供可转换为标准 datetime 的交易日与时刻。"""

    value: datetime

    def to_pydatetime(self) -> datetime:
        """返回交易日的无时区零点或交易边界的 UTC 时刻。"""
        return self.value


@final
class ExchangeCalendar:
    """按交易日序列定位相邻日期，越界与休市分别处理。"""

    def __init__(self, data: TableDefinition) -> None:
        """日程按自然日偏移检索，会话按交易日序号检索。"""
        self._data: Final = data
        self.tz: Final = ZoneInfo(data.timezone)
        self._ordinals: Final = tuple(data.first.toordinal() + i for i, code in enumerate(data.days) if code != ".")
        self.first_session: Final = self._label(0)
        self.last_session: Final = self._label(len(self._ordinals) - 1)

    def _label(self, index: int) -> Timestamp:
        if not 0 <= index < len(self._ordinals):
            raise ValueError("calendar_unavailable")
        return Timestamp(datetime.combine(date.fromordinal(self._ordinals[index]), time.min))

    def _index(self, day: date) -> int:
        ordinal = day.toordinal()
        if not self._ordinals[0] <= ordinal <= self._ordinals[-1]:
            raise ValueError("calendar_unavailable")
        return bisect_left(self._ordinals, ordinal)

    def _schedule(self, day: date) -> Schedule:
        idx = (day - self._data.first).days
        if not 0 <= idx < len(self._data.days) or (code := self._data.days[idx]) == ".":
            raise ValueError("not_a_session")
        return self._data.schedules[ord(code) - ord("A")]

    @staticmethod
    def _at(day: date, minute: int) -> Timestamp:
        return Timestamp(datetime.combine(day, time.min, UTC) + timedelta(minutes=minute))

    def is_session(self, day: str) -> bool:
        """返回覆盖范围内该日期是否交易。"""
        stamp = date.fromisoformat(day)
        return self._ordinals[self._index(stamp)] == stamp.toordinal()

    def date_to_session(self, day: str, direction: Literal["next", "previous", "none"]) -> Timestamp:
        """定位当日或指明方向的交易日。"""
        stamp = date.fromisoformat(day)
        i = self._index(stamp)
        if self._ordinals[i] == stamp.toordinal() or direction == "next":
            return self._label(i)
        if direction == "previous":
            return self._label(i - 1)
        raise ValueError("not_a_session")

    def _session_index(self, session: Timestamp) -> int:
        day = session.value.date()
        index = self._index(day)
        if self._ordinals[index] != day.toordinal():
            raise ValueError("not_a_session")
        return index

    def next_session(self, session: Timestamp) -> Timestamp:
        """返回下一交易日，最后一个交易日后拒绝推断。"""
        return self._label(self._session_index(session) + 1)

    def previous_session(self, session: Timestamp) -> Timestamp:
        """返回上一交易日。"""
        return self._label(self._session_index(session) - 1)

    def sessions_in_range(self, start: str, end: str) -> tuple[Timestamp, ...]:
        """返回起止日期之间的所有交易日，包含端点。"""
        first, last = date.fromisoformat(start), date.fromisoformat(end)
        begin, finish = self._index(first), self._index(last)
        return tuple(self._label(i) for i in range(begin, finish + int(self._ordinals[finish] == last.toordinal())))

    def session_open(self, session: Timestamp) -> Timestamp:
        """返回交易所开市时刻。"""
        day = session.value.date()
        return self._at(day, self._schedule(day).opening)

    def session_close(self, session: Timestamp) -> Timestamp:
        """返回当日实际收市时刻，含提前收市。"""
        day = session.value.date()
        return self._at(day, self._schedule(day).closing)

    def session_break_start(self, session: Timestamp) -> Timestamp | None:
        """返回当日午休起点；连续全天或半天的日程为空。"""
        day = session.value.date()
        minute = self._schedule(day).break_start
        return None if minute is None else self._at(day, minute)

    def session_break_end(self, session: Timestamp) -> Timestamp | None:
        """返回当日午休终点。"""
        day = session.value.date()
        minute = self._schedule(day).break_end
        return None if minute is None else self._at(day, minute)

    def is_open_on_minute(self, minute: datetime, *, ignore_breaks: bool = False) -> bool:
        """交易所按左闭右开判定 UTC 分钟，覆盖范围外抛错。"""
        utc = minute.replace(tzinfo=UTC) if minute.tzinfo is None else minute.astimezone(UTC)
        day = utc.date()
        index = self._index(day)
        if self._ordinals[index] != day.toordinal():
            return False
        schedule = self._schedule(day)
        position = utc.hour * 60 + utc.minute
        if (index == 0 and position < schedule.opening) or (
            index == len(self._ordinals) - 1 and position >= schedule.closing
        ):
            raise ValueError("calendar_unavailable")
        return schedule.opening <= position < schedule.closing and (
            ignore_breaks
            or schedule.break_start is None
            or schedule.break_end is None
            or not schedule.break_start <= position < schedule.break_end
        )
