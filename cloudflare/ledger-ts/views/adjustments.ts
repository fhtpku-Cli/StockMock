import { z } from "zod";
import { DomainError } from "../errors";
import type { LedgerStore, LedgerConnection } from "../store";
import { localDay } from "../market/calendar";
import { money, D } from "../trading/accounting";
import { active, micros, type Item } from "../trading/types";
import type { Currency } from "../state";
import { total } from "./cash";

const payment = z.strictObject({ request_id: z.string().min(8).max(100), round_id: z.string() });
const ratio = z.int().min(1).max(10000).nullable().default(null);
const input = payment.extend({
  symbol: z.string().max(30),
  kind: z.enum(["dividend", "split"]),
  effective_date: z.iso.date(),
  expected_quantity: z.int().positive().max(10000000),
  note: z.string().min(5).max(2000),
  cash_per_share: z
    .union([z.number(), z.string()])
    .transform(String)
    .refine((v) => {
      try {
        const d = new D(v);
        return d.isFinite() && d.gt(0) && d.decimalPlaces() <= 6 && d.precision() <= 15;
      } catch {
        return false;
      }
    })
    .nullable()
    .default(null),
  payment_status: z.enum(["receivable", "paid"]).default("paid"),
  numerator: ratio,
  denominator: ratio,
});
export type Adjustment = z.infer<typeof input> & {
  id: string;
  created_at: string;
  quantity_before: number;
  quantity_after: number;
  cash_delta: string;
  receivable_amount: string;
  currency: Currency;
  cost_before: string;
  cost_after: string;
  paid_at: string | null;
};
function prior(c: LedgerConnection, id: string, payload: string): Adjustment | null {
  const [r] = c.all<{ payload: string; response: string }>(
    "SELECT payload,response FROM requests WHERE id=?",
    id,
  );
  if (!r) return null;
  if (payload !== r.payload) throw new DomainError("idempotency_conflict", "请求编号已用于其他操作");
  return JSON.parse(r.response);
}
export function adjust(store: LedgerStore, catalog: readonly Item[], body: unknown, now: string) {
  const b = input.parse(body),
    payload = "adjustment:" + JSON.stringify(b);
  return store.atomic((c) => {
    const old = prior(c, b.request_id, payload);
    if (old) return old;
    const s = c.state(),
      item = catalog.find((i) => i.symbol === b.symbol);
    if (!item) throw new DomainError("unknown_symbol", "标的不在已接入清单", 404);
    if (b.round_id !== s.id) throw new DomainError("round_changed", "练习轮次已变化，请重新核对");
    if (b.effective_date > localDay(item.market, Date.parse(now)))
      throw new DomainError("future_action", "不能登记尚未发生的公司行动");
    if (s.orders.some((o) => o.symbol === b.symbol && active(o)))
      throw new DomainError("open_orders", "请先结束该标的全部挂单和待确认撤单");
    const lots = s.lots.filter((l) => l.symbol === b.symbol);
    if (lots.reduce((n, l) => n + l.quantity, 0) !== b.expected_quantity)
      throw new DomainError("position_changed", "当前持仓份额与确认值不一致，请重新核对");
    if (
      s.orders.some(
        (o) =>
          o.symbol === b.symbol &&
          o.filled_at &&
          localDay(item.market, Date.parse(o.filled_at)) >= b.effective_date,
      )
    )
      throw new DomainError("later_trades", "生效日当天或之后已有成交，无法确认日期级权益份额");
    const existing = c
      .all<{ data: string }>("SELECT data FROM adjustments WHERE round_id=? AND symbol=?", s.id, item.symbol)
      .map((r) => JSON.parse(r.data) as Adjustment);
    if (existing.some((a) => a.effective_date > b.effective_date))
      throw new DomainError("later_adjustment", "已有更晚公司行动，不允许追改早期记录");
    if (existing.some((a) => a.effective_date === b.effective_date && a.kind === b.kind))
      throw new DomainError("duplicate_action", "同一证券、日期与类型已登记，不能重复计入");
    const cost = total(lots.map((l) => l.cost));
    let quantity = b.expected_quantity,
      cash = "0",
      receivable = "0";
    if (b.kind === "dividend") {
      if (!b.cash_per_share || b.numerator !== null || b.denominator !== null)
        throw new DomainError("invalid_dividend", "请填写税前每股股息，不填写拆股比例", 422);
      const amount = money(new D(b.cash_per_share).times(quantity));
      if (!amount.gt(0)) throw new DomainError("invalid_dividend", "股息金额不足最小货币单位", 422);
      if (b.payment_status === "paid") cash = amount.toFixed(2);
      else receivable = amount.toFixed(2);
    } else {
      if (b.cash_per_share !== null || b.numerator === null || b.denominator === null)
        throw new DomainError("invalid_split", "请填写完整拆并股比例，不填写股息", 422);
      if (b.payment_status !== "paid" || b.numerator === b.denominator)
        throw new DomainError("invalid_split", "拆并股须有实际比例变化且不使用应收状态", 422);
      if ((quantity * b.numerator) % b.denominator)
        throw new DomainError("fractional_unsupported", "结果含碎股，暂不支持现金替代或截断份额");
      if (lots.some((l) => micros(l.sellable_at) > micros(now)))
        throw new DomainError("unsettled_position", "请等待全部持仓可卖后再核对拆并股");
      quantity = (quantity * b.numerator) / b.denominator;
      if (item.market === "HK" && quantity % item.lot_size)
        throw new DomainError(
          "odd_lot_unsupported",
          "拆并股后产生港股非整手持仓，当前不支持零股报价，未执行调整",
        );
      s.lots = s.lots.filter((l) => l.symbol !== b.symbol);
      s.lots.push({ symbol: b.symbol, quantity, cost, sellable_at: now });
    }
    const a: Adjustment = {
      ...b,
      id: crypto.randomUUID(),
      created_at: now,
      quantity_before: b.expected_quantity,
      quantity_after: quantity,
      cash_delta: cash,
      receivable_amount: receivable,
      currency: item.currency,
      cost_before: cost,
      cost_after: cost,
      paid_at: cash === "0" ? null : now,
    };
    s.cash[item.currency] = total([s.cash[item.currency], cash]);
    s.ledger.push({
      id: crypto.randomUUID(),
      kind: receivable === "0" ? b.kind : "dividend_receivable",
      currency: item.currency,
      amount: cash,
      order_id: null,
      created_at: now,
      note: `调整 ${a.id} ${item.symbol} 生效 ${b.effective_date}；份额 ${b.expected_quantity}→${quantity}；应收 ${receivable}；${b.note}`,
    });
    c.save(s);
    c.run(
      "INSERT INTO adjustments VALUES(?,?,?,?,?,?)",
      a.id,
      s.id,
      item.symbol,
      b.kind,
      b.effective_date,
      JSON.stringify(a),
    );
    c.run("INSERT INTO requests VALUES(?,?,?)", b.request_id, payload, JSON.stringify(a));
    return a;
  });
}
export function pay(store: LedgerStore, id: string, body: unknown, now: string) {
  const b = payment.parse(body),
    payload = "payment:" + id + ":" + JSON.stringify(b);
  return store.atomic((c) => {
    const old = prior(c, b.request_id, payload);
    if (old) return old;
    const s = c.state();
    if (s.id !== b.round_id) throw new DomainError("round_changed", "不能修改归档轮次");
    const [r] = c.all<{ data: string }>("SELECT data FROM adjustments WHERE id=? AND round_id=?", id, s.id);
    if (!r) throw new DomainError("adjustment_missing", "找不到当前轮次的股息记录", 404);
    const a: Adjustment = JSON.parse(r.data);
    if (a.kind !== "dividend" || a.paid_at || !new D(a.receivable_amount).gt(0))
      throw new DomainError("not_receivable", "此记录没有待到账股息");
    const amount = a.receivable_amount;
    a.paid_at = now;
    a.payment_status = "paid";
    a.cash_delta = amount;
    a.receivable_amount = "0";
    s.cash[a.currency] = total([s.cash[a.currency], amount]);
    s.ledger.push({
      id: crypto.randomUUID(),
      kind: "dividend_payment",
      amount,
      order_id: null,
      created_at: now,
      currency: a.currency,
      note: "股息到账 " + id,
    });
    c.run("UPDATE adjustments SET data=? WHERE id=?", JSON.stringify(a), id);
    c.save(s);
    c.run("INSERT INTO requests VALUES(?,?,?)", b.request_id, payload, JSON.stringify(a));
    return a;
  });
}
