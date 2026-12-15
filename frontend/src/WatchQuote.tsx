import { useQuery } from "@tanstack/react-query";
import { api, errorMessage, price } from "./api";
import { ChangeLine } from "./ChangeLine";
import { changeDisplay } from "./marketView";
import { type Instrument, type Quote, quoteSchema } from "./schema";
import { useOnline } from "./useOnline";

export function WatchQuoteValue({
	item,
	quote,
	error,
}: {
	readonly item: Instrument;
	readonly quote: Quote | undefined;
	readonly error: string | null;
}) {
	const reason =
		error ??
		(!quote
			? "读取报价中…"
			: quote.symbol !== item.symbol || quote.currency !== item.currency
				? "报价与证券不符"
				: quote.is_stale
					? "报价已过期"
					: quote.is_stale !== false
						? "无法确认报价时间"
						: null);
	if (reason || !quote)
		return <small className="watch-quote muted">{reason}</small>;
	const tick = quote.tick_size ?? item.tick_size ?? undefined;
	return (
		<span className="watch-quote">
			<strong>{price(quote.price, quote.currency, tick)}</strong>
			<ChangeLine
				compact
				value={changeDisplay(quote, item.market, new Date())}
				currency={quote.currency}
				tickSize={tick}
			/>
		</span>
	);
}

export function WatchQuote({ item }: { readonly item: Instrument }) {
	const online = useOnline();
	const query = useQuery({
		queryKey: ["quote", item.symbol],
		queryFn: ({ signal }) =>
			api(
				`instruments/${encodeURIComponent(item.symbol)}/quote`,
				quoteSchema,
				undefined,
				{ signal },
			),
		staleTime: 30_000,
		refetchInterval: 30_000,
		retry: false,
	});
	return (
		<WatchQuoteValue
			item={item}
			quote={query.data}
			error={
				!online
					? "离线，报价不可用"
					: query.isError
						? errorMessage(query.error)
						: query.isStale && query.isFetching
							? "正在更新报价…"
							: null
			}
		/>
	);
}
