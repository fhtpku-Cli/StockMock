import { Decimal } from "decimal.js";
import rules from "./rules-data.json";
import type { Market } from "./calendar";

export type Currency = "CNY" | "HKD" | "USD";
export interface Identity {
  symbol: string;
  market: Market;
  currency: Currency;
  provider_code: string;
}
export interface InstrumentRule extends Identity {
  name: string;
  kind: "stock" | "ETF";
  lot_size: number;
  tick_size: string;
  settlement_days: number;
  tradable: boolean;
  restriction: string;
  price_limit_ratio: string | null;
  min_buy_quantity: number | null;
  quantity_step: number | null;
  tick_rule: "fixed" | "HK" | "US";
  rule_source: string;
  verified_on: string;
}
export class MarketDataError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(code + ": " + detail);
  }
}
export const catalogRules = rules as InstrumentRule[];
const indexed = new Map(catalogRules.map((r) => [r.symbol, r]));
export function resolveRule(symbol: string): InstrumentRule {
  const rule = indexed.get(symbol);
  if (!rule) throw new MarketDataError("unsupported_symbol", symbol);
  return rule;
}
export function identity(value: string | Identity): Identity {
  return typeof value === "string" ? resolveRule(value) : value;
}
const stockTicks = [
  [".25", ".001"],
  ["10", ".005"],
  ["20", ".01"],
  ["50", ".02"],
  ["100", ".05"],
  ["200", ".1"],
  ["500", ".2"],
  ["1000", ".5"],
  ["2000", "1"],
  ["5000", "2"],
  ["9995", "5"],
];
const etfTicks = [
  ["1", ".001"],
  ["5", ".002"],
  ["10", ".005"],
  ["20", ".01"],
  ["100", ".02"],
  ["200", ".05"],
  ["500", ".1"],
  ["1000", ".2"],
  ["2000", ".5"],
  ["9999", "1"],
];
export function tickSize(
  item: Pick<InstrumentRule, "tick_size" | "tick_rule" | "kind">,
  raw: string,
): string {
  if (item.tick_rule === "fixed") return item.tick_size;
  const price = new Decimal(raw);
  if (item.tick_rule === "US") return price.lt(1) ? "0.0001" : "0.01";
  if (price.gte(".01") && price.isFinite()) {
    const row = (item.kind === "ETF" ? etfTicks : stockTicks).find(([upper]) => price.lte(upper));
    if (row) return new Decimal(row[1]).toString();
  }
  throw new MarketDataError("unsupported_price", "HK");
}
