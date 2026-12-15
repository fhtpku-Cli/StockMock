import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	currencyName,
	estimatedAmount,
	marketName,
	quantityUnit,
} from "../src/analysis";
import { changeDisplay } from "../src/marketView";
import { Reviews } from "../src/Reviews";
import { ReviewEntry } from "../src/ReviewEntry";
import type { Instrument, Quote } from "../src/schema";
import { showPlans } from "../src/usePlanVisibility";
import { WatchQuoteValue } from "../src/WatchQuote";
import { orderReason } from "../src/api";
import { canReorder } from "../src/ReorderTrade";

const item: Instrument = {
	symbol: "0700.HK",
	name: "观察样例",
	market: "HK",
	currency: "HKD",
	tradable: false,
	kind: "stock",
	lot_size: null,
	tick_size: null,
	restriction: "仅观察",
};
const quote: Quote = {
	symbol: item.symbol,
	currency: item.currency,
	price: "12.345",
	tick_size: "0.001",
	market_time: "2026-12-15T08:00:00Z",
	retrieved_at: "2026-12-15T08:01:00Z",
	status: "reference",
	source: "测试",
	message: "",
	change: "-0.005",
	change_percent: "-0.04",
	change_day: "2026-12-15",
	change_status: "available",
	is_stale: false,
};
test("港股观察报价按最小价位显示，跌幅带负号与颜色", () => {
	const html = renderToStaticMarkup(
		createElement(WatchQuoteValue, { item, quote, error: null }),
	);
	expect(html).toContain("12.345");
	expect(html).toContain("change-line down");
	expect(html).toContain("-0.04%");
});
test.each([
	[true, null, "报价已过期"],
	[false, "读取失败", "读取失败"],
	[null, null, "无法确认报价时间"],
] as const)(
	"行情过期状态 %s 或请求失败 %s 不复用旧价",
	(is_stale, error, reason) => {
		const html = renderToStaticMarkup(
			createElement(WatchQuoteValue, {
				item,
				quote: { ...quote, is_stale },
				error,
			}),
		);
		expect(html).toContain(reason);
		expect(html).not.toContain("12.345");
		expect(html).not.toContain("-0.04%");
	},
);
test.each([
	[1, 2, "r", 3],
	[0, 1, "r", 1],
	[0, 0, "r", 0],
	[1, 2, "旧轮", 0],
] as const)(
	"待复盘入口按当前轮汇总首次 %i 和需更新 %i，返回轮次 %s",
	(pending, needs_update, round_id, total) => {
		const client = new QueryClient();
		try {
			client.setQueryData(["reviews", "count", "r"], {
				round_id,
				counts: { pending, needs_update, reviewed: 9, not_due: 3 },
			});
			const html = renderToStaticMarkup(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(ReviewEntry, { roundId: "r", open: () => {} }),
				),
			);
			if (total) expect(html).toContain(`待复盘 ${total} 笔`);
			else expect(html).toBe("");
		} finally {
			client.clear();
		}
	},
);
test("计划与未读均为空时隐藏，有任一记录时恢复", () => {
	expect(showPlans(0, 0)).toBe(false);
	expect(showPlans(1, 0)).toBe(true);
	expect(showPlans(0, 1)).toBe(true);
});
test("预计成交金额使用十进制，保留限价乘积精度，非法草稿不报零", () => {
	expect(estimatedAmount("100", "4.123")).toBe("412.30");
	expect(estimatedAmount("3", "0.1234")).toBe("0.3702");
	expect(estimatedAmount("1234567890123456", "1.11")).toBe(
		"1,370,370,358,037,036.16",
	);
	for (const q of ["0", "-1", "1.1", "1e5", ""])
		expect(estimatedAmount(q, "100")).toBeNull();
	expect(estimatedAmount("100", "")).toBeNull();
});
test("跨北京时间午夜后涨跌按各市场日期标注", () => {
	const date = new Date("2026-12-15T17:20:00Z");
	expect(changeDisplay(quote, "CN", date).label).toBe("12月15日 涨跌");
	expect(changeDisplay(quote, "HK", date).label).toBe("12月15日 涨跌");
	expect(changeDisplay(quote, "US", date).label).toBe("今日涨跌");
});
test("三市场、币种和下单单位使用中文", () => {
	expect(["CN", "HK", "US"].map(marketName)).toEqual(["A股", "港股", "美股"]);
	expect(["CNY", "HKD", "USD"].map(currencyName)).toEqual([
		"人民币",
		"港币",
		"美元",
	]);
	expect(["stock", "ETF"].map(quantityUnit)).toEqual(["股", "份"]);
});
test("成交和撤单可重建草稿，进行中和撤单待确认不能再下单", () => {
	for (const status of ["filled", "cancelled"] as const)
		expect(canReorder({ status })).toBe(true);
	for (const status of ["accepted", "cancel_pending"] as const)
		expect(canReorder({ status })).toBe(false);
});
test("延迟说明将美股市场时间转为成交北京时间，保留撤单未生效原因", () => {
	const reason = orderReason(
		"撤单未生效；后台延迟处理，按市场时间 09:35 的完整区间成交",
		"2026-12-15T14:35:00Z",
	);
	expect(reason).toContain("22:35");
	expect(reason).toContain("撤单未生效");
	expect(reason).not.toContain("09:35");
});

test.each([0, 2])("复盘列表有 %i 条记录时按需标一次北京时间", (total) => {
	const client = new QueryClient();
	try {
		const items = Array.from({ length: total }, (_, i) => ({
			id: String(i),
			subject_type: "order",
			symbol: "TEST",
			review_state: "pending",
			order_count: 1,
			filled_count: 1,
			latest_record_at: "2026-12-15T07:00:00Z",
			update_reasons: [],
		}));
		client.setQueryData(["reviews", "current", "review_state=todo", 0], {
			pages: [
				{
					items,
					total,
					round_id: "r",
					counts: { pending: total, needs_update: 0, reviewed: 0, not_due: 0 },
				},
			],
			pageParams: [{ cursor: "", roundId: "" }],
		});
		const html = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(Reviews, {}),
			),
		);
		expect(html.match(/以下均为北京时间/g) ?? []).toHaveLength(total ? 1 : 0);
		expect(html.match(/最近记录 12\/15 15:00/g) ?? []).toHaveLength(total);
		expect(html).not.toContain("15:00（北京时间）");
		if (total)
			expect(html.indexOf("以下均为北京时间")).toBeLessThan(
				html.indexOf('class="review-card"'),
			);
	} finally {
		client.clear();
	}
});
