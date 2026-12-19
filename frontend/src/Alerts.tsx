import { usePlanCount } from "./usePlanVisibility";
import { useSecurityPrice } from "./InstrumentCatalog";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";
import { api, errorMessage, time, sourceName } from "./api";
import { CsvDownload } from "./CsvDownload";
import { Pagination } from "./Pagination";
import { alertPageSchema, alertSchema } from "./planSchema";
import { ReviewModal } from "./ReviewDetail";
import { Badge, ErrorNotice, Loading, Panel } from "./ui";
import type { SymbolError } from "./useInstrumentNavigation";
import { useOnline } from "./useOnline";

export function Alerts({
	symbol,
	roundId,
	onSymbol,
	compact = false,
	symbolError = null,
	onReviewOpen,
}: {
	readonly compact?: boolean;
	readonly symbol?: string;
	readonly roundId?: string;
	readonly onSymbol?: (symbol: string) => void;
	readonly symbolError?: SymbolError;
	readonly onReviewOpen?: () => void;
}) {
	const plans = usePlanCount(compact);
	const [selectedAlert, setSelectedAlert] = useState<z.infer<
		typeof alertSchema
	> | null>(null);
	const [unreadOnly, setUnreadOnly] = useState(!roundId);
	const online = useOnline();
	const priceFor = useSecurityPrice();
	const client = useQueryClient();
	const params = new URLSearchParams({ unread_only: String(unreadOnly) });
	if (symbol) params.set("symbol", symbol);
	if (roundId) params.set("round_id", roundId);
	const query = useInfiniteQuery({
		queryKey: [
			"alerts",
			symbol ?? "all",
			roundId ?? "current",
			unreadOnly,
			compact,
		],
		initialPageParam: 0,
		queryFn: ({ pageParam }) =>
			api(
				`alerts?${params}&offset=${pageParam}&limit=${compact ? 5 : 10}`,
				alertPageSchema,
			),
		getNextPageParam: (last) =>
			last.offset + last.items.length < last.total
				? last.offset + last.items.length
				: undefined,
		refetchInterval: roundId ? false : 30_000,
	});
	const read = useMutation({
		mutationFn: (id: string) =>
			api(`alerts/${encodeURIComponent(id)}/read`, alertSchema, {}),
		onSuccess: () => client.invalidateQueries({ queryKey: ["alerts"] }),
	});
	const items = query.data?.pages.flatMap((page) => page.items) ?? [];
	if (
		compact &&
		unreadOnly &&
		query.isSuccess &&
		query.data.pages[0]?.unread_count === 0 &&
		!read.isError &&
		!selectedAlert
	)
		return plans.data?.total === 0 && !plans.isError ? null : (
			<section className="panel alerts-empty">
				<div className="section-heading">
					<h2>计划提示 · 0 条未读</h2>
					<button
						type="button"
						className="text-button"
						onClick={() => setUnreadOnly(false)}
					>
						全部提示
					</button>
				</div>
			</section>
		);
	return (
		<Panel
			title={roundId ? "历史站内提示" : "计划提示"}
			className="alerts-panel"
			action={<Badge>{query.data?.pages[0]?.unread_count ?? "—"} 条未读</Badge>}
		>
			{items.length > 0 && (
				<CsvDownload
					path={`alerts/export.csv${roundId ? `?round_id=${encodeURIComponent(roundId)}` : ""}`}
					name="alerts.csv"
				>
					导出提示
				</CsvDownload>
			)}
			<fieldset className="segmented alert-filter" aria-label="筛选计划提示">
				<button
					type="button"
					aria-pressed={unreadOnly}
					onClick={() => setUnreadOnly(true)}
				>
					未读
				</button>
				<button
					type="button"
					aria-pressed={!unreadOnly}
					onClick={() => setUnreadOnly(false)}
				>
					全部提示
				</button>
			</fieldset>
			{query.isPending ? (
				<Loading />
			) : (
				query.isError && (
					<ErrorNotice
						message={errorMessage(query.error)}
						retry={() => void query.refetch()}
					/>
				)
			)}
			{read.isError && <ErrorNotice message={errorMessage(read.error)} />}
			{query.isSuccess && items.length === 0 && (
				<p className="footnote">
					{unreadOnly ? "暂无未读提示。" : "尚无提示记录。"}
				</p>
			)}
			<div className="alert-list">
				{items.map((item) => (
					<article key={item.id}>
						<div className="plan-heading">
							{onSymbol ? (
								<button
									type="button"
									className="symbol-link"
									onClick={() => onSymbol(item.symbol)}
								>
									{item.symbol}
								</button>
							) : (
								<strong>{item.symbol}</strong>
							)}
							<Badge tone={item.read_at ? "neutral" : "warn"}>
								{item.read_at ? "已读" : "未读"}
							</Badge>
						</div>
						<p>{item.message}</p>
						{symbolError?.symbol === item.symbol && onSymbol && (
							<ErrorNotice
								message={symbolError.message}
								retry={() => onSymbol(item.symbol)}
							/>
						)}
						{item.market_time && (
							<p className="footnote">
								当时报价 {priceFor(item.symbol, item.price)} · 市场时间{" "}
								{time(item.market_time)}（北京时间） · {sourceName(item.source)}
							</p>
						)}
						<p className="footnote">
							记录于 {time(item.created_at)}（北京时间） · 不会自动买卖或撤单
						</p>
						<div className="button-row">
							<button
								type="button"
								className="button small"
								onClick={() => {
									onReviewOpen?.();
									setSelectedAlert(item);
								}}
							>
								查看相关计划/复盘
							</button>
							{!roundId && !item.read_at && (
								<button
									type="button"
									className="button small"
									disabled={!online || read.isPending}
									onClick={() => read.mutate(item.id)}
								>
									确认已读
								</button>
							)}
						</div>
					</article>
				))}
			</div>
			{query.data && items.length > 0 && (
				<Pagination
					count={items.length}
					total={query.data.pages[0]?.total ?? 0}
					pending={query.isFetchingNextPage}
					more={query.hasNextPage}
					onMore={() => void query.fetchNextPage()}
				/>
			)}
			{selectedAlert && (
				<ReviewModal
					target={{
						roundId: selectedAlert.round_id,
						subjectType: "plan",
						subjectId: selectedAlert.plan_id,
					}}
					alert={selectedAlert}
					onClose={() => setSelectedAlert(null)}
				/>
			)}
		</Panel>
	);
}
