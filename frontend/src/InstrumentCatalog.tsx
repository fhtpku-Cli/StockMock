import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { z } from "zod";
import { api, price } from "./api";
import { instrumentSchema, type Instrument } from "./schema";

const Catalog = createContext<ReadonlyMap<string, Instrument>>(new Map());

export function AccountShell({ children }: { readonly children: ReactNode }) {
	const { data } = useQuery({
		queryKey: ["instruments"],
		queryFn: () => api("instruments", z.array(instrumentSchema)),
	});
	const items = useMemo(
		() => new Map(data?.map((item) => [item.symbol, item])),
		[data],
	);
	return (
		<Catalog.Provider value={items}>
			<div className="app-shell">{children}</div>
		</Catalog.Provider>
	);
}

export function useCatalog() {
	return useContext(Catalog);
}

export function SecurityName({ symbol }: { readonly symbol: string }) {
	const name = useCatalog().get(symbol)?.name;
	return (
		<>
			{name && name !== symbol ? name + " · " : ""}
			{symbol}
		</>
	);
}

export function useSecurityPrice() {
	const catalog = useCatalog();
	return (symbol: string, value: string | null, currency?: string) => {
		const item = catalog.get(symbol);
		const unit = currency ?? item?.currency;
		if (!unit) return value ?? "—";
		return price(
			value,
			unit,
			unit === "USD" ? undefined : (item?.tick_size ?? undefined),
		);
	};
}
