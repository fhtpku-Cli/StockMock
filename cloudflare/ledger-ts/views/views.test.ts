import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as market from "../market";
import { LedgerStore } from "../store";
import { routeViews } from "./index";
import { capture } from "./sampling";
import { ledgerPage } from "./cash";
import { saveSetting } from "../maintenance";
import { heartbeat } from "./health";

function isolated() {
  const db = new Database(":memory:");
  const store = new LedgerStore({
    sql: { exec: (sql, ...args) => db.query(sql).all(...args) },
    transactionSync: (fn) => db.transaction(fn)(),
  });
  const now = "2026-11-25T02:00:00Z";
  const context = {
    catalog: market.catalogRules,
    calendar: { ...market, tickSize: market.tickSize },
    now: () => now,
    market: {
      quote: async () => {
        throw Error("无受控报价");
      },
      fxRates: async () => [],
    },
  };
  async function request(path: string, body?: unknown) {
    const req = new Request("https://synthetic.invalid" + path, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await routeViews(req, store, context);
    if (!result) throw Error("路由缺失");
    return result.json();
  }
  return { store, now, context, request };
}

test("健康检查与公开心跳按北京时间 04:00 判断备份，跨年时仍要求昨天已完成", async () => {
  const { store, context, request } = isolated();
  let now = "2026-12-31T19:59:59.999Z";
  context.now = () => now;
  const check = async (last_date: string | null, status: string) => {
    expect((await request("/api/health")).backup).toEqual({ last_date, status });
    expect(heartbeat(store, now, false).backup_status).toBe(status);
  };
  await check(null, "overdue");
  store.atomic((c) => saveSetting(c, "backup_day", "2026-12-30"));
  await check("2026-12-30", "overdue");
  store.atomic((c) => saveSetting(c, "backup_day", "2026-12-31"));
  await check("2026-12-31", "ok");
  now = "2026-12-31T20:00:00.000Z";
  await check("2026-12-31", "overdue");
  store.atomic((c) => saveSetting(c, "backup_day", "2027-01-01"));
  await check("2027-01-01", "ok");
});

test("心跳仅超过 300 秒才过期，维护优先，近七天中断次数与登录接口一致", async () => {
  const { store, now, request } = isolated();
  store.atomic((c) => {
    c.run("INSERT INTO worker_heartbeat VALUES(1,?)", "2026-11-25T01:55:00+00:00");
    for (const day of [17, 18, 19, 20, 21, 22, 23, 26]) {
      const start = "2026-11-" + day + "T01:50:00+00:00";
      const end = "2026-11-" + day + "T02:00:00+00:00";
      c.run("INSERT INTO worker_gaps VALUES(?,?,?,?,?)", start, start, end, '["CN"]', "paused_or_down");
    }
  });
  expect(heartbeat(store, now, false)).toEqual({
    status: "ok", heartbeat_age_seconds: 300, backup_status: "overdue", gap_count_7d: 6,
  });
  const health = await request("/api/health");
  expect(health.gap_count_7d).toBe(6);
  expect(health.recent_gaps).toHaveLength(5);
  expect(heartbeat(store, "2026-11-25T02:00:00.001Z", false).status).toBe("stale");
  expect(heartbeat(store, now, true).status).toBe("maintenance");
});

test("轮次归档后原请求可重取，新写入留在新轮次", async () => {
  const { request } = isolated();
  const [first] = await request("/api/rounds");
  const note = await request("/api/journal", { text: "复盘笔记" });
  const reset = { request_id: "synthetic-new-round", confirmation: "重新开始" };
  const fresh = await request("/api/rounds/reset", reset);
  expect(await request("/api/rounds/reset", reset)).toEqual(fresh);
  expect(await request("/api/journal")).toEqual([]);
  expect((await request("/api/rounds/" + first.id + "/journal")).items).toEqual([note]);
});

test("今日盈亏只比较同轮北京时间当日完整估值，计入汇率并拒绝过期汇率", async () => {
  const { store, context, request } = isolated();
  let now = "2026-11-24T16:00:30Z";
  let rate = "7";
  let stale = false;
  context.now = () => now;
  const fx = async () => [{
    currency: "USD" as const, cny_per_unit: rate, source: "test",
    market_time: stale ? "2026-11-10T00:00:00Z" : now, retrieved_at: now,
  }];
  Object.assign(context.market, { fxRates: fx });
  store.atomic((c) => {
    const state = c.state();
    state.cash.USD = "1000.00";
    state.cash.CNY = "993000.00";
    c.save(state);
  });
  const daily = async () => (await request("/api/portfolio")).daily_change;
  expect(await daily()).toBeNull();
  await capture(store, context, now, () => now);
  const since = now;
  now = "2026-11-25T01:00:00Z";
  rate = "7.5";
  expect(await daily()).toEqual({ since, amount_cny: "500.00", percent: "0.05" });
  rate = "6.5";
  expect(await daily()).toEqual({ since, amount_cny: "-500.00", percent: "-0.05" });
  stale = true;
  expect(await daily()).toBeNull();
  now = "2026-11-25T16:00:00Z";
  await capture(store, context, now, () => now);
  stale = false;
  expect(await daily()).toBeNull();
  await capture(store, context, now, () => now);
  expect(await daily()).toEqual({ since: now, amount_cny: "0.00", percent: "0.00" });
  await request("/api/rounds/reset", { request_id: "daily-new-round", confirmation: "重新开始" });
  expect(await daily()).toBeNull();
});

test("当日不完整观察可补齐一次，保留首次失败和同一条记录编号", async () => {
  const { store, now, context, request } = isolated();
  store.atomic((c) => {
    const s = c.state();
    s.lots.push({ symbol: "000001.SZ", quantity: 100, cost: "1000.00", sellable_at: now });
    c.save(s);
  });
  await capture(store, context, now, () => now);
  const [first] = await request("/api/snapshots");
  expect(first.status).toBe("missing");
  const good = {
    ...context,
    market: {
      ...context.market,
      quote: async (symbol: string) => ({
        symbol,
        price: "10.50",
        currency: "CNY" as const,
        source: "test",
        market_time: now,
        retrieved_at: now,
        volume: null,
        interval_start: null,
        tradable: false,
      }),
    },
  };
  await capture(store, good, now, () => now);
  await capture(store, context, now, () => now);
  const points = await request("/api/snapshots");
  expect(points).toHaveLength(1);
  expect(points[0]).toMatchObject({
    id: first.id,
    status: "complete",
    first_failure: first.first_failure,
    total_assets_cny: "1001050.00",
  });
});

test("追加流水后原分页边界仍定位同一批记录", () => {
  const { store, now } = isolated();
  const state = store.snapshot((c) => c.state());
  const entry = {
    id: "a",
    kind: "fee",
    currency: "CNY" as const,
    amount: "-1.00",
    created_at: now,
    note: "",
    order_id: null,
  };
  state.ledger = [entry];
  const query = {
    start_date: null,
    end_date: null,
    currency: null,
    kind: null,
    boundary: null,
    offset: 0,
    limit: 5,
  };
  const first = ledgerPage(state, query);
  state.ledger.push({ ...entry, id: "b" });
  expect(ledgerPage(state, { ...query, boundary: first.boundary }).items).toEqual(first.items);
});

test("下一次可卖数量合并同时刻批次，保留下一微秒的独立批次", async () => {
  const { store, request } = isolated();
  store.atomic((conn) => {
    const state = conn.state();
    for (const [sellable_at, quantity] of [
      ["2026-11-26T01:30:00.123456Z", 60],
      ["2026-11-26T09:30:00.123456+08:00", 40],
      ["2026-11-26T01:30:00.123457Z", 20],
    ] as const) {
      state.lots.push({ symbol: "600519.SS", cost: "100", sellable_at, quantity });
    }
    conn.save(state);
  });
  const { positions } = await request("/api/portfolio");
  expect(positions[0].sellability).toEqual({
    locked_quantity: 120,
    next_unlock_at: "2026-11-26T01:30:00.123456Z",
    next_unlock_quantity: 100,
  });
});
