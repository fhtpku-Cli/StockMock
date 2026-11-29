import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import * as market from "../../market";
import { LedgerStore } from "../../store";
import { ledgerState } from "../../state";
import { exportLedger, restorePayload } from "../../transfer";
import { convert } from "../../views/convert";
import { routeViews } from "../../views";
import { TradingEngine } from "../engine";
import { orderInput, receipt } from "../requests";
import fixture from "./python-ledger.json";
const directory = process.argv[2];
const step = fixture[0].steps[0],
  now = step.now;
const r = orderInput.parse({
  request_id: "replay-sync-buy",
  symbol: "600519.SS",
  side: "buy",
  quantity: 100,
  limit_price: "100.00",
  reason: "合成计划",
  save_as_plan: true,
  expected_round_id: "synthetic-round",
});
const bad = orderInput.parse({
  request_id: "replay-rejection",
  symbol: "600519.SS",
  side: "buy",
  quantity: 1,
  limit_price: "100.0",
});
const ex = { request_id: "replay-convert", currency: "USD", amount: "5.00", expected_round_id: "synthetic-round" },
  reset = { request_id: "replay-reset", confirmation: "重新开始" };
const stored = (text) => text.slice(text.indexOf("\n") + 1);
async function exercise(fresh) {
  const db = new Database(":memory:");
  const store = new LedgerStore({
    sql: { exec: (sql, ...args) => db.query(sql).all(...args) },
    transactionSync: (cb) => db.transaction(cb)(),
  });
  const ctx = {
    catalog: market.catalogRules.map((i) => ({ ...i, tradable: true })),
    calendar: market,
    now: () => now,
    market: {
      intraday: async () => [step.quote],
      quote: async () => step.quote,
      history: async () => step.history,
      fxRates: async () => step.rates,
    },
  };
  const engine = new TradingEngine(store, ctx.market, () => ctx.catalog, market, undefined, ctx.now);
  if (fresh)
    store.atomic((c) => {
      c.run("DELETE FROM rounds");
      c.save(ledgerState.parse(fixture[0].initial));
    });
  else store.atomic((c) => restorePayload(c, readFileSync(join(directory, "source.ndjson"), "utf8")));
  const before = stored(exportLedger(store));
  const o = await engine.place(r);
  assert.equal(o.plan_id, o.plan_snapshot.id);
  if (fresh) engine.cancel(o.id, now);
  assert.equal((await engine.place(r)).status, "cancelled");
  await convert(store, ctx, ex, now);
  await assert.rejects(engine.place(bad, now, true), { code: "order_receipt_rejected" });
  const resetRound = async () =>
    (
      await routeViews(
        new Request("http://local/api/rounds/reset", { method: "POST", body: JSON.stringify(reset) }),
        store,
        ctx,
      )
    ).json();
  const round = await resetRound();
  assert.deepEqual(await resetRound(), round);
  assert.equal((await engine.place(r)).status, "cancelled");
  await convert(store, ctx, ex, now);
  for (const op of [ex, reset]) {
    assert.throws(() => store.snapshot((c) => receipt(c, op.request_id)), { code: "order_receipt_missing" });
    await assert.rejects(engine.place({ ...r, request_id: op.request_id }), { code: "idempotency_conflict" });
  }
  assert.equal(
    store.snapshot((c) => c.all("SELECT COUNT(*) AS n FROM plans")[0].n),
    1,
  );
  if (fresh) writeFileSync(join(directory, "return.ndjson"), exportLedger(store));
  else assert.equal(before, stored(exportLedger(store)));
  db.close();
  console.log(
    "TypeScript SQLite",
    fresh ? "写入" : "导入并重试",
    "下单同步计划/撤单/换汇/拒绝/重开/历史回执/跨操作编号全部通过",
  );
}
await exercise(false);
await exercise(true);
