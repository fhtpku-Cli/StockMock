import { marketName } from "./analysis";
import { useId } from "react";
import type { HistoryRow } from "./schema";

export function VolumeHistory({
	rows,
	market,
	formatPrice,
	selected,
	onSelect,
}: {
	readonly rows: readonly HistoryRow[];
	readonly formatPrice: (value: string) => string;
	readonly selected: HistoryRow | undefined;
	readonly onSelect: (time: string) => void;
	readonly market: string;
}) {
	const dateId = useId();

	return (
		<section aria-label="日成交量">
			{selected && (
				<p aria-live="polite">
					{selected.time.slice(0, 10)} ·{" "}
					{selected.complete === true ? "收盘价" : "日线价格（收盘未确认）"}{" "}
					{formatPrice(selected.close)}
				</p>
			)}
			<details className="reading-note">
				<summary>逐日价格与成交量</summary>
				{selected ? (
					<>
						<div className="field">
							<label htmlFor={dateId}>
								市场日期（{marketName(market)}当地）
							</label>
							<select
								id={dateId}
								value={selected.time}
								onChange={(event) => onSelect(event.target.value)}
							>
								{[...rows].reverse().map((row) => (
									<option key={row.time} value={row.time}>
										{row.time.slice(0, 10)}
									</option>
								))}
							</select>
						</div>
						<dl className="summary-list" aria-live="polite">
							<div>
								<dt>成交量</dt>
								<dd>
									{String(selected.volume)
										.replace(/(\.\d*?)0+$/, "$1")
										.replace(/\.$/, "")
										.split(".")
										.map((part, index) =>
											index === 0
												? part.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
												: part,
										)
										.join(".")}
								</dd>
							</div>
						</dl>
					</>
				) : (
					<p className="chart-empty">暂无日成交量数据。</p>
				)}
			</details>
		</section>
	);
}
