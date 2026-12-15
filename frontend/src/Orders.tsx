import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { api, errorMessage } from "./api";
import { CsvDownload } from "./CsvDownload";
import { fillObservationNotice } from "./FillObservationDetails";
import { OrderRecord } from "./OrderRecord";
import { clearPendingOrder, planCreatedWithOrder } from "./pendingOrder";
import {
	initialRecordFilter,
	RecordFilters,
	recordMatches,
} from "./RecordFilters";
import { canReorder } from "./ReorderTrade";
import { OrderReviewModal } from "./ReviewDetail";
import { type Order, orderSchema } from "./schema";
import { Empty, ErrorNotice, Loading, Modal, Panel } from "./ui";
import { useOnline } from "./useOnline";
export const CANCEL_CONFIRM =
	"撤单申请提交后不能撤回；委托生效后，系统要等撤单前的延迟数据确认，期间仍可能成交。";
export const LOCATE_MISSING = "已结束，可在委托记录中按创建日期查找。";
const LOCATE_HIGHLIGHT_MS = 4000;
export function Orders({
	receipt,
	locate,
	onReorder,
	initialFilter,
}: {
	readonly receipt?: Order;
	/** 只定位并高亮这一笔委托；不显示回执，也不清除待确认记录。 */
	readonly locate?: string;
	readonly onReorder: (order: Order) => void;
	readonly initialFilter: "all" | "active";
}) {
	const online = useOnline();
	const receiptRef = useRef<HTMLParagraphElement>(null);
	const [receiptStorageError, setReceiptStorageError] = useState<string | null>(
		null,
	);
	useEffect(() => {
		if (!receipt || !receiptRef.current) return;
		receiptRef.current.scrollIntoView({ block: "nearest" });
		try {
			clearPendingOrder(receipt.request_id);
			setReceiptStorageError(null);
		} catch (error) {
			setReceiptStorageError(errorMessage(error));
		}
	}, [receipt]);
	const [reviewOrder, setReviewOrder] = useState<Order | null>(null);
	const [cancelOrder, setCancelOrder] = useState<Order | null>(null);
	const [recordFilter, setRecordFilter] = useState(initialRecordFilter);
	const [filter, setFilter] = useState<string>(initialFilter);
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["orders"],
		queryFn: ({ signal }) =>
			api("orders", z.array(orderSchema), undefined, { signal }),
		refetchInterval: 15000,
		refetchOnMount: "always",
	});
	const cancel = useMutation({
		mutationFn: (id: string) =>
			api(`orders/${encodeURIComponent(id)}/cancel`, orderSchema, {}),
		onSuccess: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: ["orders"] }),
				client.invalidateQueries({ queryKey: ["portfolio"] }),
			]);
		},
	});
	const listRef = useRef<HTMLDivElement>(null);
	const [located, setLocated] = useState<string | null>(null);
	const [locateMissing, setLocateMissing] = useState(false);
	const locateDone = useRef(false);
	useEffect(() => {
		if (!locate || locateDone.current || !query.data) return;
		if (query.data.some((o) => o.id === locate)) {
			// 新进入委托页时筛选已重置为全部，全量列表中一定可见。
			locateDone.current = true;
			setLocated(locate);
		} else if (!query.isFetching && !query.isError) {
			// 缓存与最新读取都没有这一笔，才提示按创建日期查找；读取失败时不误报。
			locateDone.current = true;
			setLocateMissing(true);
		}
	}, [locate, query.data, query.isFetching, query.isError]);
	useEffect(() => {
		if (!located) return;
		const row = listRef.current?.querySelector<HTMLElement>(
			`[data-order-id="${CSS.escape(located)}"]`,
		);
		row?.scrollIntoView({ block: "center" });
		row?.focus({ preventScroll: true });
		const timer = setTimeout(() => setLocated(null), LOCATE_HIGHLIGHT_MS);
		return () => clearTimeout(timer);
	}, [located]);
	const orders = query.data?.filter(
		(o) =>
			recordMatches(o.created_at, o.currency, recordFilter) &&
			(filter === "all" ||
				(filter === "active"
					? o.status === "accepted" || o.status === "cancel_pending"
					: o.status === filter)),
	);
	return (
		<div className="stack">
			{receipt && (
				<p role="status" className="trade-receipt" ref={receiptRef}>
					已收到 {receipt.symbol} 的{receipt.side === "buy" ? "买入" : "卖出"}
					委托 · {receipt.quantity} 股 / 份 · 编号 {receipt.id.slice(0, 8)}。
					{planCreatedWithOrder(receipt) &&
						`已同时创建 ${receipt.symbol} 的进行中计划。`}
					最新状态见委托记录。
				</p>
			)}
			{receiptStorageError && <ErrorNotice message={receiptStorageError} />}
			{locateMissing && (
				<p role="status" className="notice">
					{LOCATE_MISSING}
				</p>
			)}

			<Panel title="委托记录">
				<details className="reading-note">
					<summary>
						筛选与导出
						{(recordFilter.from ||
							recordFilter.to ||
							recordFilter.market !== "all") &&
							"（已筛选）"}
					</summary>
					<RecordFilters value={recordFilter} onChange={setRecordFilter} />
					<CsvDownload path="export.csv" name="ledger.csv">
						导出流水
					</CsvDownload>
				</details>
				<details className="reading-note">
					<summary>成交与撤单规则</summary>
					<p className="footnote">
						按有效行情整笔成交，不模拟盘口排队。{fillObservationNotice}
						回执可能延迟，撤单确认前仍占用资金或持仓。
					</p>
				</details>
				<fieldset className="segmented" aria-label="筛选委托">
					{[
						{ id: "all", label: "全部" },
						{ id: "active", label: "进行中" },
						{ id: "filled", label: "已成交" },
						{ id: "cancelled", label: "已撤单" },
					].map((f) => (
						<button
							type="button"
							key={f.id}
							aria-pressed={filter === f.id}
							onClick={() => setFilter(f.id)}
						>
							{f.label}
						</button>
					))}
				</fieldset>
				{cancel.isError && <ErrorNotice message={errorMessage(cancel.error)} />}{" "}
				{query.isPending ? (
					<Loading />
				) : query.isError ? (
					<ErrorNotice
						message={errorMessage(query.error)}
						retry={() => void query.refetch()}
					/>
				) : orders?.length === 0 ? (
					<Empty
						title={
							query.data?.length === 0 ? "还没有委托记录" : "当前筛选下没有委托"
						}
					>
						{query.data?.length === 0 ? (
							"做好判断后，从标的详情提交第一笔模拟委托。"
						) : (
							<>
								<span>可调整日期、市场或委托状态筛选，查看其他委托。</span>
								<button
									type="button"
									className="text-button"
									onClick={() => {
										setRecordFilter(initialRecordFilter);
										setFilter("all");
									}}
								>
									清除全部筛选
								</button>
							</>
						)}
					</Empty>
				) : (
					<div className="order-list" ref={listRef}>
						<p className="footnote">以下均为北京时间</p>
						{orders?.map((o) => (
							<OrderRecord
								key={o.id}
								order={o}
								located={o.id === located}
								showCommonRule={false}
								actions={
									<>
										<button
											type="button"
											className="text-button"
											onClick={() => setReviewOrder(o)}
										>
											写复盘
										</button>
										{canReorder(o) && (
											<button
												type="button"
												className="button small"
												disabled={!online}
												onClick={() => onReorder(o)}
											>
												按原参数再下单
											</button>
										)}
										{o.status === "accepted" && (
											<button
												type="button"
												className="button small"
												disabled={!online || cancel.isPending}
												onClick={() => setCancelOrder(o)}
											>
												{cancel.isPending ? "处理中…" : "申请撤单"}
											</button>
										)}
									</>
								}
							/>
						))}
					</div>
				)}
			</Panel>
			{reviewOrder && (
				<OrderReviewModal
					order={reviewOrder}
					onClose={() => setReviewOrder(null)}
				/>
			)}
			{cancelOrder && (
				<Modal title="确认申请撤单" onClose={() => setCancelOrder(null)}>
					<p>
						{cancelOrder.symbol} ·{" "}
						{cancelOrder.side === "buy" ? "买入" : "卖出"}{" "}
						{cancelOrder.quantity} 股 / 份 · 编号 {cancelOrder.id.slice(0, 8)}
					</p>
					<p className="notice">{CANCEL_CONFIRM}</p>
					<div className="button-row">
						<button
							type="button"
							className="button"
							onClick={() => setCancelOrder(null)}
						>
							保留委托
						</button>
						<button
							type="button"
							className="button danger"
							disabled={
								!online ||
								cancel.isPending ||
								!query.data?.some(
									(order) =>
										order.id === cancelOrder.id && order.status === "accepted",
								)
							}
							onClick={() => {
								cancel.mutate(cancelOrder.id);
								setCancelOrder(null);
							}}
						>
							确认申请撤单
						</button>
					</div>
				</Modal>
			)}
		</div>
	);
}
