import { currencyName, marketName, quantityUnit } from "./analysis";
import { usePlanVisibility } from "./usePlanVisibility";
import { useQuery } from "@tanstack/react-query";
import { Alerts } from "./Alerts";
import { api, errorMessage, money, price, time } from "./api";
import { ChangeLine } from "./ChangeLine";
import { Episodes } from "./Episodes";
import {
	canVerifyOnBuy,
	tradingLabel,
	quoteNote,
	ruleText,
} from "./instrumentAdmission";
import { MarketSession } from "./MarketSession";
import { changeDisplay } from "./marketView";
import { Plans } from "./Plans";
import { PriceHistory } from "./PriceHistory";
import { SignedValue } from "./SignedValue";
import type { Instrument } from "./schema";
import { historySchema } from "./schema";
import { Badge, ErrorNotice, Loading, Modal } from "./ui";
import { useOnline } from "./useOnline";
import { useTradeReference } from "./useTradeReference";
import { useWatchlist } from "./useWatchlist";
export function Detail({
	instrument,
	onClose,
	onTrade,
	onLocateOrder,
}: {
	readonly instrument: Instrument;
	readonly onClose: () => void;
	readonly onTrade: (side: "buy" | "sell") => void;
	readonly onLocateOrder: (orderId: string) => void;
}) {
	const online = useOnline();
	const plans = usePlanVisibility();
	const unit = quantityUnit(instrument.kind);
	const { toggle, contains, pending } = useWatchlist();
	const { quote, portfolio } = useTradeReference(instrument.symbol);
	const position = portfolio.data?.positions.find(
		(p) => p.symbol === instrument.symbol,
	);
	const history = useQuery({
		queryKey: ["history", instrument.symbol],
		queryFn: () =>
			api(
				`instruments/${encodeURIComponent(instrument.symbol)}/history`,
				historySchema,
			),
	});
	const verifyOnBuy = canVerifyOnBuy(instrument);
	const tickSize = quote.data?.tick_size ?? instrument.tick_size;
	const change =
		quote.data && quote.data.change_status !== "market_disabled"
			? changeDisplay(quote.data, instrument.market, new Date())
			: null;
	return (
		<Modal title={instrument.name} onClose={onClose} wide>
			<div className="detail-meta">
				<span>
					{instrument.symbol} · {marketName(instrument.market)} ·{" "}
					{currencyName(instrument.currency)}
				</span>
				<Badge tone={instrument.tradable ? "good" : "warn"}>
					{tradingLabel(instrument)}
				</Badge>
			</div>
			{quote.isPending ? (
				<Loading />
			) : quote.isError ? (
				<ErrorNotice
					message={errorMessage(quote.error)}
					retry={() => void quote.refetch()}
				/>
			) : (
				<>
					{quote.data.is_stale && (
						<p className="notice">报价已过期，以下为上次报价。</p>
					)}
					<div
						className={
							quote.data.is_stale ? "quote-price stale" : "quote-price"
						}
					>
						{price(
							quote.data.price,
							quote.data.currency,
							tickSize ?? undefined,
						)}
					</div>
					{change && (
						<ChangeLine
							value={change}
							currency={quote.data.currency}
							tickSize={tickSize ?? undefined}
						/>
					)}
					<p className="footnote">
						报价时间 {time(quote.data.market_time)}（北京时间） · 第三方行情
					</p>
					{!instrument.tradable && (
						<p className="notice">
							{quoteNote(quote.data.message || instrument.restriction || "")}
						</p>
					)}
				</>
			)}
			<p className="detail-holding">
				我的持仓 ·{" "}
				{portfolio.isError
					? "暂不可用"
					: portfolio.isPending
						? "正在读取…"
						: position
							? `${position.quantity} ${unit} · 可卖 ${position.sellable}`
							: "暂无持仓"}
				{portfolio.isSuccess && position && (
					<>
						{" "}
						· 单位成本{" "}
						{price(
							position.average_cost,
							position.currency,
							instrument.currency === "USD"
								? undefined
								: (tickSize ?? undefined),
						)}{" "}
						· 浮动收益{" "}
						<SignedValue
							value={position.pnl}
							text={money(position.pnl, position.currency)}
						/>
					</>
				)}
			</p>
			<div className="button-row discovery-detail-actions">
				<button
					type="button"
					className="button"
					disabled={pending || !online}
					onClick={() => toggle.mutate(instrument)}
				>
					{contains(instrument.symbol) ? "移除自选" : "加入自选"}
				</button>
				<button
					type="button"
					className="button primary"
					disabled={
						!online ||
						(!instrument.tradable && !verifyOnBuy) ||
						(instrument.tradable && !quote.isSuccess)
					}
					onClick={() => onTrade("buy")}
				>
					模拟买入
				</button>
				<button
					type="button"
					className="button"
					disabled={!online || !instrument.tradable || !quote.isSuccess}
					onClick={() => onTrade("sell")}
				>
					模拟卖出
				</button>
			</div>
			<section className="detail-group">
				<div className="section-heading">
					<h3>历史收盘价</h3>
					<span className="muted">日线</span>
				</div>
				{history.isPending ? (
					<Loading />
				) : history.isError ? (
					<ErrorNotice
						message="历史价格与成交量暂不可用。"
						retry={() => void history.refetch()}
					/>
				) : (
					<PriceHistory
						key={instrument.symbol}
						symbol={instrument.symbol}
						name={instrument.name}
						market={instrument.market}
						currency={instrument.currency}
						tickSize={tickSize ?? null}
						rows={history.data}
					/>
				)}
				<MarketSession
					market={instrument.market}
					symbol={instrument.symbol}
					note={
						instrument.tradable && quote.data
							? quoteNote(quote.data.message)
							: ""
					}
				/>
			</section>
			{(plans.visible || plans.error) && (
				<details className="detail-group">
					<summary>计划与提示</summary>
					<Plans symbol={instrument.symbol} currency={instrument.currency} />
					<Alerts symbol={instrument.symbol} />
				</details>
			)}
			<details className="detail-group">
				<summary>持仓记录</summary>
				{position && (
					<p className="footnote">
						含费用的单位成本原值 {position.average_cost}{" "}
						{currencyName(position.currency)}
					</p>
				)}
				<Episodes
					tickSize={
						instrument.currency === "USD" ? undefined : (tickSize ?? undefined)
					}
					symbol={instrument.symbol}
					onLocateOrder={onLocateOrder}
				/>
			</details>
			<details className="detail-group">
				<summary>交易规则</summary>
				{instrument.tradable && (
					<p className="footnote">
						常规交易时段 · 当日有效 · 成交与撤单可能延迟
					</p>
				)}
				<dl className="summary-list">
					{instrument.min_buy_quantity != null &&
						instrument.quantity_step != null && (
							<div>
								<dt>买入数量规则</dt>
								<dd>
									{instrument.min_buy_quantity} {unit}起，每次递增{" "}
									{instrument.quantity_step} {unit}
								</dd>
							</div>
						)}
					<div>
						<dt>每手数量</dt>
						<dd>
							{instrument.lot_size === null
								? "待核验"
								: `${instrument.lot_size} ${unit}`}
						</dd>
					</div>
					<div>
						<dt>最小价位</dt>
						<dd>
							{tickSize === null
								? "待核验"
								: `${tickSize} ${currencyName(instrument.currency)}`}
							{instrument.tick_rule === "HK" ? "（随价格区间变化）" : ""}
						</dd>
					</div>
					<div>
						<dt>模拟费用</dt>
						<dd>
							{instrument.tradable
								? "买卖各 0.05%"
								: verifyOnBuy
									? "核验通过后买卖各 0.05%"
									: "仅观察，暂不适用"}
						</dd>
					</div>
				</dl>
				{instrument.rule_source && (
					<p className="footnote instrument-rule-source">
						{instrument.rule_source.startsWith("https://") && (
							<a href={instrument.rule_source} target="_blank" rel="noreferrer">
								查看证券规则来源
							</a>
						)}{" "}
						核对日期 {instrument.verified_on ?? "未注明"}
					</p>
				)}
				{instrument.restriction &&
					(!quote.isSuccess ||
						instrument.restriction !== quote.data.message) && (
						<p className="footnote">{ruleText(instrument.restriction)}</p>
					)}
			</details>
			{toggle.isError && <ErrorNotice message={errorMessage(toggle.error)} />}
		</Modal>
	);
}
