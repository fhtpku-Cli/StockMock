import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as market from "../../market";
import { LedgerStore } from "../../store";
import { ledgerState } from "../../state";
import { TradingEngine } from "../engine";
import { orderInput } from "../requests";
import { micros } from "../types";
import truth from "./python-ledger.json";

function syntheticStore() {
  const db = new Database(":memory:");
  return new LedgerStore({
    sql: { exec: (sql, ...args) => db.query(sql).all(...args) as never },
    transactionSync: (cb) => db.transaction(cb)(),
  });
}
// 两端分别生成 UUID。按插入顺序对齐身份，同时验证每条流水关联的确是同一委托。
function normalized(value: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => normalized(v, ids));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalized(v, ids)]));
  if (typeof value === "string") {
    if (/^\d{4}-\d\d-\d\dT/.test(value)) return micros(value);
    if (/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)) {
      if (!ids.has(value)) ids.set(value, "id-" + ids.size);
      return ids.get(value);
    }
  }
  return value;
}
for (const scenario of truth)
  test("逐字段对照 Python 预览、下单、成交、再次撮合与卖出 " + scenario.symbol, async () => {
    const store = syntheticStore();
    store.atomic((c) => {
      c.run("DELETE FROM rounds");
      c.save(ledgerState.parse(scenario.initial));
    });
    let step = scenario.steps[0];
    const engine = new TradingEngine(
      store,
      {
        intraday: async () => [step.quote],
        history: async () => step.history,
        fxRates: async () => step.rates,
      } as never,
      () => market.catalogRules.map((i) => ({ ...i, tradable: true })),
      market,
      undefined,
      () => step.now,
    );
    const expectedIds = new Map<string, string>(),
      actualIds = new Map<string, string>();
    function same(a: unknown, b: unknown) {
      expect(normalized(a, actualIds)).toEqual(normalized(b, expectedIds));
    }
    for (step of scenario.steps) {
      const r = orderInput.parse(step.request);
      same(await engine.preview(r), step.preview);
      const o = await engine.place(r);
      same(o, step.accepted);
      expect((await engine.place(r)).id).toBe(o.id);
      await expect(engine.place({ ...r, quantity: r.quantity + 1 })).rejects.toMatchObject({
        code: "idempotency_conflict",
      });
      engine.process(r.symbol, [step.sample] as never, step.sample.retrieved_at);
      engine.process(r.symbol, [step.sample] as never, step.sample.retrieved_at);
      same(engine.state(), step.state);
      expect((await engine.place(r)).status).toBe("filled");
    }
  });

import { storedOrder } from "../../state";
import { DomainError } from "../../errors";
import { routeTrading } from "../index";
import { gapMarkets, healthRuntime, recordSuccess, runTradeTick } from "../worker";
import { available, sellable } from "../accounting";
import type { MarketProvider, Sample } from "../types";

function setup() {
  const store = syntheticStore(),
    record = truth[0],
    step = record.steps[0];
  store.atomic((c) => {
    c.run("DELETE FROM rounds");
    c.save(ledgerState.parse(record.initial));
  });
  const controls = { now: step.now, quote: { ...step.quote } as Sample, fail: false };
  const provider: MarketProvider = {
    intraday: async () => {
      if (controls.fail) throw new Error("合成行情故障");
      return [controls.quote];
    },
    history: async () => step.history as never,
    fxRates: async () => step.rates as never,
  };
  const create = () =>
    new TradingEngine(
      store,
      provider,
      () => market.catalogRules.map((i) => ({ ...i, tradable: true })),
      market,
      undefined,
      () => controls.now,
    );
  return {
    engine: create(),
    create,
    controls,
    r: orderInput.parse(step.request),
    sample: step.sample as Sample,
    store,
    step,
  };
}
const plus = (s: string, minutes: number) => new Date(Date.parse(s) + 60_000 * minutes).toISOString();

for (const [name, update] of Object.entries({
  零量: { volume: "0" },
  无成交量: { volume: null },
  无完整起点: { interval_start: null },
  错币: { currency: "USD" },
  错来源: { source: "不相符的来源" },
  错证券: { symbol: "OTHER" },
  不可交易: { tradable: false },
  未来取得: { retrieved_at: "2026-10-22T02:10:00Z" },
  不足五分钟: { interval_start: "2026-10-22T02:00:00.000001Z" },
}))
  test("无效样本保留资金和原水位 " + name, async () => {
    const { engine, r, sample } = setup();
    const accepted = await engine.place(r);
    engine.process(r.symbol, [{ ...sample, ...update }] as Sample[], sample.retrieved_at);
    expect(engine.state().orders[0]).toEqual(accepted);
    expect(engine.state().ledger).toEqual([]);
  });

test("截止合格样本仍成交；微秒后的撤单水位与二次撮合", async () => {
  const { engine, r, sample } = setup(),
    o = await engine.place(r);
  expect(engine.cancel(o.id, sample.market_time).status).toBe("cancel_pending");
  engine.process(r.symbol, [sample], sample.retrieved_at);
  expect(engine.state().orders[0].status_reason).toContain("撤单未生效");
  expect(engine.state().ledger).toHaveLength(2);
  expect(sellable(engine.state(), r.symbol, sample.retrieved_at)).toBe(0);
  expect(sellable(engine.state(), r.symbol, plus(sample.retrieved_at, 24 * 60))).toBe(100);
  await expect(engine.place({ ...r, request_id: "same-day-sale", side: "sell" })).rejects.toMatchObject({
    code: "insufficient_shares",
  });
});

test("市价保护和涨停不假定成交", async () => {
  const { engine, r, sample } = setup();
  const o = await engine.place({ ...r, order_type: "market", limit_price: null });
  expect(o.price_bound).toBe("102.00");
  engine.process(r.symbol, [{ ...sample, price: "103" }], sample.retrieved_at);
  expect(engine.state().orders[0].status).toBe("terminated");
  expect(engine.state().ledger).toHaveLength(0);
  const upper = await engine.place({ ...r, request_id: "upper-limit-buy", limit_price: "110" });
  engine.process(r.symbol, [{ ...sample, price: upper.daily_upper! }], sample.retrieved_at);
  expect(engine.state().orders[1].status).toBe("accepted");
});

test("并发享用同一份可用资金只能接受一笔", async () => {
  const { engine, r } = setup();
  const results = await Promise.allSettled(
    ["first", "second"].map((s) => engine.place({ ...r, request_id: "concurrent-" + s, quantity: 6000 })),
  );
  expect(results.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  const rejection = results.find((v) => v.status === "rejected");
  expect(rejection?.reason.code).toBe("insufficient_funds");
  expect(available(engine.state(), "CNY").gte(0)).toBe(true);
});

test("受理回执、已归档订单、新旧字段默认值和最终拒绝", async () => {
  const { engine, store, r } = setup(),
    o = await engine.place(r);
  store.atomic((c) => {
    const state = c.state();
    state.archived_at = state.created_at;
    state.orders[0].status = "cancelled";
    c.save(state);
    c.save(ledgerState.parse({ id: "next", created_at: state.created_at }));
    const old = {
      request_id: r.request_id,
      symbol: r.symbol,
      side: r.side,
      quantity: r.quantity,
      limit_price: "100.000",
      reason: r.reason,
    };
    c.run("UPDATE requests SET payload=? WHERE id=?", JSON.stringify(old), r.request_id);
  });
  const call = (p: string) => routeTrading(new Request("https://test.invalid" + p), engine);
  expect((await (await call("/api/orders/receipts/" + r.request_id))!.json()).status).toBe("cancelled");
  expect((await engine.place(r)).id).toBe(o.id);
  const bad = { ...r, request_id: "bad-recovery-number", quantity: 1 };
  await expect(engine.place(bad, engine.clock(), true)).rejects.toMatchObject({ code: "order_receipt_rejected" });
  await expect(engine.place(bad)).rejects.toMatchObject({ code: "order_receipt_rejected" });
  expect(engine.state().orders).toHaveLength(0);
});

test("重复区间整批拒绝，单事务触发错误回滚资金、流水和回执", async () => {
  const { engine, r, sample, store } = setup();
  const first = await engine.place(r);
  expect(() => engine.process(r.symbol, [sample, sample], sample.retrieved_at)).toThrow("重复市场区间");
  expect(engine.state().orders[0]).toEqual(first);
  const duplicateRequest = { ...r, request_id: "rollback-second" };
  const previous = engine.state();
  expect(() =>
    store.atomic((c) => {
      const s = c.state();
      s.cash.CNY = "0";
      c.save(s);
      c.run("INSERT INTO requests VALUES(?,?,?)", r.request_id, "x", "x");
    }),
  ).toThrow();
  expect(engine.state()).toEqual(previous);
  expect((await engine.place(duplicateRequest)).status).toBe("accepted");
});

test("故障计时跨实例续接，20 分钟到点后才按已过截止告终", async () => {
  const { engine, create, r, controls, store } = setup();
  const o = await engine.place(r);
  controls.fail = true;
  const expired = plus(o.expires_at, 60);
  for (let i = 0; i <= 20; i++) {
    controls.now = plus(expired, i);
    const restarted = create();
    await runTradeTick(restarted, async () => {});
    expect(restarted.state().orders[0].status).toBe(i === 20 ? "terminated" : "accepted");
    expect(healthRuntime(restarted).trade_worker.status).toBe("行情异常，按截止规则处理");
  }
  expect(store.snapshot((c) => c.all("SELECT last_success FROM worker_heartbeat"))).toHaveLength(1);
});

test("轮询超过五分钟重新计时，采集失败不推进后台心跳", async () => {
  const { engine, r, controls, store } = setup();
  const order = await engine.place(r);
  controls.now = plus(order.expires_at, 60);
  controls.fail = true;
  await runTradeTick(engine, async () => {});
  const first = engine.checkpoint().failed_since[r.symbol];
  controls.now = plus(controls.now, 6);
  await runTradeTick(engine, async () => {
    throw new DomainError("capture_error", "合成资产异常");
  });
  expect(engine.checkpoint().failed_since[r.symbol]).not.toBe(first);
  const [row] = store.snapshot((c) => c.all("SELECT last_success FROM worker_heartbeat"));
  expect(micros(String(row.last_success))).toBe(micros(first));
});
for (const [start, end, want] of [
  ["2026-10-29T05:30:00Z", "2026-10-29T05:36:00Z", ["CN", "HK"]],
  ["2026-10-29T13:30:00Z", "2026-10-29T13:36:00Z", ["US"]],
  ["2026-11-02T14:30:00Z", "2026-11-02T14:36:00Z", ["US"]],
  ["2026-10-31T03:00:00Z", "2026-10-31T03:30:00Z", []],
] as const)
  test("断档交易所交集 " + start, () => {
    const { store } = setup();
    expect(gapMarkets(start, end)).toEqual([...want]);
    recordSuccess(store, start);
    recordSuccess(store, end);
    const rows = store.snapshot((c) => c.all("SELECT markets FROM worker_gaps"));
    expect(rows.map((r) => JSON.parse(String(r.markets)))).toEqual(want.length ? [[...want]] : []);
  });
