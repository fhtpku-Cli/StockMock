import { InvalidBody, readInput } from "../input";
import { parseFields, positiveDecimal } from "./input";
import { z } from "zod";
import { DomainError } from "../errors";
import { ledgerState, type LedgerState, type PlanSnapshot } from "../state";
import type { LedgerConnection, LedgerStore } from "../store";
import type { Item, TradingCalendar } from "../trading/types";
import { orderView } from "../trading/views";
import { cashStatement, ledgerCsv, ledgerPage, type LedgerQuery, csvRows, safeCell } from "./cash";
import { ensureCurrent, loadPlan, pending, roundPlans, savePlan, type Plan } from "./plans";
import { pythonIso, snapshotCsv, snapshotRange, type Snapshot } from "./snapshots";

import { positionEpisodes } from "./episodes";
import { reviewRoute } from "./reviews";
import { adjust, pay } from "./adjustments";
import { alerts, alertsCsv, markRead, planHealth } from "./alerts";
import { paged, readRound } from "./common";
import { convert } from "./convert";
import { health, portfolio, type AssetContext } from "./portfolio";

export interface ViewContext extends AssetContext {
  readonly dailyBackup?: string;
  catalog: readonly Item[];
  calendar: TradingCalendar;
  now?: () => string;
  paused?: ReadonlySet<string>;
  failures?: Record<string, string>;
}
const pageSchema = z.object({
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const dates = {
  start_date: z.iso.date().nullable().default(null),
  end_date: z.iso.date().nullable().default(null),
};
const ledgerSchema = pageSchema.extend({
  ...dates,
  currency: z.enum(["CNY", "USD", "HKD"]).nullable().default(null),
  kind: z.string().nullable().default(null),
  boundary: z.coerce.number().int().min(0).nullable().default(null),
});
const snapshotSchema = z.object({
  ...dates,
  range: z.enum(["7d", "30d", "90d", "all", "custom"]).default("all"),
});
const noteSchema = z.strictObject({
  text: z.string().min(1).max(10000),
  order_id: z.string().nullable().default(null),
  plan_id: z.string().nullable().default(null),
});
const price = positiveDecimal(4);
const planInput = z.strictObject({
  symbol: z.string().min(1).max(30),
  direction: z.enum(["watch", "buy", "sell"]),
  status: z.enum(["draft", "active", "ended"]).default("draft"),
  reason: z.string().max(2000).default(""),
  target_price: price.nullable().default(null),
  stop_price: price.nullable().default(null),
  review_date: z.iso.date().nullable().default(null),
  invalidation: z.string().max(2000).default(""),
});
const resetInput = z.strictObject({
  request_id: z.string().min(8).max(100),
  confirmation: z.literal("重新开始"),
});
function checkDates(q: { start_date: string | null; end_date: string | null }, raw: Record<string, string>) {
  if (q.start_date && q.end_date && q.start_date > q.end_date)
    throw new InvalidBody([
      { type: "date_order", loc: ["query"], msg: "开始日期不能晚于结束日期", input: raw },
    ]);
}
function plansCsv(rows: Plan[]) {
  const header = [
    "计划编号",
    "轮次",
    "证券",
    "币种",
    "方向",
    "状态",
    "版本",
    "理由",
    "目标参考价",
    "止损参考价",
    "复盘日期（北京时间）",
    "失效条件",
    "创建时间",
    "修改时间",
  ];
  return csvRows(
    [
      header,
      ...rows.map((p) =>
        [
          p.id,
          p.round_id,
          p.symbol,
          p.currency,
          p.direction,
          p.status,
          String(p.version),
          p.reason || null,
          p.target_price,
          p.stop_price,
          p.review_date,
          p.invalidation || null,
          pythonIso(p.created_at),
          pythonIso(p.updated_at),
        ].map((v) => safeCell(v ?? "未记录")),
      ),
    ],
    "plans.csv",
  );
}
export async function routeViews(
  request: Request,
  store: LedgerStore,
  ctx: ViewContext,
): Promise<Response | null> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method,
    q = Object.fromEntries(url.searchParams);
  const now = (ctx.now ?? (() => new Date().toISOString()))();
  const view = (order: LedgerState["orders"][number]) => orderView(order, ctx.catalog, ctx.calendar);
  const json = (value: unknown) => Response.json(value);
  const episodes = /^\/api\/positions\/([^/]+)\/episodes$/.exec(path);
  if (episodes && method === "GET")
    return json(positionEpisodes(store, ctx.catalog, decodeURIComponent(episodes[1]), now));
  const review = await reviewRoute(request, store, ctx, now);
  if (review) return review;
  if (path === "/api/adjustments" && method === "POST")
    return json(adjust(store, ctx.catalog, await readInput(request), now));
  const paymentMatch = /^\/api\/adjustments\/([^/]+)\/pay$/.exec(path);
  if (paymentMatch && method === "POST")
    return json(pay(store, z.uuid().parse(paymentMatch[1]), await readInput(request), now));
  if (path === "/api/portfolio" && method === "GET") return json(await portfolio(store, ctx, now));
  if (path === "/api/health" && method === "GET")
    return json(health(store, now, ctx.worker, ctx.planWorker ?? planHealth(store), ctx.dailyBackup));
  if (path === "/api/fx/convert" && method === "POST") {
    await convert(store, ctx, await readInput(request), now);
    return json(await portfolio(store, ctx, now));
  }
  if (path === "/api/fx" && method === "GET") return json(await ctx.market.fxRates());
  if (path === "/api/rounds" && method === "GET")
    return json(
      store.snapshot((c) =>
        c.all<{ data: string }>("SELECT data FROM rounds ORDER BY rowid DESC").map((r) => {
          const { id, created_at, archived_at } = ledgerState.parse(JSON.parse(r.data));
          return { id, created_at, archived_at };
        }),
      ),
    );
  if (path === "/api/rounds/reset" && method === "POST") {
    const input = resetInput.parse(await readInput(request)),
      payload = "reset:" + JSON.stringify(input);
    return json(
      store.atomic((c) => {
        const [old] = c.all<{ payload: string; response: string }>(
          "SELECT payload,response FROM requests WHERE id=?",
          input.request_id,
        );
        if (old) {
          if (old.payload !== payload)
            throw new DomainError("idempotency_conflict", "请求编号已用于其他操作");
          return JSON.parse(old.response);
        }
        const state = c.state();
        if (state.orders.some((o) => o.status === "accepted" || o.status === "cancel_pending"))
          throw new DomainError("open_orders", "请等待全部挂单结束后再重开练习");
        c.save({ ...state, archived_at: now });
        const fresh = ledgerState.parse({ id: crypto.randomUUID(), created_at: now });
        c.save(fresh);
        const result = { round_id: fresh.id };
        c.run("INSERT INTO requests VALUES(?,?,?)", input.request_id, payload, JSON.stringify(result));
        return result;
      }),
    );
  }
  if (path === "/api/journal" && method === "POST") {
    const body = noteSchema.parse(await readInput(request));
    return json(
      store.atomic((c) => {
        const s = c.state(),
          plan = body.plan_id ? loadPlan(c, body.plan_id) : null,
          order = s.orders.find((o) => o.id === body.order_id);
        if (body.order_id !== null && !order) throw new DomainError("order_missing", "关联委托不存在", 404);
        if (plan) {
          ensureCurrent(s, plan);
          if (order && order.plan_id !== plan.id)
            throw new DomainError("plan_order_mismatch", "计划与关联委托不匹配", 422);
        }
        const note = { id: crypto.randomUUID(), ...body, created_at: now };
        s.journal.push(note);
        c.save(s);
        return note;
      }),
    );
  }
  if ((path === "/api/alerts" || path === "/api/alerts/export.csv") && method === "GET") {
    const rows = store.snapshot((c) => alerts(c, readRound(c, q.round_id).id));
    if (path.endsWith(".csv")) return alertsCsv(rows);
    const selected = rows.filter((a) => q.symbol === undefined || a.symbol === q.symbol),
      unread = z.stringbool().default(false).parse(q.unread_only);
    return json({
      ...paged(
        selected.filter((a) => !unread || a.read_at === null),
        parseFields(pageSchema, q, "query"),
      ),
      unread_count: selected.filter((a) => a.read_at === null).length,
    });
  }
  const alertMatch = /^\/api\/alerts\/([^/]+)\/read$/.exec(path);
  if (alertMatch && method === "POST") return json(markRead(store, z.uuid().parse(alertMatch[1]), now));
  if (path === "/api/plans" && method === "POST") {
    const body = planInput.parse(await readInput(request));
    return json(
      store.atomic((c) => {
        const known = ctx.catalog.find((i) => i.symbol === body.symbol);
        const [row] = known
          ? []
          : c.all<{ data: string }>("SELECT data FROM observations WHERE symbol=?", body.symbol);
        if (!known && !row)
          throw new DomainError("unknown_symbol", "请先将该证券加入自选或完成启用，再记录计划", 404);
        const currency: PlanSnapshot["currency"] = known?.currency ?? JSON.parse(row.data).currency;
        const plan = {
          ...body,
          currency,
          id: crypto.randomUUID(),
          round_id: c.state().id,
          version: 1,
          created_at: now,
          updated_at: now,
          monitoring: pending(),
        };
        savePlan(c, plan);
        return plan;
      }),
    );
  }
  if ((path === "/api/plans" || path === "/api/plans/export.csv") && method === "GET") {
    const status = z.enum(["draft", "active", "ended"]).optional().parse(q.status);
    const rows = store.snapshot((c) => roundPlans(c, readRound(c, q.round_id).id));
    if (path.endsWith("export.csv")) return plansCsv(rows);
    return json(
      paged(
        rows.filter(
          (p) => (q.symbol === undefined || p.symbol === q.symbol) && (!status || p.status === status),
        ),
        parseFields(pageSchema, q, "query"),
      ),
    );
  }
  const planMatch = /^\/api\/plans\/([^/]+)(\/orders)?$/.exec(path);
  if (planMatch && (method === "GET" || (method === "PUT" && !planMatch[2]))) {
    const id = z.uuid().parse(planMatch[1]);
    if (method === "GET")
      return json(
        store.snapshot((c) => {
          const plan = loadPlan(c, id);
          return planMatch[2]
            ? paged(
                readRound(c, plan.round_id)
                  .orders.filter((o) => o.plan_id === id)
                  .reverse()
                  .map(view),
                parseFields(pageSchema, q, "query"),
              )
            : plan;
        }),
      );
    const body = planInput.extend({ version: z.int().positive() }).parse(await readInput(request));
    return json(
      store.atomic((c) => {
        const prior = loadPlan(c, id);
        ensureCurrent(c.state(), prior);
        if (prior.version !== body.version)
          throw new DomainError("plan_conflict", "计划已在另一设备修改，请重新载入后再保存");
        if (prior.status === "ended") throw new DomainError("plan_ended", "已结束计划只读，请创建新计划");
        if (prior.symbol !== body.symbol)
          throw new DomainError("plan_symbol", "计划证券不能修改，请为其他证券创建计划", 422);
        const plan = {
          ...prior,
          ...body,
          version: prior.version + 1,
          updated_at: now,
          monitoring: pending(),
        };
        savePlan(c, plan);
        return plan;
      }),
    );
  }
  if (method !== "GET") return null;
  const archive = /^\/api\/rounds\/([^/]+)(?:\/(.*))?$/.exec(path);
  const action = archive ? (archive[2] ?? "detail") : path.slice(5);
  const actions = [
    "journal",
    "ledger",
    "ledger/page",
    "cash-statement",
    "ledger/export.csv",
    "export.csv",
    "snapshots",
    "snapshots/range",
    "snapshots/export.csv",
    "adjustments",
  ];
  if (
    !path.startsWith("/api/") ||
    (!actions.includes(action) && !(archive && ["detail", "orders"].includes(action)))
  )
    return null;
  return store.snapshot((c) => {
    const s = readRound(c, archive ? z.uuid().parse(archive[1]) : null);
    if (action === "detail")
      return json({
        id: s.id,
        created_at: s.created_at,
        archived_at: s.archived_at,
        cash: s.cash,
        orders: s.orders.slice(-500).reverse().map(view),
        journal: s.journal.slice(-500).reverse(),
        ledger: s.ledger.slice(-500).reverse(),
        truncated: [s.orders, s.journal, s.ledger].some((rows) => rows.length > 500),
      });
    if (action === "orders")
      return json(paged(s.orders.toReversed().map(view), parseFields(pageSchema, q, "query")));
    if (action === "journal" && !archive) return json(s.journal.toReversed());
    if (action === "export.csv") return ledgerCsv(s);
    if (action === "adjustments")
      return json(
        c
          .all<{ data: string }>("SELECT data FROM adjustments WHERE round_id=? ORDER BY rowid", s.id)
          .map((r) => JSON.parse(r.data)),
      );
    if (action.startsWith("snapshots")) {
      const points = c
        .all<{ data: string }>("SELECT data FROM snapshots WHERE round_id=? ORDER BY day", s.id)
        .map((r) => ({ first_failure: null, ...JSON.parse(r.data) }) as Snapshot);
      if (action === "snapshots") return json(points);
      const query = parseFields(snapshotSchema, q, "query");
      checkDates(query, q);
      if (query.range === "custom" && (!query.start_date || !query.end_date))
        throw new InvalidBody([
          { type: "date_required", loc: ["query"], msg: "自定范围需要开始和结束日期", input: q },
        ]);
      const result = snapshotRange(s, points, query, now);
      return action === "snapshots/range" ? json(result) : snapshotCsv(result.items);
    }
    if (action === "ledger" && !archive) return json(s.ledger.toReversed());
    const query: LedgerQuery = parseFields(ledgerSchema, q, "query");
    checkDates(query, q);
    if (action === "cash-statement") return json(cashStatement(s, query));
    return action === "ledger/export.csv" ? ledgerCsv(s, query) : json(ledgerPage(s, query));
  });
}
