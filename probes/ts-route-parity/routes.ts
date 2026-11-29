import entry from "../../cloudflare/entry/index.mjs";
import { Ledger } from "../../cloudflare/ledger-ts";
import { saveSetting } from "../../cloudflare/ledger-ts/maintenance";
import { exportLedger, restorePayload } from "../../cloudflare/ledger-ts/transfer";
import { MarketDataError } from "../../cloudflare/ledger-ts/market";
import { tickSize } from "../../cloudflare/ledger-ts/market";
import * as calendar from "../../cloudflare/ledger-ts/market/calendar";

// 仅用于本机 workerd。业务入口保持 Ledger.fetch；各原用例组装的行情、后台与时钟单独注入。
export class Check extends Ledger {
  async fetch(request: Request) {
    const data = await request.json();
    const store = this.store;
    const archivedOnly = data.archivedOnly;
    function seed(c, payload) {
      if (!archivedOnly) {
        restorePayload(c, payload);
        return;
      }
      // 原用例持有纯归档库，没有活动轮次；只给本地测试复制真实 SQLite 行。
      for (const line of payload.trim().split("\n").slice(1)) {
        const t = JSON.parse(line);
        if (!t.table) continue;
        c.run('DELETE FROM "' + t.table + '"');
        for (const r of t.rows)
          c.run(
            'INSERT INTO "' +
              t.table +
              '" (rowid,' +
              t.columns.join(",") +
              ") VALUES (" +
              r.map(() => "?").join(",") +
              ")",
            ...r,
          );
      }
    }
    store.atomic((c) => {
      seed(c, data.seed);
      saveSetting(c, "mode", "active");
    });
    const app = this.app();
    let currentTime = data.now;
    const remaining = [...data.tape];
    function source(name) {
      return async (...args) => {
        const index = remaining.findIndex(
          (v) => v.name === name && JSON.stringify(v.args) === JSON.stringify(args),
        );
        if (index < 0) throw new Error("没有取得原行情调用：" + name);
        const [entry] = remaining.splice(index, 1);
        if (entry.boundary) original((c) => seed(c, entry.boundary));
        if (entry.error) throw new MarketDataError(entry.error, "原测试受控行情失败");
        return entry.value;
      };
    }
    if (data.path.startsWith("/api/orders")) {
      const times = [data.now, ...(data.engineTimes ?? [])];
      app.engine.clock = () => times.shift() ?? data.now;
      app.engine.catalog = () => data.catalog;
      app.engine.paused = new Set(data.paused);
      app.engine.checkpoint = () => ({ last_tick: null, failed_since: data.failures });
      app.engine.provider = {
        intraday: source("intraday"),
        history: (symbol) => source("history")(symbol),
        fxRates: source("fx_rates"),
      };
      app.engine.valuation = () => null;
    }
    app.viewContext = () => ({
      catalog: data.catalog,
      calendar: { ...calendar, tickSize },
      now: () => currentTime,
      market: { quote: source("quote"), fxRates: source("fx_rates") },
      display: data.display ? { quoteReference: source("quote_reference") } : undefined,
      worker: data.worker,
      planWorker: data.planWorker,
      paused: new Set(data.paused),
      failures: data.failures,
    });
    const base = "https://isolated.test";
    const login = await super.fetch(
      new Request(base + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: this.env.PAPER_PASSWORD }),
      }),
    );
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("测试登录失败");
    if (data.hasSession && data.validSession === false)
      await super.fetch(new Request(base + "/api/auth/logout", { method: "POST", headers: { cookie } }));
    const original = store.atomic.bind(store);
    const transactions = [...(data.transactions ?? [])];
    if (transactions.length || data.transactionTime)
      store.atomic = (fn) => {
        if (data.transactionTime) currentTime = data.transactionTime;
        const before = transactions.shift();
        if (before) original((c) => seed(c, before));
        return original(fn);
      };
    let result;
    try {
      result = await entry.fetch(
        new Request(base + data.path + (data.query ? "?" + data.query : ""), {
          method: data.method,
          headers: {
            "CF-Connecting-IP": "127.0.0.1",
            Host: data.rejectedHost ? "invalid.example" : "isolated.test",
            cookie: data.hasSession ? cookie : "",
            "Content-Type": "application/json",
          },
          body: ["POST", "PUT", "PATCH"].includes(data.method) ? data.body : undefined,
        }),
        { PUBLIC_ORIGIN: base, LEDGER: { getByName: () => ({ fetch: (r) => super.fetch(r) }) } },
      );
    } finally {
      store.atomic = original;
    }
    const raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await result.arrayBuffer());
    return Response.json({
      status: result.status,
      response: raw,
      final: exportLedger(store),
      remaining: remaining.map((x) => x.name),
    });
  }
}
export default {
  fetch(r, e) {
    return e.BOOK.getByName("synthetic").fetch(r);
  },
};
