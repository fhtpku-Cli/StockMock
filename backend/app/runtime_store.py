"""专供云端实例恢复的运行状态，不随业务账本导出。"""

from datetime import datetime, timedelta
from hashlib import sha256
from typing import Final, Literal, final

from pydantic import Field

from app.models import Model
from app.sql import Connection
from app.storage import Store, read_rows

SESSION_LIFETIME: Final = timedelta(hours=12)
LOGIN_WINDOW: Final = timedelta(minutes=5)


class TradeCheckpoint(Model):
    """最近轮询开始时间及仍在连续失败的证券。"""

    last_tick: datetime | None = None
    failed_since: dict[str, datetime] = Field(default_factory=dict)


def _initialize(connection: Connection) -> None:
    _ = connection.execute("CREATE TABLE IF NOT EXISTS runtime_state(name TEXT PRIMARY KEY,value TEXT NOT NULL)")
    _ = connection.execute("CREATE TABLE IF NOT EXISTS runtime_sessions(token TEXT PRIMARY KEY,expires REAL NOT NULL)")
    _ = connection.execute("CREATE TABLE IF NOT EXISTS runtime_attempts(host TEXT NOT NULL,at REAL NOT NULL)")
    _ = connection.execute("CREATE INDEX IF NOT EXISTS runtime_attempt_host ON runtime_attempts(host,at)")


def _digest(value: str) -> str:
    return sha256(value.encode()).hexdigest()


@final
class RuntimeStore:
    """与交易账本共用事务驱动，运行数据按用途独立建表。"""

    def __init__(self, store: Store) -> None:
        """仅在启用持久运行状态时初始化运行表。"""
        self.store = store
        store.atomic(_initialize)

    def _get(self, name: str) -> str | None:
        rows = self.store.snapshot(lambda c: read_rows(c, "SELECT value FROM runtime_state WHERE name=?", (name,)))
        return rows[0][0] if rows else None

    def _set(self, name: str, value: str) -> None:
        _ = self.store.atomic(
            lambda c: c.execute(
                "INSERT INTO runtime_state VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
                (name, value),
            ).fetchall()
        )

    def trade(self) -> TradeCheckpoint:
        """恢复失败计时和上一轮执行时间。"""
        value = self._get("trade")
        return TradeCheckpoint.model_validate_json(value) if value is not None else TradeCheckpoint()

    def save_trade(self, last_tick: datetime, failures: dict[str, datetime]) -> None:
        """保存失败计时，进程在证券之间退出仍可重放。"""
        self._set("trade", TradeCheckpoint(last_tick=last_tick, failed_since=failures).model_dump_json())

    def plan_cursor(self) -> int:
        """取得下次计划轮询起点。"""
        return int(self._get("plan_cursor") or "0")

    def save_plan_cursor(self, cursor: int) -> None:
        """本批计划完成后推进轮询起点。"""
        self._set("plan_cursor", str(cursor))

    def login(self, host: str, now: datetime, limit: int, token: str | None) -> Literal["ok", "limited", "invalid"]:
        """在一次事务内限流并登记会话，失败次数先提交再返回。"""
        host_key = _digest(host)

        def record(c: Connection) -> Literal["ok", "limited", "invalid"]:
            _ = c.execute("DELETE FROM runtime_attempts WHERE at<=?", ((now - LOGIN_WINDOW).timestamp(),))
            _ = c.execute("DELETE FROM runtime_sessions WHERE expires<=?", (now.timestamp(),))
            limited = c.execute(
                "SELECT 1 FROM runtime_attempts WHERE host=? LIMIT 1 OFFSET ?", (host_key, limit - 1)
            ).fetchone()
            if limited is not None:
                return "limited"
            if token is None:
                _ = c.execute("INSERT INTO runtime_attempts VALUES(?,?)", (host_key, now.timestamp()))
                return "invalid"
            _ = c.execute("DELETE FROM runtime_attempts WHERE host=?", (host_key,))
            _ = c.execute(
                "INSERT INTO runtime_sessions VALUES(?,?)", (_digest(token), (now + SESSION_LIFETIME).timestamp())
            )
            return "ok"

        return self.store.atomic(record)

    def valid(self, token: str, now: datetime) -> bool:
        """比较令牌摘要和绝对到期时间。"""
        return self.store.snapshot(
            lambda c: (
                c.execute(
                    "SELECT 1 FROM runtime_sessions WHERE token=? AND expires>?", (_digest(token), now.timestamp())
                ).fetchone()
                is not None
            )
        )

    def revoke(self, token: str) -> None:
        """退出后所有实例立即拒绝该会话。"""
        _ = self.store.atomic(
            lambda c: c.execute("DELETE FROM runtime_sessions WHERE token=?", (_digest(token),)).fetchall()
        )
