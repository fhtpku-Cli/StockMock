import { useQuery } from "@tanstack/react-query";
import { marketSessionQuery } from "./marketSessionQuery";
import type { MarketSession as Session } from "./marketSessionSchema";
import { useOnline } from "./useOnline";

const phaseLabels = {
	supported: "交易时段内",
	before_open: "未开盘",
	break: "午间休市",
	unsupported_closing: "收盘竞价中，暂不能下单",
	after_hours: "今天的模拟交易已结束",
	non_session_day: "休市日",
	unknown: "市场时段暂不可用",
} as const;
const dateFormat = new Intl.DateTimeFormat("sv-SE", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});

export function MarketSessionFacts({ value }: { readonly value: Session }) {
	const next =
		value.next_period && dateFormat.format(new Date(value.next_period.start));
	const today = dateFormat.format(new Date(value.as_of)).slice(0, 10);
	const when =
		next &&
		(next.startsWith(today) ? `今天 ${next.slice(11, 16)}` : next.slice(0, 16));
	return (
		<p>
			<strong>{phaseLabels[value.phase]}</strong>
			{value.current_period
				? ` · 本段至 ${dateFormat.format(new Date(value.current_period.end)).slice(11, 16)}`
				: when
					? ` · ${when} ${value.phase === "break" ? "继续" : "开盘"}`
					: value.phase !== "unknown" && " · 暂时无法确认下次开盘时间"}
			{(value.current_period || when) && "（北京时间）"}
			{value.phase === "unsupported_closing" &&
				"。限价预挂仍须等待参考日实际收盘，并取得合格日线。"}
		</p>
	);
}

export function SessionTimes({ value }: { readonly value: Session }) {
	return (
		<p className="footnote">
			查询时间 {dateFormat.format(new Date(value.as_of))}（北京时间）
			{value.current_period &&
				` · 本段结束 ${dateFormat.format(new Date(value.current_period.end))}`}
			{value.next_period &&
				` · 下一交易时段 ${dateFormat.format(new Date(value.next_period.start))} 至 ${dateFormat.format(new Date(value.next_period.end))}`}
		</p>
	);
}

export function MarketSession({
	market,
	symbol,
	note,
}: {
	readonly market: string;
	readonly note: string;
	readonly symbol: string;
}) {
	const online = useOnline();
	const options = marketSessionQuery(market, symbol);
	const query = useQuery(options);
	const querying = query.isFetching || query.isPending;
	const value = online && !querying && query.isSuccess ? query.data : null;
	return (
		<section
			className="market-session"
			aria-label="交易时段"
			aria-busy={online && querying}
		>
			<div aria-live="polite">
				{!online ? (
					<p>市场时段暂不可用，请联网后重试。</p>
				) : query.isError ? (
					<p>市场时段暂不可用，请刷新重试。</p>
				) : querying ? (
					<p>正在查询市场时段…</p>
				) : (
					value && <MarketSessionFacts value={value} />
				)}
			</div>
			<details className="reading-note">
				<summary>数据说明</summary>
				{value && <SessionTimes value={value} />}
				{note && <p className="footnote">{note}</p>}
				<p className="footnote">
					成交量沿用行情方单位，未换算为股或份，只适合同一证券逐日比较。价格未复权，分红和送转可能导致跳空。标记为实际成交价，与日线收盘价不必重合。
				</p>
				<p className="footnote">
					页面打开时约每 30
					秒更新。交易时段按日历显示，临时休市和个股停牌可能未反映。
					{market === "HK"
						? "港股仅观察，暂不支持模拟交易。"
						: "限价单可预挂；市价模拟仅在支持时段受理，仍需通过证券资格、行情、资金等检查。"}
				</p>
			</details>
		</section>
	);
}
