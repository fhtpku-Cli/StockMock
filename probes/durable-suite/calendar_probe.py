"""将两种独立日历实现的原始交易日、边界和分钟查询结果按年返回给比较进程。"""

from datetime import UTC, date, datetime, time, timedelta


def year_rows(cal, year):
    first = max(date(year, 1, 1), cal.first_session.to_pydatetime().date())
    last = min(date(year, 12, 31), cal.last_session.to_pydatetime().date())
    rows = []
    for index in range((last - first).days + 1):
        day = first + timedelta(days=index)
        label = day.isoformat()
        if not cal.is_session(label):
            rows.append([label, int(cal.is_open_on_minute(datetime.combine(day, time(12), UTC)))])
            continue
        session = cal.date_to_session(label, direction="none")
        bounds = []
        observed = []
        for read in (cal.session_open, cal.session_break_start, cal.session_break_end, cal.session_close):
            stamp = read(session)
            moment = stamp.to_pydatetime() if stamp is not None else None
            if moment is None or moment.isoformat() == "NaT":
                bounds.append(None)
                continue
            bounds.append(moment.isoformat())
            for minutes in (-1, 0, 1):
                for ignore_breaks in (False, True):
                    try:
                        value = cal.is_open_on_minute(moment + timedelta(minutes=minutes), ignore_breaks=ignore_breaks)
                    except ValueError:
                        observed.append(None)
                    else:
                        observed.append(int(value))
        rows.append([label, bounds, observed])
    return rows
