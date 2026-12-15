import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { InstrumentRegistry } from "../instruments";
import { LedgerStore } from "../store";
import { MarketClient } from "./client";
import { quoteChange } from "./change";
import { parseObservation } from "./discovery";

function store() {
  const db = new Database(":memory:");
  return new LedgerStore({
    sql: { exec: (sql, ...args) => db.query(sql).all(...args) as never },
    transactionSync: (fn) => db.transaction(fn)(),
  });
}
const symbol = "600028.SS",
  now = "2026-11-27T12:00:00Z";
const observed = {
  symbol,
  name: "中国石化",
  market: "CN",
  currency: "CNY",
  kind: "stock",
  provider_code: "sh600028",
};

test("旧观察记录在移出自选后仍可查，历史的定稿状态使用实际取得日判定", async () => {
  const db = store();
  db.atomic((c) => c.run("INSERT INTO observations VALUES(?,?)", symbol, JSON.stringify(observed)));
  const registry = new InstrumentRegistry(db, "", () => Date.parse(now));
  const client = new MarketClient(
    {
      async fetch() {
        return Response.json({
          code: 0,
          data: {
            sh600028: {
              day: ["2026-11-26", "2026-11-27", "2026-11-28"].map((day) => [
                day,
                "10",
                "10",
                "11",
                "9",
                "10",
              ]),
            },
          },
        });
      },
    },
    () => Date.parse(now),
  );
  async function call(path: string, method = "GET", payload?: unknown) {
    const response = await registry.route(
      new Request("http://local" + path, { method, body: payload ? JSON.stringify(payload) : undefined }),
      client,
    );
    return response!.json();
  }
  expect(await call("/api/watchlist", "POST", { symbol })).toEqual({ ok: true });
  expect(await call("/api/watchlist/" + symbol, "DELETE")).toEqual({ ok: true });
  expect(await call("/api/instruments/" + symbol)).toEqual(parseObservation(observed));
  expect(
    ((await call("/api/instruments/" + symbol + "/history")) as { complete: boolean }[]).map(
      (i) => i.complete,
    ),
  ).toEqual([true, false, false]);
  const calendar = await registry.route(new Request("http://local/api/markets/HK/session"), client);
  expect(calendar!.headers.get("cache-control")).toBe("no-store");
  expect(await registry.route(new Request("http://local/api/markets/HK/unknown"), client)).toBe(null);
});

test("涨跌按原报价的小数位输出，未开市/非交易日/缺昨收分别保留原状态", () => {
  const quote = { price: "101.00", market_time: "2026-11-27T07:00:00Z" };
  expect(quoteChange("CN", quote, "100.00")).toEqual({
    change: "1.00",
    previous_close: "100.00",
    change_percent: "1.00",
    change_day: "2026-11-27",
    change_base_day: "2026-11-26",
    change_status: "available",
  });
  expect(quoteChange("CN", quote, null).change_status).toBe("no_previous_close");
  expect(quoteChange("CN", { ...quote, market_time: "2026-11-27T01:00:00Z" }, "100").change_status).toBe(
    "pre_open",
  );
  expect(quoteChange("CN", { ...quote, market_time: "2026-11-29T07:00:00Z" }, "100").change_status).toBe(
    "unknown",
  );
});
test("并发核验失败共享同一业务错误，后续核验仍可重新开始", async () => {
  const registry = new InstrumentRegistry(store(), "");
  let reads = 0;
  const src = new MarketClient({
    async fetch() {
      reads++;
      await Bun.sleep(5);
      return new Response('v_hint="sh~512678~ETF~etf~ETF";');
    },
  });
  const attempt = () =>
    registry.route(new Request("http://local/api/instruments/512678.SS/enable", { method: "POST" }), src);
  const all = await Promise.allSettled([attempt(), attempt(), attempt()]);
  for (const result of all) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected")
      expect(result.reason).toMatchObject({ code: "unverified_etf_rules", status: 409 });
  }
  expect(reads).toBe(1);
  await expect(attempt()).rejects.toMatchObject({ code: "unverified_etf_rules" });
});

test("限价参考按证券价位精确代填，过期、超出价位和仅观察报价不代填", async () => {
  const clock = () => Date.parse("2026-11-27T02:00:00Z");
  const registry = new InstrumentRegistry(store(), "", clock);
  async function reference(symbol: string, amount: string, time = "20261127100000") {
    const fields = Array<string>(31).fill("");
    fields[3] = amount;
    fields[4] = "10";
    fields[30] = time;
    const client = new MarketClient({
      async fetch() {
        return new Response('v_' + registry.rule(symbol).provider_code + '="' + fields.join("~") + '";');
      },
    }, clock);
    const response = await registry.route(new Request("http://local/api/instruments/" + symbol + "/quote"), client);
    if (!response) throw Error("报价路由缺失");
    return response.json();
  }
  expect(await reference("600519.SS", "10.500")).toMatchObject({ price: "10.500", limit_reference: "10.50" });
  expect(await reference("600519.SS", "11.01")).toMatchObject({ limit_reference: null });
  expect(await reference("600519.SS", "10.501")).toMatchObject({ limit_reference: null });
  expect(await reference("510300.SS", "10.501")).toMatchObject({ limit_reference: "10.501" });
  expect(await reference("510300.SS", "10.500", "20261127093000")).toMatchObject({ is_stale: true, limit_reference: null });
  expect(await reference("0700.HK", "10.50", "2026/11/27 10:00:00")).toMatchObject({ is_stale: false, limit_reference: null });
  expect(await reference("AAPL", "0.7891", "2026-11-25 16:00:00")).toMatchObject({ limit_reference: "0.7891" });
});
