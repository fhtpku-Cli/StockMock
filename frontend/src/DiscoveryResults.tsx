import { marketName } from "./analysis";
import { WatchQuote } from "./WatchQuote";
import { Plus, Star } from "@phosphor-icons/react";
import { canVerifyOnBuy, tradingLabel, ruleText } from "./instrumentAdmission";
import type { Instrument } from "./schema";
import { Badge } from "./ui";

import { useOnline } from "./useOnline";

export function DiscoveryResults({
	items,
	onSelect,
	onBuy,
	onToggle,
	contains,
	pending,
	sharedRules,
	showQuotes,
}: {
	readonly items: readonly Instrument[];
	readonly onSelect: (instrument: Instrument) => void;
	readonly onBuy: (instrument: Instrument) => void;
	readonly onToggle: (instrument: Instrument) => void;
	readonly contains: (symbol: string) => boolean;
	readonly pending: boolean;
	readonly showQuotes?: boolean;
	readonly sharedRules: ReadonlyMap<string, string>;
}) {
	const online = useOnline();
	return (
		<div className="security-list">
			{items.map((instrument) => (
				<div
					className="security-row"
					key={instrument.symbol}
					data-symbol={instrument.symbol}
				>
					<button
						type="button"
						className="security-main"
						onClick={() => onSelect(instrument)}
					>
						<span className="security-avatar">
							{instrument.name.slice(0, 1)}
						</span>
						<span className="security-copy">
							<strong>
								{instrument.name}{" "}
								{!instrument.tradable && (
									<Badge tone="warn">{tradingLabel(instrument)}</Badge>
								)}
							</strong>
							<small>
								{instrument.symbol} · {marketName(instrument.market)} ·{" "}
								{instrument.kind === "ETF" ? "ETF" : "股票"}
							</small>
							{instrument.restriction &&
								!(
									instrument.market === "HK" &&
									["港股仅供观察", "港股仅供观察，暂未开放模拟交易。"].includes(
										instrument.restriction,
									)
								) &&
								(!instrument.tradable ||
									sharedRules.get(instrument.market) !==
										ruleText(instrument.restriction)) && (
									<small>{ruleText(instrument.restriction)}</small>
								)}
						</span>
					</button>
					{showQuotes && <WatchQuote item={instrument} />}
					<button
						type="button"
						className="button small"
						disabled={
							!online || (!instrument.tradable && !canVerifyOnBuy(instrument))
						}
						onClick={() => onBuy(instrument)}
					>
						买入
					</button>
					<button
						type="button"
						className="icon-button"
						aria-label={`${contains(instrument.symbol) ? "移除" : "添加"}自选 ${instrument.name}`}
						disabled={pending || !online}
						onClick={() => onToggle(instrument)}
					>
						{contains(instrument.symbol) ? (
							<Star weight="fill" className="star" size={20} />
						) : (
							<Plus size={20} />
						)}
					</button>
				</div>
			))}
		</div>
	);
}
