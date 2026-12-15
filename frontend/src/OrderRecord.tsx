import { quantityUnit } from "./analysis";
import type { ReactNode } from "react";
import { fullTime, money, orderReason, time } from "./api";
import {
	SecurityName,
	useCatalog,
	useSecurityPrice,
} from "./InstrumentCatalog";
import { FillObservationDetails } from "./FillObservationDetails";
import { OrderDetails } from "./OrderDetails";
import type { Order } from "./schema";
import { Badge } from "./ui";

export const orderGroup = {
	accepted: "active",
	cancel_pending: "active",
	filled: "filled",
	cancelled: "unfilled",
	expired: "unfilled",
	terminated: "unfilled",
} as const satisfies Record<Order["status"], string>;

const statuses = {
	accepted: "等待成交",
	cancel_pending: "撤单确认中",
	filled: "已成交",
	cancelled: "已撤单",
	expired: "已过期",
	terminated: "已终止",
} as const;
export function OrderRecord({
	order: o,
	actions,
	expanded = false,
	showCommonRule = true,
	located = false,
}: {
	readonly order: Order;
	readonly actions?: ReactNode;
	readonly expanded?: boolean;
	readonly showCommonRule?: boolean;
	/** 从资产页定位到这一笔时短暂高亮，并可接收焦点。 */
	readonly located?: boolean;
}) {
	const priceFor = useSecurityPrice();
	const kind = useCatalog().get(o.symbol)?.kind;
	const reason = orderReason(o.status_reason, o.filled_at);
	const zone = showCommonRule ? "（北京时间）" : "";
	const waiting =
		o.status === "accepted" || o.status === "cancel_pending" ? o.waiting : null;
	return (
		<article
			className={located ? "order-row located" : "order-row"}
			data-order-id={o.id}
			{...(located && { tabIndex: -1, "aria-current": "true" as const })}
		>
			<div className="order-top">
				<div>
					<strong>
						<SecurityName symbol={o.symbol} />
					</strong>
					<span className={`order-direction ${o.side}`}>
						{o.side === "buy" ? "买入" : "卖出"} {o.quantity}{" "}
						{kind ? quantityUnit(kind) : "股 / 份"}
					</span>
				</div>
				<Badge
					tone={
						o.status === "filled"
							? "good"
							: o.status === "accepted" || o.status === "cancel_pending"
								? "warn"
								: "neutral"
					}
				>
					{statuses[o.status]}
				</Badge>
			</div>
			<div className="order-details">
				<span>
					{o.order_type === "limit" ? "限价" : "市价模拟"}{" "}
					{priceFor(o.symbol, o.limit_price ?? o.price_bound, o.currency)}
				</span>
				<span>
					提交 {time(o.created_at)}
					{zone}
				</span>
				{o.status === "filled" && (
					<span>
						成交时间 {o.filled_at ? time(o.filled_at) + zone : "未记录"}
					</span>
				)}
				{o.fill_price && (
					<span>成交 {priceFor(o.symbol, o.fill_price, o.currency)}</span>
				)}
				{(orderGroup[o.status] !== "unfilled" || o.fee !== null) && (
					<span>
						费用{" "}
						{o.fee !== null
							? money(o.fee, o.currency)
							: o.status === "filled"
								? "历史值未记录"
								: "尚未成交"}
					</span>
				)}
			</div>
			{(waiting?.message || reason) && (
				<p className="footnote">{waiting?.message ?? reason}</p>
			)}
			{waiting?.checked_through && (
				<p className="footnote">
					本系统已处理至 {fullTime(waiting.checked_through)}
					{zone}，不代表市场全部成交。
				</p>
			)}
			{o.status === "filled" && !o.fill_observation && (
				<FillObservationDetails observation={o.fill_observation} />
			)}
			<details open={expanded || undefined}>
				<summary>时间与交易计划</summary>
				<OrderDetails order={o} showCommonRule={showCommonRule} />
			</details>
			{actions && <div className="order-actions">{actions}</div>}
		</article>
	);
}
export function LinkedTrade({
	order,
	linked,
}: {
	readonly order: Order | undefined;
	readonly linked: boolean;
}) {
	if (!linked) return null;
	if (!order)
		return (
			<p className="footnote">
				关联委托暂未加载或不在当前展示范围内，原计划与成交详情未知。
			</p>
		);
	return (
		<details>
			<summary>原计划与实际交易 · {order.symbol}</summary>
			<OrderRecord order={order} expanded />
		</details>
	);
}
