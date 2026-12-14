import type { Instrument } from "./schema";

export function canVerifyOnBuy(item: Instrument) {
	return (
		!item.tradable &&
		item.lot_size === null &&
		(item.market === "CN" || item.market === "US")
	);
}

export function tradingLabel(item: Instrument) {
	if (item.tradable) return "可模拟交易";
	return canVerifyOnBuy(item) ? "买入时核验" : "仅观察";
}

const commonRules = new Map([
	[
		"仅成熟普通A股及逐项核验的境内股票ETF；排除风险警示、退市及上市初期；公司行动人工核对",
		"CN",
	],
	[
		"仅成熟普通股票及逐项核验的境内股票ETF；排除风险警示、退市及上市初期；公司行动人工核对",
		"CN",
	],
	[
		"新浪五分钟样本，实际延迟以行情时间为准；常规时段整股，≥1美元仅支持0.01报价网格；公司行动人工核对，排除杠杆/反向ETF",
		"US",
	],
	[
		"常规时段整股模拟；≥1美元仅支持0.01价格网格；排除杠杆反向ETF；公司行动人工核对",
		"US",
	],
]);

export function isCommonRule(item: Instrument) {
	return (
		item.tradable && commonRules.get(item.restriction ?? "") === item.market
	);
}

export function ruleText(message: string | null) {
	if (!message) return "";
	if (
		message ===
		"待本人配置本机 Futu OpenD 并核验真实分钟行情；手数已按港交所当日主数据核验"
	)
		return "港股暂只提供报价与日线，不能模拟交易。";
	switch (commonRules.get(message)) {
		case "CN":
			return "支持已过上市初期的普通 A 股和已核验的境内股票 ETF，风险警示和退市证券除外。分红、拆股需自行核对。";
		case "US":
			return "常规时段按整股交易，成交参考五分钟行情，可能延迟。1 美元起最小价位为 0.01 美元。排除杠杆和反向 ETF，分红、拆股需自行核对。";
		default:
			return message;
	}
}

export function quoteNote(message: string) {
	return !message || message === "估值快照；成交使用独立完整分钟线"
		? "报价可能延迟。成交以委托生效后的完整分时行情为准。"
		: ruleText(message);
}
