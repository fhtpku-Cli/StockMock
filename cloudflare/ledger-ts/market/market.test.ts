import { expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { hkCategories } from "./hk-catalog";
import { MarketClient, createMarketClients } from "./client";
import { candidateRule, validateRule } from "./admission";
import {
  firstCandidateInterval,
  isOpen,
  priorSessionClose,
  priorSessionDay,
  projectMarket,
  sellableTime,
  sessionOnOrBefore,
  window,
} from "./calendar";
import { parseSearch, mergeSearch } from "./discovery";
import { minutes, historyRows, fxRows, usHistory } from "./parsers";
import { catalogRules, resolveRule, tickSize } from "./rules";

const cn = resolveRule("510300.SS"),
  us = resolveRule("AAPL"),
  hk = resolveRule("0700.HK");
const now = "2026-10-21T22:00:00Z";
const quote = (code: string, time: string) => {
  const f = Array<string>(31).fill("");
  f[3] = "11.230";
  f[4] = "10";
  f[30] = time;
  return "v_" + code + '="' + f.join("~") + '";';
};
const fx = JSON.stringify([
  { date: "2026-10-21", base: "CNY", quote: "USD", rate: 0.125 },
  { date: "2026-10-21", base: "CNY", quote: "HKD", rate: "1.23" },
]);
const history = '{"code":0,"data":{"sh510300":{"day":[["2026-10-20","10","11.230","12","9","80"]]}}}';

test("交易所假日、午休、提前收市、微秒候选和 T+1", () => {
  expect(window(us, "2026-11-26T15:00:00Z")).toEqual(["2026-11-27T14:30:00Z", "2026-11-27T18:00:00Z"]);
  expect(priorSessionClose(us, "2026-11-30T15:00:00Z")).toBe("2026-11-27T18:00:00Z");
  expect(isOpen(cn, "2026-10-21T03:30:00Z")).toBe(false);
  expect(projectMarket("CN", "2026-10-21T06:58:00Z").phase).toBe("unsupported_closing");
  expect(sellableTime(cn, "2026-10-23T02:00:00Z")).toBe("2026-10-26T01:30:00Z");
  expect(firstCandidateInterval(cn, "2026-10-21T01:30:00.000001Z", "2026-10-21T01:40:00Z")).toEqual([
    "2026-10-21T01:35:00Z",
    "2026-10-21T01:40:00Z",
  ]);
  expect(tickSize(hk, "10")).toBe("0.005");
  expect(tickSize(hk, "10.0001")).toBe("0.01");
});
test("A 股年末预挂在次日生效，买入后跨元旦解锁，前收仍取上年末", () => {
  expect(window(cn, "2026-12-30T07:01:00Z")).toEqual(["2026-12-31T01:30:00Z", "2026-12-31T06:57:00Z"]);
  const opening = "2027-01-04T01:30:00Z";
  expect(sellableTime(cn, "2026-12-31T02:00:00Z")).toBe(opening);
  expect(sessionOnOrBefore("CN", opening)).toMatchObject({
    day: "2027-01-04",
    previousDay: "2026-12-31",
    previousClose: "2026-12-31T07:00:00Z",
  });
  expect(priorSessionDay(cn, opening)).toBe("2026-12-31");
});
test("A 股春节前最后交易日收盘后跳过假期和调休周日", () => {
  expect(isOpen(cn, "2027-02-04T06:56:00Z")).toBe(true);
  expect(window(cn, "2027-02-04T06:57:00Z")).toEqual(["2027-02-15T01:30:00Z", "2027-02-15T06:57:00Z"]);
  expect(isOpen(cn, "2027-02-05T02:00:00Z")).toBe(false);
  expect(isOpen(cn, "2027-02-14T02:00:00Z")).toBe(false);
  expect(isOpen(cn, "2027-02-15T01:30:00Z")).toBe(true);
  expect(isOpen(cn, "2027-02-15T03:30:00Z")).toBe(false);
  expect(isOpen(cn, "2027-02-15T05:00:00Z")).toBe(true);
});
test("A 股 2027 年末仍拒绝依赖未知交易日的买入和预挂", () => {
  const unavailable = expect.objectContaining({ code: "calendar_unavailable" });
  expect(() => sellableTime(cn, "2027-12-31T02:00:00Z")).toThrow(unavailable);
  expect(() => window(cn, "2027-12-31T07:01:00Z")).toThrow(unavailable);
});
test("缓存保留实际原取得时刻、每用途独立且单次并发只下载一次", async () => {
  let clock = Date.parse(now),
    reads = 0;
  const binding = {
    async fetch() {
      reads++;
      await Promise.resolve();
      return new Response(quote("usAAPL", "2026-10-21 16:00:00"));
    },
  };
  const client = new MarketClient(binding, () => clock);
  const all = await Promise.all(Array.from({ length: 8 }, () => client.quote("AAPL")));
  expect(reads).toBe(1);
  expect(all[0].retrieved_at).toBe(now);
  expect(all[0].tradable).toBe(false);
  clock += 59000;
  expect((await client.quoteReference(us)).previous_close).toBe("10");
  expect(reads).toBe(1);
  clock += 1000;
  expect((await client.quote(us)).retrieved_at).toBe(new Date(clock).toISOString().replace(".000Z", "Z"));
  expect(reads).toBe(2);
  const clients = createMarketClients(binding);
  await Promise.all([clients.trade, clients.display, clients.plan].map((c) => c.quote(us)));
  expect(reads).toBe(5);
});
test("日线微秒边界触发重新取数、失效时刻和上游错误 TTL", async () => {
  let clock = Date.parse(now),
    reads = 0,
    bad = false;
  const client = new MarketClient(
    {
      async fetch() {
        reads++;
        return bad
          ? Response.json({ code: "http_error", detail: "429" }, { status: 502 })
          : new Response(history);
      },
    },
    () => clock,
  );
  const first = await client.history(cn);
  clock += 1;
  const second = await client.history(cn, now.replace("Z", ".000001Z"));
  expect(reads).toBe(2);
  expect(Date.parse(second[0].retrieved_at) - Date.parse(first[0].retrieved_at)).toBe(1);
  bad = true;
  clock += 3600000;
  await expect(client.history(cn)).rejects.toMatchObject({ code: "http_error", detail: "429" });
  clock += 14999;
  await expect(client.history(cn, "2027-01-01T00:00:00Z")).rejects.toMatchObject({ code: "http_error" });
  expect(reads).toBe(3);
  clock += 1;
  bad = false;
  await client.history(cn);
  expect(reads).toBe(4);
});
test("损坏 SDK 只缓存十五秒，HK 分时明确不可用", async () => {
  let clock = 0,
    reads = 0;
  const c = new MarketClient(
    {
      async fetch() {
        reads++;
        return new Response("changed");
      },
    },
    () => clock,
  );
  await expect(c.history(us)).rejects.toMatchObject({ code: "decoder_source_changed" });
  clock += 14999;
  await expect(c.history(us)).rejects.toMatchObject({ code: "decoder_source_changed" });
  expect(reads).toBe(1);
  clock += 1;
  await expect(c.history(us)).rejects.toMatchObject({ code: "decoder_source_changed" });
  expect(reads).toBe(2);
  await expect(c.intraday(hk)).rejects.toMatchObject({ code: "futu_not_configured" });
  expect(reads).toBe(2);
});
test("区间的精确十进制、重复、未完成、零量及美股开盘标签", () => {
  const cnrow = {
    day: "2026-10-21 10:05:00",
    open: "1",
    high: "12",
    low: "1",
    close: "11.12345678901234567890",
    volume: "50",
  };
  const jsonp = (v: unknown) => "var _data=(" + JSON.stringify(v) + ");";
  expect(minutes(jsonp([cnrow]), cn, now)[0].price).toBe(cnrow.close);
  expect(() => minutes(jsonp([cnrow, cnrow]), cn, now)).toThrow("duplicate_bar");
  expect(minutes(jsonp([{ ...cnrow, volume: "0" }]), cn, now)).toEqual([]);
  const usrow = { d: "2026-10-21 09:35:00", o: "1", h: "1", l: "1", c: "1", v: "1" };
  expect(minutes(jsonp([usrow]), us, now)[0].interval_start).toBe("2026-10-21T13:30:00Z");
  expect(minutes(jsonp([{ ...usrow, d: "2026-10-21 09:30:00" }]), us, now)).toEqual([]);
  expect(() => minutes(jsonp([{ ...usrow, d: "2026-10-21 09:36:00" }]), us, now)).toThrow("invalid_bar_time");
});
test("未复权日线、汇率及无效行", () => {
  expect(historyRows(history, cn, now)[0].close).toBe("11.230");
  expect(() => historyRows(history.replace('"day"', '"qfqday"'), cn, now)).toThrow("history_unavailable");
  expect(fxRows(fx, now).map((r) => r.cny_per_unit)).toEqual(["1", "8", "0.8130081300813008130081300813"]);
  expect(() => fxRows("[]", now)).toThrow("incomplete_fx");
  expect(() =>
    usHistory(
      '[{"date":"2026-10-21T00:00:00+08:00","open":1,"close":1,"high":1,"low":1,"volume":1}]',
      us,
      now,
    ),
  ).toThrow("invalid_daily_date");
});
test("官方 XLSX 引用和港币类别，拒绝声明、损坏及超限", () => {
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const cols = ["A", "C", "D", "Q"],
    values = [
      "Stock Code",
      "Category",
      "Sub-Category",
      "Trading Currency",
      "00700",
      "Equity",
      "Equity Securities",
      "HKD",
      "02800",
      "Exchange Traded Products",
      "Exchange Traded Funds",
      "USD",
    ];
  const make = (prefix = "", badHeader = false) =>
    zipSync({
      "xl/sharedStrings.xml": strToU8(
        prefix +
          '<sst xmlns="' +
          ns +
          '">' +
          values.map((v) => "<si><t>" + v + "</t></si>").join("") +
          "</sst>",
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet xmlns="' +
          ns +
          '"><sheetData>' +
          [
            [0, 1, 2, badHeader ? 11 : 3],
            [4, 5, 6, 7],
            [8, 9, 10, 7],
          ]
            .map(
              (row, i) =>
                "<row>" +
                row.map((v, j) => '<c r="' + cols[j] + (i + 1) + '" t="s"><v>' + v + "</v></c>").join("") +
                "</row>",
            )
            .join("") +
          "</sheetData></worksheet>",
      ),
    });
  expect(Object.fromEntries(hkCategories(make()))).toEqual({ "00700": "stock", "02800": "ETF" });
  expect(() => hkCategories(make("<!DOCTYPE sst>"))).toThrow("invalid_hk_catalog");
  expect(() => hkCategories(make("", true))).toThrow("invalid_hk_catalog");
  expect(() => hkCategories(new Uint8Array(2_000_001))).toThrow("invalid_hk_catalog");
});
test("准入不放行未核验类别与市场，搜索合并保留既有账本别名", () => {
  const flags =
    "v_hint=" +
    JSON.stringify("sh~688981~SMIC~smic~GP-A-KCB^hk~00700~Tencent~tx~GP^us~TQQQ.oq~TQQQ~tqqq~ETF");
  const [star, observe, tqqq] = parseSearch(strToU8(flags));
  expect(candidateRule(star, "2026-10-21")).toMatchObject({
    lot_size: 1,
    min_buy_quantity: 200,
    quantity_step: 1,
    price_limit_ratio: "0.2",
  });
  expect(() => candidateRule(observe)).toThrow("market_observation_only");
  expect(() => candidateRule(tqqq)).toThrow("unverified_etf_rules");
  expect(mergeSearch("00700", catalogRules, [observe]).items.map((i) => i.symbol)).toEqual(["0700.HK"]);
  expect(() => validateRule({ ...cn, settlement_days: 0 })).toThrow("invalid_instrument_rule");
});
