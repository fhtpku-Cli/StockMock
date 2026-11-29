import type { LedgerState, StoredOrder, FillObservation } from "../state";
export type Currency = StoredOrder["currency"];
export interface Item {
  symbol: string;
  name: string;
  market: "CN" | "US" | "HK";
  currency: Currency;
  kind: "stock" | "ETF";
  lot_size: number;
  tick_size: string;
  tradable: boolean;
  restriction: string;
  settlement_days: number;
  price_limit_ratio?: string | null;
  min_buy_quantity?: number | null;
  quantity_step?: number | null;
  tick_rule: "fixed" | "HK" | "US";
}
export interface Sample extends Omit<FillObservation, "interval_start" | "volume" | "tradable"> {
  interval_start: string | null;
  volume: string | null;
  tradable: boolean;
}
export interface Rate {
  currency: Currency;
  cny_per_unit: string;
  source: string;
  market_time: string;
}
export interface Daily {
  symbol: string;
  currency: Currency;
  source: string;
  close: string;
  day: string;
  retrieved_at: string;
}
export interface MarketProvider {
  intraday(symbol: string): Promise<readonly Sample[]>;
  history(symbol: string, retrievedNotBefore?: string): Promise<readonly Daily[]>;
  fxRates(): Promise<readonly Rate[]>;
}
export interface TradingCalendar {
  isOpen(item: Item, at: string): boolean;
  window(item: Item, at: string): readonly [string, string];
  sellableTime(item: Item, at: string): string;
  firstCandidateInterval(item: Item, active: string, cutoff: string): readonly [string, string] | null;
  lastCandidateEnd(item: Item, active: string, cutoff: string): string | null;
  segmentStart(item: Item, at: string): string | null;
  previousSegmentEnd(item: Item, at: string): string | null;
  priorSessionDay(item: Item, at: string): string;
  priorSessionClose(item: Item, at: string): string;
  tickSize(item: Item, price: string): string;
}
export interface OrderInput {
  request_id: string;
  symbol: string;
  side: "buy" | "sell";
  order_type: "limit" | "market";
  quantity: number;
  limit_price: string | null;
  reason: string;
  target_price: string | null;
  stop_price: string | null;
  plan_id: string | null;
  plan_version: number | null;
  expected_round_id: string | null;
  expected_expires_at: string | null;
  save_as_plan?: boolean;
  plan_review_date?: string | null;
}
export interface Context {
  quote: Sample;
  rate: Rate | null;
  reference: string | null;
  now: string;
}
export const active = (order: StoredOrder) => order.status === "accepted" || order.status === "cancel_pending";
export const FIVE_MIN = 300_000_000,
  TWENTY_MIN = 1_200_000_000;
export function micros(value: string): number {
  if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  const sub = value.match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/i)?.[1] ?? "";
  return Date.parse(value) * 1000 + Number(sub.padEnd(6, "0").slice(3, 6));
}
export function previousMicro(value: string): string {
  const us = micros(value) - 1;
  const day = new Date(Math.floor(us / 1000)).toISOString();
  return day.slice(0, -1) + String(((us % 1000) + 1000) % 1000).padStart(3, "0") + "Z";
}
export type { LedgerState, StoredOrder };
