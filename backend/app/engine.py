"""委托受理与事件时间撮合，行情获取在事务外执行。"""

import logging
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Protocol, final

from app.accounting import ACTIVE, FEE, execution_amount, money
from app.action_guard import check_actions
from app.activated_registry import ActivatedRegistry
from app.calendar import is_open, previous_segment_end, prior_session_close, prior_session_day, segment_start, window
from app.catalog import CATALOG, from_rule, instrument
from app.marketdata import Bar, FxRate, MarketDataError, Quote
from app.matching import advance, confirm_cutoff, valid_observation, validate_batch
from app.models import DomainError, Instrument, Order, OrderInput, Preview, State, StopLoss
from app.order_builder import OrderContext, build_order
from app.order_requests import check_expected_round, retry_order
from app.order_views import candidate_interval
from app.plans import check_sync_preview, order_snapshot, snapshot_request
from app.sql import Connection
from app.storage import Store


@dataclass(frozen=True, slots=True)
class PreviewContext:
    """预览计算实际使用的状态、报价及汇率，仅在进程内传递。"""

    preview: Preview
    state: State
    quote: Quote
    rate: FxRate | None


class Provider(Protocol):
    """行情边界；测试可替换实现而不能公开注入报价。"""

    def quote(self, symbol: str) -> Quote:
        """返回估值快照。"""
        ...

    def fx_rates(self) -> tuple[FxRate, ...]:
        """返回参考汇率。"""
        ...

    def intraday(self, symbol: str) -> tuple[Quote, ...]:
        """返回完整成交样本。"""
        ...

    def history(self, symbol: str, *, retrieved_not_before: datetime | None = None) -> tuple[Bar, ...]:
        """返回未复权日线。"""
        ...


@final
class Engine:
    """在持久事务内协调委托与市场事件。"""

    def __init__(
        self,
        store: Store,
        provider: Provider,
        catalog: tuple[Instrument, ...] = CATALOG,
        *,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        """保存依赖并初始化本实例的状态。"""
        self.clock = clock
        self.store = store
        self.provider = provider
        self.plan_provider: Provider = provider
        self.registry = ActivatedRegistry(store, catalog)
        self._catalog = catalog
        self.paused: frozenset[str] = frozenset()

    @property
    def catalog(self) -> tuple[Instrument, ...]:
        """基础规则优先，持久扩展补齐，人工暂停始终最后覆盖。"""
        merged = {item.symbol: item for item in self._catalog}
        for rule in self.registry.rules:
            _ = merged.setdefault(rule.symbol, from_rule(rule))
        return tuple(
            item.model_copy(update={"tradable": False, "restriction": "公司行动或规则待人工核对，已暂停交易"})
            if item.symbol in self.paused
            else item
            for item in merged.values()
        )

    @catalog.setter
    def catalog(self, value: tuple[Instrument, ...]) -> None:
        self._catalog = value
        self.registry.catalog = value

    def prepare(self, request: OrderInput, now: datetime) -> tuple[Quote, FxRate | None, Decimal | None]:
        """在写事务外获取委托所需的行情和参考汇率。"""
        check_expected_round(request, self.store.read().id)
        item = instrument(request.symbol, self.catalog)
        if not item.tradable:
            raise DomainError("observation_only", item.restriction)
        if request.order_type == "market" and not is_open(item, now):
            raise DomainError("market_closed", "市价模拟只在常规连续交易时段受理")
        samples = self.provider.intraday(item.symbol)
        if not samples:
            raise DomainError("quote_unavailable", "暂无完整的可成交分钟样本")
        quote = samples[-1]
        if (
            not quote.tradable
            or quote.symbol != item.symbol
            or quote.currency != item.currency
            or quote.price <= 0
            or quote.market_time > now
            or quote.interval_start is None
            or quote.volume is None
            or quote.volume <= 0
        ):
            raise DomainError("quote_unverified", "当前行情不能用于成交，请等待已核验样本")
        stale = is_open(item, now) and now - quote.market_time > timedelta(minutes=20)
        start = segment_start(item, now) if stale else None
        previous_end = previous_segment_end(item, now) if stale else None
        opening_limit = (
            request.order_type == "limit"
            and start is not None
            and previous_end is not None
            and now - start <= timedelta(minutes=20)
            and previous_end - timedelta(minutes=20) <= quote.market_time <= start
        )
        if stale and not opening_limit:
            raise DomainError("quote_stale", "行情超过容忍时效，暂停新订单")

        self.store.snapshot(
            lambda connection: check_actions(connection, self.store.load(connection).id, item, quote, now)
        )
        rate = self.optional_rate(item, request, now)
        reference = None
        if item.market == "CN":
            opening, _ = window(item, now)
            reference_day = prior_session_day(item, opening)
            reference_close = prior_session_close(item, opening)
            if now < reference_close:
                raise DomainError("reference_not_closed", "请等待参考交易日实际收盘后取得日线，再提交预挂委托")
            history = self.provider.history(item.symbol, retrieved_not_before=reference_close)
            checked_at = self.clock()
            previous = [b for b in history if b.day == reference_day]
            if not previous:
                raise DomainError("reference_unavailable", "缺少前一交易日未复权收盘价")
            bar = previous[-1]
            if (
                bar.symbol != item.symbol
                or bar.currency != item.currency
                or bar.source != "tencent-public"
                or not bar.close.is_finite()
                or bar.close <= 0
                or bar.retrieved_at.tzinfo is None
                or bar.retrieved_at.utcoffset() is None
                or not reference_close <= bar.retrieved_at <= checked_at
            ):
                raise DomainError("reference_unverified", "参考日线身份、价格或取得时间未通过校验，请等待有效收盘参考")
            reference = bar.close
        return quote, rate, reference

    def optional_rate(self, item: Instrument, request: OrderInput, now: datetime) -> FxRate | None:
        """外币可独立交易；仅发生兑换时才强制要求有效汇率。"""
        rate = None
        if item.currency != "CNY" and request.side == "buy":
            try:
                rate = next(
                    (r for r in self.provider.fx_rates() if r.currency == item.currency),
                    None,
                )
                if rate is not None and (now - rate.market_time > timedelta(days=5) or rate.market_time > now):
                    rate = None
            except MarketDataError:
                rate = None
        return rate

    def preview(self, request: OrderInput, now: datetime) -> Preview:
        """检查委托资源并返回预览，不改变账户。"""
        return self.preview_with_context(request, now).preview

    def preview_with_context(self, request: OrderInput, now: datetime) -> PreviewContext:
        """保留构建本笔委托所用的同批输入。"""

        def verify_plan(connection: Connection) -> None:
            state = self.store.load(connection)
            check_expected_round(request, state.id)
            _ = order_snapshot(connection, state, request)
            check_sync_preview(connection, state, request, now)

        self.store.snapshot(verify_plan)
        quote, rate, reference = self.prepare(request, now)
        state = self.store.read()
        order = build_order(
            instrument(request.symbol, self.catalog),
            state,
            request,
            OrderContext(quote, rate, now, reference),
        )
        conversion_rate = rate if order.reserved_cny > 0 else None
        fee = money(order.price_bound * order.quantity * FEE)
        warnings = ["模拟费用 0.05%；整笔成交；行情可能延迟；公司行动需人工核对"]
        stop_loss = None
        if order.side == "buy" and order.stop_price is not None:
            if order.stop_price < order.price_bound:
                difference = money((order.price_bound - order.stop_price) * order.quantity)
                stop_loss = StopLoss(amount=difference + fee + execution_amount(order.stop_price, order.quantity)[1])
            else:
                warnings.append("止损参考价不低于参考买价，暂不估算损失")
        if request.save_as_plan:
            sync_note = "提交后将同时创建进行中计划"
            if request.plan_review_date is not None:
                sync_note += f"，计划复盘日期 {request.plan_review_date.isoformat()}"
            warnings.append(sync_note)
            reached: list[str] = []
            if request.target_price is not None and quote.price >= request.target_price:
                reached.append("当前报价已达到目标价")
            if request.stop_price is not None and quote.price <= request.stop_price:
                reached.append("当前报价已达到止损参考价")
            if reached:
                warnings.extend(reached)
                warnings.extend(
                    (
                        "提交后，报价仍满足条件时会站内提醒。",
                        "只认 20 分钟内的交易时段报价：收盘后约 20 分钟内仍按收盘前报价判断，之后要等下次开市。",
                    )
                )
        preview = Preview(
            active_at=order.active_at,
            first_candidate_interval=candidate_interval(order, self.catalog),
            price_bound=order.price_bound,
            estimated_fee=fee,
            stop_loss=stop_loss,
            reserved_cny=order.reserved_cny,
            reserved_foreign=order.reserved_foreign,
            fx_rate=conversion_rate.cny_per_unit if conversion_rate else None,
            fx_source=conversion_rate.source if conversion_rate else None,
            fx_time=conversion_rate.market_time if conversion_rate else None,
            expires_at=order.expires_at,
            warnings=warnings,
        )
        return PreviewContext(preview, state, quote, rate)

    def place(self, request: OrderInput, now: datetime) -> Order:
        """以请求编号保证委托受理幂等。"""

        def check_retry(connection: Connection) -> str | Order:
            saved = retry_order(connection, request)
            if saved is not None:
                return saved
            round_id = self.store.load(connection).id
            check_expected_round(request, round_id)
            return round_id

        round_id = self.store.snapshot(check_retry)
        if isinstance(round_id, Order):
            return round_id
        quote, rate, reference = self.prepare(request, now)

        def save_order(connection: Connection) -> Order:
            saved = retry_order(connection, request)
            if saved is not None:
                return saved
            state = self.store.load(connection)
            if state.id != round_id:
                raise DomainError("round_changed", "练习轮次已变化，请刷新后重新操作")
            check_actions(connection, state.id, instrument(request.symbol, self.catalog), quote, now)
            order = build_order(
                instrument(request.symbol, self.catalog),
                state,
                request,
                OrderContext(quote, rate, now, reference),
            )
            if request.expected_expires_at is not None and request.expected_expires_at != order.expires_at:
                raise DomainError("validity_changed", "委托有效期已变化，请重新预览后提交", 409)
            linked = snapshot_request(connection, request, state, order)
            snapshot = order_snapshot(connection, state, linked)
            order = order.model_copy(
                update={"plan_id": linked.plan_id, "plan_version": linked.plan_version, "plan_snapshot": snapshot}
            )
            state.orders.append(order)
            self.store.save(connection, state)
            _ = connection.execute(
                "INSERT INTO requests VALUES(?,?,?)",
                (
                    request.request_id,
                    request.model_dump_json(),
                    order.model_dump_json(),
                ),
            )
            return order

        return self.store.atomic(save_order)

    def cancel(self, order_id: str, now: datetime) -> Order:
        """记录撤单截止，延迟确认前保持资源占用。"""

        def cancel_order(connection: Connection) -> Order:
            state = self.store.load(connection)
            for index, original in enumerate(state.orders):
                if original.id == order_id:
                    order = original
                    if order.status == "accepted":
                        waiting = now > order.active_at
                        order = order.model_copy(
                            update={
                                "cancel_at": now,
                                "status": "cancel_pending" if waiting else "cancelled",
                                "status_reason": "等待撤单截止前的延迟样本确认" if waiting else "预挂委托已撤销",
                            }
                        )
                        state.orders[index] = order
                        self.store.save(connection, state)
                    return order
            raise DomainError("order_missing", "委托不存在", 404)

        return self.store.atomic(cancel_order)

    def process(self, symbol: str, samples: tuple[Quote, ...], now: datetime, *, allow_timeout: bool = True) -> None:
        """按市场时间处理新增样本，结束状态不可回填。"""
        validate_batch(samples)
        samples = tuple(sample for sample in samples if valid_observation(sample, now))
        item = instrument(symbol, self.catalog)
        if not item.tradable:
            samples = ()

        def process_symbol(connection: Connection) -> None:
            state = self.store.load(connection)
            for index, original in enumerate(state.orders):
                if original.symbol != symbol or original.status not in ACTIVE:
                    continue
                order = original
                try:
                    for sample in sorted(samples, key=lambda quote: quote.market_time):
                        order = advance(state, order, item, sample, now)
                        if order.status not in ACTIVE:
                            break
                    if order.status in ACTIVE:
                        order = confirm_cutoff(order, item, now, allow_timeout=allow_timeout)
                except DomainError as error:
                    logging.getLogger(__name__).warning("成交校验失败 code=%s", error.code)
                    order = order.model_copy(
                        update={
                            "status": "terminated",
                            "status_reason": f"成交校验未通过（{error.code}），未成交并释放占用",
                            "confirmed_at": now,
                        }
                    )
                state.orders[index] = order
            self.store.save(connection, state)

        self.store.atomic(process_symbol)
