"""仅供演练构建使用的只读行情与确定时钟，直接运行现有交易 tick。"""

import base64
from datetime import datetime

from app.activated_registry import RuleProvider
from app.catalog import from_rule, instrument
from app.engine import Engine
from app.instrument_registry import validate_rule
from app.instrument_rules import InstrumentRule
from app.marketdata import MarketDataClient, MarketDataError
from app.runtime_store import RuntimeStore
from app.worker import Worker


class Tape(MarketDataClient):
    def __init__(self):
        super().__init__()
        self.records = {}
        self.missing = set()

    def _load(self, url, ttl, *, retrieved_not_before=None):
        # 精确命中当前轮次供应商 URL，任何缺载荷均使整次对照失败。
        point = self.records.get(url)
        if point is None:
            self.missing.add(url)
            raise MarketDataError("replay_input_missing", "本轮缺少原始行情")
        at = datetime.fromisoformat(point["retrieved_at"])
        if at.utcoffset() is None or (
            retrieved_not_before and at < retrieved_not_before
        ):
            raise ValueError("取得时间不满足读取条件")
        if point.get("error"):
            raise MarketDataError(*point["error"])
        raw = base64.b64decode(point["body"], validate=True)
        if len(raw) > self.response_limit:
            raise ValueError("行情超过业务响应上限")
        return raw, at


class Replay:
    def __init__(self, store, configuration):
        self.store = store
        self.tape = Tape()
        self.at = None
        self.runtime = RuntimeStore(store)
        rules = tuple(
            validate_rule(InstrumentRule.model_validate(value))
            for value in configuration["rules"]
        )
        engine = Engine(
            store, self.tape, tuple(from_rule(rule) for rule in rules), clock=self.clock
        )
        engine.registry.rules = (*rules, *engine.registry.rules)
        engine.paused = frozenset(configuration["paused"])
        for symbol in engine.paused:
            instrument(symbol, engine.catalog)
        engine.provider = RuleProvider(engine.registry, self.tape)
        self.worker = Worker(engine, self.runtime, clock=self.clock)
        self.original_entries = {entry.id for entry in store.read().ledger}

    def clock(self):
        return self.at

    def tick(self, frame):
        now = datetime.fromisoformat(frame["at"])
        if now.utcoffset() is None or (self.at and now <= self.at):
            raise ValueError("每轮时钟必须带时区并递增")
        if any(
            datetime.fromisoformat(point["retrieved_at"]) > now
            for point in frame["records"].values()
        ):
            raise ValueError("时钟早于行情实际取得时刻")
        self.at = now
        self.tape.records = frame["records"]
        self.worker.tick()
        if self.tape.missing:
            raise ValueError("回放缺少实际请求的行情")
        state = self.store.read()
        entries = []
        ids = set()
        for row in state.ledger:
            if row.id in ids:
                raise ValueError("流水编号重复")
            ids.add(row.id)
            fields = row.model_dump(mode="json")
            if row.id not in self.original_entries:
                # 两端独立追加流水，各自生成 UUID。其余字段和追加次序逐项比较。
                del fields["id"]
            entries.append(fields)
        return {
            "orders": [o.model_dump(mode="json") for o in state.orders],
            "ledger": entries,
            "cash": {k: str(v) for k, v in state.cash.items()},
            "lots": [lot.model_dump(mode="json") for lot in state.lots],
            "checkpoint": self.runtime.trade().model_dump(mode="json"),
            "worker_status": self.worker.view.status,
        }
