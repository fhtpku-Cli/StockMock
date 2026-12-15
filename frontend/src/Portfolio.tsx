import { currencyName, compareDecimal } from "./analysis";
import { ReviewEntry } from "./ReviewEntry";
import { ArrowRight } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { ActiveOrdersSummary } from "./ActiveOrdersSummary";
import { Alerts } from "./Alerts";
import { AssetHistory } from "./AssetHistory";
import { api, errorMessage, fullTime, money } from "./api";
import { BackgroundStatus } from "./BackgroundStatus";
import { Composition } from "./Composition";
import { marketToday } from "./marketView";
import { Positions } from "./Positions";
import { RecentEndings } from "./RecentEndings";
import { SignedValue } from "./SignedValue";
import { portfolioSchema } from "./schema";
import { ErrorNotice, Loading, Panel } from "./ui";
import type { SymbolError } from "./useInstrumentNavigation";
export function PortfolioView({
	onExplore,
	onReviews,
	onCash,
	onSymbol,
	onOrders,
	onLocateOrder,
	symbolError = null,
	onReviewOpen,
}: {
	readonly onReviews: () => void;
	readonly onExplore: () => void;
	readonly onCash: () => void;
	readonly onSymbol: (symbol: string) => void;
	readonly onOrders: () => void;
	readonly onLocateOrder: (orderId: string) => void;
	readonly symbolError?: SymbolError;
	readonly onReviewOpen?: () => void;
}) {
	const query = useQuery({
		queryKey: ["portfolio"],
		queryFn: ({ signal }) =>
			api("portfolio", portfolioSchema, undefined, { signal }),
		refetchInterval: 30000,
	});
	if (query.isPending) return <Loading />;
	if (!query.data)
		return (
			<ErrorNotice
				message={errorMessage(query.error)}
				retry={() => void query.refetch()}
			/>
		);
	const p = query.data;
	const cash = p.cash.filter(
		(c) =>
			c.currency === "CNY" ||
			[c.available, c.balance, c.reserved].some(
				(amount) => compareDecimal(amount, "0") !== 0,
			),
	);
	const daily =
		!query.isError &&
		p.total_assets_cny !== null &&
		p.daily_change &&
		fullTime(p.daily_change.since).slice(0, 10) ===
			marketToday("CN", new Date())
			? p.daily_change
			: null;
	const standard = "个人模拟账本；资金交收简化；公司行动需本人核对登记";
	const cny = p.cash.find((c) => c.currency === "CNY");
	return (
		<>
			{query.isError && (
				<ErrorNotice
					message={`资产刷新失败，当前显示最近成功读取的数据（北京时间 ${fullTime(new Date(query.dataUpdatedAt).toISOString())}）。${errorMessage(query.error)}`}
					retry={() => void query.refetch()}
				/>
			)}
			<section className="asset-hero">
				<div className="hero-top">
					<span className="eyebrow">
						总资产 <span>· 折合人民币</span>
					</span>
					<ReviewEntry roundId={p.round_id} open={onReviews} />
				</div>
				<div className="asset-value">{money(p.total_assets_cny)}</div>
				<div className="daily-change">
					<span>今日盈亏</span>
					{daily ? (
						<>
							<SignedValue
								value={daily.amount_cny}
								text={money(daily.amount_cny)}
							/>
							<SignedValue value={daily.percent} text={`${daily.percent}%`} />
							<small>北京时间 {fullTime(daily.since).slice(11)} 起</small>
						</>
					) : (
						<small>
							—{" "}
							{query.isError
								? "刷新失败"
								: p.total_assets_cny === null
									? "当前估值不完整"
									: "暂无今日完整起始估值"}
						</small>
					)}
				</div>
				<div className="hero-bottom">
					<span>
						本轮收益 <SignedValue value={p.pnl_cny} text={money(p.pnl_cny)} />
					</span>
					<span className="muted">初始本金 {money(p.initial_capital)}</span>
				</div>
				<dl className="hero-cash">
					<div>
						<dt>人民币可用资金</dt>
						<dd>{money(cny?.available ?? null)}</dd>
					</div>
					<div>
						<dt>人民币委托占用</dt>
						<dd>{money(cny?.reserved ?? null)}</dd>
					</div>
				</dl>
			</section>
			<details className="reading-note">
				<summary>估值与收益说明</summary>
				<p className="footnote">
					{p.valuation_status}
					。今日盈亏从今天的首次完整估值算起，涨跌幅以当时总资产为基数，包含汇率变化和费用。各市场均按北京时间跨日。本轮收益从初始本金算起。
				</p>
				{p.warnings.includes(standard) && (
					<p className="footnote">
						模拟账户简化了资金交收，分红和拆股需自行核对登记。
					</p>
				)}
			</details>
			{p.warnings
				.filter((w) => w !== standard)
				.map((w) => (
					<div className="notice" key={w}>
						{w}
					</div>
				))}
			<Positions
				positions={p.positions}
				onSymbol={onSymbol}
				symbolError={symbolError}
				onExplore={onExplore}
			/>
			<ActiveOrdersSummary value={p.active_orders} onOrders={onOrders} />
			<RecentEndings
				key={p.round_id}
				roundId={p.round_id}
				onLocate={onLocateOrder}
			/>
			<div className="stack">
				<Alerts
					onSymbol={onSymbol}
					symbolError={symbolError}
					{...(onReviewOpen && { onReviewOpen })}
					compact
				/>
				{p.composition && (
					<Composition positions={p.positions} value={p.composition} />
				)}
				<div className="dashboard-grid">
					<AssetHistory />
					<Panel
						title="现金账户"
						action={
							<button type="button" className="text-button" onClick={onCash}>
								明细与换汇 <ArrowRight />
							</button>
						}
					>
						<div className="cash-list">
							{cash.map((c) => (
								<div className="cash-row" key={c.currency}>
									<span className="currency-icon">
										{c.currency === "CNY"
											? "¥"
											: c.currency === "USD"
												? "$"
												: "HK"}
									</span>
									<div>
										<strong>{currencyName(c.currency)}</strong>
										<small>可用</small>
									</div>
									<b>{money(c.available, c.currency)}</b>
								</div>
							))}
							{cash.length < p.cash.length && (
								<small className="muted">其他币种余额为 0</small>
							)}
						</div>
						<p className="footnote">
							外币买入时可自动换汇，卖出所得留在对应币种账户。每笔成交收取 0.05%
							模拟费用。
						</p>
					</Panel>
				</div>
				<BackgroundStatus />
			</div>
		</>
	);
}
