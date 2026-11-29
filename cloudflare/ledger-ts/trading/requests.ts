import { z } from "zod";
import { DomainError } from "../errors";
import { storedOrder, type StoredOrder } from "../state";
import { D } from "./accounting";
import { micros, type OrderInput } from "./types";
const price = z
  .union([z.string(), z.number()])
  .transform(String)
  .refine((s) => {
    if (!/^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i.test(s)) return false;
    const d = new D(s.trim());
    return d.isFinite() && d.gt(0) && d.dp() <= 4 && d.lt("100000000000");
  })
  .transform((s) => s.trim())
  .nullable()
  .default(null);
const nullableId = z.string().max(36).nullable().default(null);
export const orderInput = z
  .strictObject({
    request_id: z.string().min(8).max(100),
    symbol: z.string().max(30),
    side: z.enum(["buy", "sell"]),
    order_type: z.enum(["market", "limit"]).default("limit"),
    quantity: z.int().positive().max(10_000_000),
    limit_price: price,
    target_price: price,
    stop_price: price,
    reason: z.string().max(2000).default(""),
    plan_id: nullableId,
    plan_version: z.int().positive().nullable().default(null),
    expected_round_id: nullableId,
    expected_expires_at: z
      .string()
      .refine((s) => Number.isFinite(micros(s)))
      .nullable()
      .default(null),
    save_as_plan: z.boolean().default(false),
    plan_review_date: z.iso.date().nullable().default(null),
  })
  .superRefine((r, ctx) => {
    if (r.plan_review_date && !r.save_as_plan)
      ctx.addIssue({ code: "custom", message: "计划复盘日期仅用于同步创建计划" });
    if (
      r.save_as_plan &&
      (r.side !== "buy" ||
        r.plan_id !== null ||
        r.plan_version !== null ||
        !(r.reason.trim() || r.target_price || r.stop_price))
    )
      ctx.addIssue({ code: "custom", message: "同步计划需要未关联计划的买单，并填写理由、目标价或止损参考价" });
  });
export interface Query {
  all(sql: string, ...args: (string | number | null)[]): Record<string, unknown>[];
  run(sql: string, ...args: (string | number | null)[]): unknown;
}
function comparable(r: OrderInput) {
  return JSON.stringify({
    ...r,
    limit_price: r.limit_price && new D(r.limit_price).toFixed(),
    target_price: r.target_price && new D(r.target_price).toFixed(),
    stop_price: r.stop_price && new D(r.stop_price).toFixed(),
    expected_expires_at: r.expected_expires_at && micros(r.expected_expires_at),
  });
}
function saved(conn: Query, response: unknown): StoredOrder {
  const record = JSON.parse(String(response));
  if (record.kind === "order_rejection")
    throw new DomainError("order_receipt_rejected", `此编号的委托已拒绝，${record.message}`);
  const original = storedOrder.parse(record);
  const [row] = conn.all(
    "SELECT entry.value AS value FROM rounds, json_each(rounds.data, '$.orders') AS entry WHERE json_extract(entry.value, '$.id')=? ORDER BY rounds.active DESC, rounds.rowid DESC LIMIT 1",
    original.id,
  );
  return row ? storedOrder.parse(JSON.parse(String(row.value))) : original;
}
function parseReceiptInput(payload: unknown) {
  try {
    return orderInput.safeParse(JSON.parse(String(payload)));
  } catch {
    return null;
  } // 换汇和重开凭据在 JSON 前带操作前缀。
}
export function retry(conn: Query, r: OrderInput): StoredOrder | null {
  const [row] = conn.all("SELECT payload,response FROM requests WHERE id=?", r.request_id);
  if (!row) return null;
  const previous = parseReceiptInput(row.payload);
  if (!previous?.success || comparable(previous.data) !== comparable(orderInput.parse(r)))
    throw new DomainError("idempotency_conflict", "相同请求编号不能用于不同操作");
  return saved(conn, row.response);
}
export function receipt(conn: Query, id: string): StoredOrder {
  const [row] = conn.all("SELECT payload,response FROM requests WHERE id=?", id);
  if (!row || !parseReceiptInput(row.payload)?.success)
    throw new DomainError("order_receipt_missing", "尚未查询到此编号的已受理委托", 404);
  return saved(conn, row.response);
}
export function saveReceipt(conn: Query, r: OrderInput, record: unknown) {
  const payload = { ...r };
  if (!payload.save_as_plan) delete payload.save_as_plan;
  if (!payload.plan_review_date) delete payload.plan_review_date;
  conn.run("INSERT INTO requests VALUES(?,?,?)", r.request_id, JSON.stringify(payload), JSON.stringify(record));
}
