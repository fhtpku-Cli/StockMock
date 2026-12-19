import type { z } from "zod";
import { currencyName, marketName, percent, type Position } from "./analysis";
import { money, time } from "./api";
import type { compositionSchema } from "./schema";
import { Panel } from "./ui";
export function Composition({
	value,
	positions,
}: {
	readonly positions?: readonly Position[];
	readonly value: z.infer<typeof compositionSchema>;
}) {
	const pairs = new Map(positions?.map((p) => [p.market, p.currency]));
	const equivalent =
		positions?.every((p) => pairs.get(p.market) === p.currency) &&
		new Set(pairs.values()).size === pairs.size &&
		pairs.size === value.by_market.length &&
		pairs.size === value.by_currency.length &&
		value.by_market.every((row) =>
			value.by_currency.some(
				(other) =>
					other.key === pairs.get(row.key) &&
					other.value_cny === row.value_cny &&
					other.weight_percent === row.weight_percent,
			),
		);
	return (
		<Panel title="资产构成 · 折合人民币" className="composition">
			<p className="composition-share">
				<span>持仓 {percent(value.positions_percent)}</span>
				<span>现金 {percent(value.cash_percent)}</span>
				{(value.receivables_cny === null ||
					Number(value.receivables_cny) !== 0) && (
					<span>
						应收股息 {money(value.receivables_cny)} ·{" "}
						{percent(value.receivables_percent)}（到账前不可用）
					</span>
				)}
			</p>
			<div className="analysis-groups">
				{[
					{ title: "按上市市场看持仓", rows: value.by_market, market: true },
					{ title: "按交易币种看持仓", rows: value.by_currency, market: false },
				]
					.filter((group) => group.market || !equivalent)
					.map((group) => (
						<div key={group.title}>
							<h3>{group.title}</h3>
							{group.rows.length ? (
								<dl className="summary-list">
									{group.rows.map((row) => (
										<div key={row.key}>
											<dt>
												{group.market
													? marketName(row.key)
													: currencyName(row.key)}
											</dt>
											<dd>
												{money(row.value_cny)}
												<small>占总资产 {percent(row.weight_percent)}</small>
											</dd>
										</div>
									))}
								</dl>
							) : (
								<p className="footnote">暂无持仓。</p>
							)}
						</div>
					))}
			</div>
			<p className="footnote">
				{!equivalent && "市场与币种分组不能相加。"}分组不代表 ETF
				底层经济敞口。所有占比均以完整账户总资产为分母，筛选不改变分母。
			</p>
			{value.issues.map((issue) => (
				<p className="notice" key={issue}>
					{issue}
				</p>
			))}
			<details>
				<summary>查看本次估值时间</summary>
				{Object.entries(value.price_times).map(([symbol, at]) => (
					<p className="footnote" key={symbol}>
						{symbol} · {time(at)}（北京时间）
					</p>
				))}
			</details>
		</Panel>
	);
}
