import { z } from "zod";

export const currency = z.enum(["CNY", "USD", "HKD"]);
export type Currency = z.infer<typeof currency>;
const text = z.string();
const decimal = text.regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/);
const nullableMoney = decimal.nullable().default(null);
const moment = text.refine((value) => Number.isFinite(Date.parse(value)), "无效的账本时间");
const nullableTime = moment.nullable().default(null);

export const planSnapshot = z.strictObject({
  id: text,
  round_id: text,
  symbol: text,
  currency,
  direction: z.enum(["watch", "buy", "sell"]),
  status: z.enum(["draft", "active", "ended"]),
  reason: text,
  target_price: decimal.nullable(),
  stop_price: decimal.nullable(),
  review_date: text.nullable(),
  invalidation: text,
  version: z.int(),
  created_at: moment,
  updated_at: moment,
});
export type PlanSnapshot = z.infer<typeof planSnapshot>;

export const fillObservation = z.strictObject({
  symbol: text,
  currency,
  source: text,
  interval_start: moment,
  market_time: moment,
  retrieved_at: moment,
  price: decimal,
  volume: decimal,
  tradable: z.literal(true),
});
export type FillObservation = z.infer<typeof fillObservation>;

export const storedOrder = z.strictObject({
  plan_id: text.nullable().default(null),
  plan_version: z.int().positive().nullable().default(null),
  request_id: text.min(8).max(100),
  symbol: text.max(30),
  side: z.enum(["buy", "sell"]),
  order_type: z.enum(["limit", "market"]).default("limit"),
  quantity: z.int().positive().max(10_000_000),
  limit_price: nullableMoney,
  reason: text.max(2000).default(""),
  target_price: nullableMoney,
  stop_price: nullableMoney,
  id: text,
  plan_snapshot: planSnapshot.nullable().default(null),
  price_bound: decimal,
  status: z
    .enum(["accepted", "cancel_pending", "filled", "cancelled", "expired", "terminated"])
    .default("accepted"),
  status_reason: text.default("等待下单后的有效市场样本"),
  created_at: moment,
  active_at: moment,
  expires_at: moment,
  cancel_at: nullableTime,
  filled_at: nullableTime,
  confirmed_at: nullableTime,
  fill_price: nullableMoney,
  fill_observation: fillObservation.nullable().default(null),
  fee: nullableMoney,
  cost_basis: nullableMoney,
  realized_pnl: nullableMoney,
  currency,
  reserved_cny: decimal.default("0"),
  reserved_foreign: decimal.default("0"),
  fx_rate: decimal.default("1"),
  fx_source: text.default(""),
  fx_time: nullableTime,
  source: text,
  last_sample_at: nullableTime,
  daily_lower: nullableMoney,
  daily_upper: nullableMoney,
});
export type StoredOrder = z.infer<typeof storedOrder>;

const lot = z.strictObject({ symbol: text, quantity: z.int(), cost: decimal, sellable_at: moment });
export type Lot = z.infer<typeof lot>;
const entry = z.strictObject({
  id: text,
  kind: text,
  currency,
  amount: decimal,
  created_at: moment,
  order_id: text.nullable().default(null),
  note: text,
});
export type Entry = z.infer<typeof entry>;
const journal = z.strictObject({
  id: text,
  order_id: text.nullable().default(null),
  plan_id: text.nullable().default(null),
  text,
  created_at: moment,
});
export type Journal = z.infer<typeof journal>;

export const ledgerState = z.strictObject({
  id: text,
  created_at: moment,
  archived_at: nullableTime,
  cash: z
    .strictObject({ CNY: decimal, USD: decimal, HKD: decimal })
    .default(() => ({ CNY: "1000000.00", USD: "0", HKD: "0" })),
  orders: z.array(storedOrder).default([]),
  lots: z.array(lot).default([]),
  ledger: z.array(entry).default([]),
  journal: z.array(journal).default([]),
  watchlist: z.array(text).default([]),
});
export type LedgerState = z.infer<typeof ledgerState>;
