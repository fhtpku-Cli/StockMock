import ky, { HTTPError } from "ky";
import { z } from "zod";
export class ApiError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "ApiError";
	}
}

const sourceNames = new Map([
	["tencent-public", "腾讯行情"],
	["sina-us-5m", "新浪美股五分钟行情"],
	["sina-public-5m", "新浪五分钟行情"],
	["sina-us-daily-raw", "新浪美股日线"],
	["frankfurter-v2-daily", "Frankfurter 每日汇率"],
	["currency-identity", "人民币本币"],
]);
export function sourceName(source: string | null | undefined) {
	return source ? (sourceNames.get(source) ?? source) : "来源未记录";
}
export function orderReason(reason: string, filledAt?: string | null) {
	return reason
		.replace(/^按有效市场样本整笔成交；不模拟盘口排队(?:；|$)/, "")
		.replace(
			/后台延迟处理，按市场时间 (\d{2}:\d{2}) 的完整区间成交/g,
			(_, clock: string) =>
				`系统稍晚处理，按 ${filledAt ? fullTime(filledAt).slice(11, 16) : `当地时间 ${clock}`} 的行情成交`,
		)
		.replaceAll("有效市场样本", "有效行情");
}
export const SESSION_EXPIRED = "stockmock:session-expired";
const http = ky.create({
	prefixUrl: "/api",
	credentials: "same-origin",
	timeout: 25000,
	retry: { limit: 1, methods: ["get"] },
	hooks: {
		afterResponse: [
			(request, _options, response) => {
				if (
					(response.status === 401 ||
						(response.status === 403 &&
							new URL(request.url).pathname.endsWith("/auth/session"))) &&
					!new URL(request.url).pathname.endsWith("/auth/login")
				)
					window.dispatchEvent(new Event(SESSION_EXPIRED));
				return response;
			},
		],
	},
});
const errorSchema = z.object({
	detail: z.union([
		z.string(),
		z.object({ code: z.string(), message: z.string() }),
	]),
});
function requireOnline() {
	if (!navigator.onLine)
		throw new ApiError("offline", "当前离线，操作未提交。请联网后重新确认。");
}
export async function api<T>(
	path: string,
	schema: z.ZodType<T>,
	body?: Readonly<Record<string, unknown>>,
	options?: {
		readonly timeout?: number;
		readonly method?: "post" | "put";
		readonly signal?: AbortSignal;
		readonly headers?: Readonly<Record<string, string>>;
	},
): Promise<T> {
	try {
		if (body) requireOnline();
		const response = body
			? await http(path, {
					json: body,
					method: options?.method ?? "post",
					...options,
				})
			: await http.get(path, options);
		const raw: unknown = await response.json();
		const result = schema.safeParse(raw);
		if (!result.success)
			throw new ApiError(
				"invalid_response",
				"页面与服务的数据格式不一致，请刷新页面后重试。",
			);
		return result.data;
	} catch (error) {
		if (error instanceof HTTPError) {
			const raw: unknown = await error.response.json().catch(() => null);
			const parsed = errorSchema.safeParse(raw);
			if (parsed.success) {
				const detail = parsed.data.detail;
				throw new ApiError(
					typeof detail === "string" ? "request_failed" : detail.code,
					typeof detail === "string" ? detail : detail.message,
					error.response.status,
				);
			}
			throw new ApiError(
				"request_failed",
				"请求未完成，请稍后重试。",
				error.response.status,
			);
		}
		if (error instanceof ApiError) throw error;
		if (error instanceof SyntaxError)
			throw new ApiError(
				"invalid_response",
				"页面与服务的数据格式不一致，请刷新页面后重试。",
			);
		if (error instanceof Error)
			throw new ApiError("connection", "暂时无法连接服务，请检查连接后重试。");
		throw error;
	}
}
export async function removeWatch(symbol: string): Promise<void> {
	requireOnline();
	try {
		await http.delete(`watchlist/${encodeURIComponent(symbol)}`);
	} catch (error) {
		if (error instanceof Error)
			throw new ApiError("request_failed", "移除失败，请重试。");
		throw error;
	}
}
export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : "操作未完成，请重试。";
const currencies = new Map<string, Intl.NumberFormat>();
export const money = (value: string | null, currency = "CNY"): string => {
	if (value === null) return "—";
	let format = currencies.get(currency);
	if (!format) {
		format = new Intl.NumberFormat("zh-CN", {
			style: "currency",
			currency,
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
		});
		currencies.set(currency, format);
	}
	return format.format(Number(value));
};
const numberFormat = new Intl.NumberFormat("zh-CN");
export const number = (value: number): string => numberFormat.format(value);
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	hour12: false,
});
export const time = (value: string | null): string =>
	value ? dateFormat.format(new Date(value)) : "尚无记录";

const fullDateFormat = new Intl.DateTimeFormat("sv-SE", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});
export const fullTime = (value: string): string =>
	fullDateFormat.format(new Date(value));

export const price = (
	value: string | null,
	currency: string,
	tickSize?: string,
): string => {
	if (value === null) return "—";
	const digits =
		currency === "USD" && !tickSize
			? Math.abs(Number(value)) < 1 && Number(value) !== 0
				? 4
				: 2
			: ((tickSize ?? value).split(".")[1]?.length ?? 0);
	const precision = Math.min(Math.max(digits, 2), 8);
	const key = `${currency}:${precision}`;
	let formatter = currencies.get(key);
	if (!formatter) {
		formatter = new Intl.NumberFormat("zh-CN", {
			style: "currency",
			currency,
			minimumFractionDigits: precision,
			maximumFractionDigits: precision,
		});
		currencies.set(key, formatter);
	}
	return formatter.format(Number(value));
};

export async function downloadCsv(path: string): Promise<Blob> {
	try {
		const response = await http.get(path);
		if (!response.headers.get("content-type")?.includes("text/csv"))
			throw new ApiError(
				"invalid_export",
				"未收到有效的 CSV 文件，请重试导出。",
			);
		return await response.blob();
	} catch (error) {
		if (error instanceof ApiError) throw error;
		if (error instanceof Error)
			throw new ApiError("export_failed", "导出失败，请检查连接后重新导出。");
		throw error;
	}
}
