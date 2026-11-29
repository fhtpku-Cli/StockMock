"""将本机锁定交易所库与真实 workerd 按年逐项核对。"""

import argparse
import json
from pathlib import Path
from urllib.request import Request, urlopen

from calendar_probe import year_rows
from tools.generate_calendars import EXCHANGES, build, source


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("record", type=Path)
    parser.add_argument("--port", type=int, default=19465)
    args = parser.parse_args()
    results = {}
    for market in EXCHANGES:
        oracle = source(market)
        start, end = oracle.first_session.to_pydatetime().year, oracle.last_session.to_pydatetime().year
        days = sessions = minutes = 0
        for year in range(start, end + 1):
            expected = year_rows(oracle, year)
            with urlopen(f"http://127.0.0.1:{args.port}/calendar/{market}/{year}", timeout=45) as response:
                actual = json.load(response)
            assert expected == actual, (market, year)
            days += len(actual)
            sessions += sum(len(row) == 3 for row in actual)
            minutes += sum(len(row[2]) if len(row) == 3 else 1 for row in actual)
        results[market] = dict(years=[start, end], days=days, sessions=sessions, minute_checks=minutes)
        if market in {"HK", "US"}:
            from unittest.mock import patch
            import exchange_calendars
            from exchange_calendars import exchange_calendar

            future = exchange_calendars.get_calendar(EXCHANGES[market], end="2028-12-29").last_session
            with patch.object(exchange_calendar, "GLOBAL_DEFAULT_END", future):
                table = build(market)
            payload = {**table._asdict(), "first": str(table.first)}
            with urlopen(
                Request(f"http://127.0.0.1:{args.port}/future-calendar", data=json.dumps(payload).encode()), timeout=45
            ) as res:
                checked = json.load(res)
            assert checked == ["2028-12-29", "2028-12-29"]
            results[market]["future_rebuild"] = checked[0]
        args.record.write_text(json.dumps(results, indent=2))
        print(market, results[market], flush=True)


if __name__ == "__main__":
    main()
