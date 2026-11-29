import { z } from "zod";
import { DomainError } from "../errors";
import type { LedgerConnection, LedgerStore } from "../store";
import { available, D, money } from "../trading/accounting";
import { micros } from "../trading/types";
import { negative, total } from "./cash";
import type { AssetContext } from "./portfolio";
import { pythonIso } from "./snapshots";

const input = z.strictObject({
  request_id: z.string().min(8).max(100),
  currency: z.enum(["USD", "HKD"]),
  amount: z
    .union([z.string(), z.number()])
    .transform(String)
    .refine((v) => {
      try {
        const n = new D(v);
        return n.isFinite() && n.gt(0) && n.decimalPlaces() <= 2 && n.lt("1e13");
      } catch {
        return false;
      }
    }),
  expected_round_id: z.string().max(36).nullable().optional(),
});
export async function convert(store: LedgerStore, ctx: AssetContext, body: unknown, now: string) {
  const req = input.parse(body);
  const core = { request_id: req.request_id, currency: req.currency, amount: req.amount };
  const payload =
    "convert:" +
    JSON.stringify(
      req.expected_round_id == null ? core : { ...core, expected_round_id: req.expected_round_id },
    );
  function done(c: LedgerConnection) {
    const [found] = c.all<{ payload: string }>("SELECT payload FROM requests WHERE id=?", req.request_id);
    if (found && found.payload !== payload)
      throw new DomainError("idempotency_conflict", "请求编号已用于其他操作");
    return !!found;
  }
  const id = store.snapshot((c) => {
    if (done(c)) return null;
    const id = c.state().id;
    if (req.expected_round_id != null && req.expected_round_id !== id)
      throw new DomainError("round_changed", "练习轮次已变化，请刷新后重新操作");
    return id;
  });
  if (!id) return;
  const rate = (await ctx.market.fxRates()).find((r) => r.currency === req.currency);
  if (
    !rate ||
    micros(now) - micros(rate.market_time) > 432_000_000_000 ||
    micros(rate.market_time) > micros(now)
  )
    throw new DomainError("fx_unavailable", "参考汇率不可用或过期");
  store.atomic((c) => {
    if (done(c)) return;
    const s = c.state();
    if (s.id !== id) throw new DomainError("round_changed", "练习轮次已变化，请刷新后重新操作");
    if (available(s, req.currency).lt(req.amount))
      throw new DomainError("insufficient_funds", "可用外币余额不足");
    const cny = money(new D(req.amount).times(rate.cny_per_unit)).toFixed(2);
    const outgoing = negative(req.amount),
      note = `${rate.source} ${pythonIso(rate.market_time)} 汇率 ${rate.cny_per_unit}`;
    s.cash[req.currency] = total([s.cash[req.currency], outgoing]);
    s.cash.CNY = total([s.cash.CNY, cny]);
    s.ledger.push(
      {
        id: crypto.randomUUID(),
        kind: "fx_out",
        currency: req.currency,
        amount: outgoing,
        order_id: null,
        note,
        created_at: now,
      },
      {
        id: crypto.randomUUID(),
        kind: "fx_in",
        currency: "CNY",
        amount: cny,
        order_id: null,
        note,
        created_at: now,
      },
    );
    c.save(s);
    c.run("INSERT INTO requests VALUES(?,?,?)", req.request_id, payload, "{}");
  });
}
