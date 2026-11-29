import { parseFields } from "./input";
import { readInput } from "../input";
import { z } from "zod";
import { DomainError } from "../errors";
import type { LedgerConnection, LedgerStore } from "../store";
import type { Journal, StoredOrder } from "../state";
import { catalogRules } from "../market/rules";
import { orderView } from "../trading/views";
import { micros } from "../trading/types";
import { pythonIso } from "./snapshots";
import { csvRows, safeCell, dateInBeijing, total } from "./cash";
import { paged, readRound } from "./common";
import { roundPlans, type Plan } from "./plans";
import { alerts, type Alert } from "./alerts";
import type { ViewContext } from "./index";

type Kind = "order" | "plan";
const coverage = z.strictObject({
  plan_version: z.int().positive().nullable().default(null),
  filled_order_ids: z.array(z.string()),
  due_review_date: z.iso.date().nullable().default(null),
  latest_conclusion_id: z.string().nullable().default(null),
});
const conclusionInput = z.strictObject({
  request_id: z.uuid(),
  round_id: z.uuid(),
  conclusion: z.string().trim().min(1).max(2000),
  deviation: z.string().trim().max(2000).default(""),
  next_action: z.string().trim().max(2000).default(""),
  coverage,
});
interface Conclusion {
  id: string;
  round_id: string;
  subject_type: Kind;
  subject_id: string;
  conclusion: string;
  deviation: string;
  next_action: string;
  created_at: string;
  coverage: z.infer<typeof coverage>;
}
function context(c: LedgerConnection, ctx: ViewContext, round?: string) {
  const state = readRound(c, round),
    plans = roundPlans(c, state.id).reverse();
  const markets = new Map<string, string>(ctx.catalog.map((i) => [i.symbol, i.market]));
  for (const table of ["observations", "activated_instruments"])
    for (const r of c.all<{ data: string }>("SELECT data FROM " + table)) {
      const v = JSON.parse(r.data);
      markets.set(v.symbol, v.market);
    }
  const conclusions = c
    .all<{ data: string }>("SELECT data FROM review_conclusions WHERE round_id=? ORDER BY rowid", state.id)
    .map((r) => JSON.parse(r.data) as Conclusion);
  return { state, plans, markets, conclusions, alerts: alerts(c, state.id), settings: ctx };
}
type Context = ReturnType<typeof context>;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const desc = (a: string, b: string) => micros(b) - micros(a);
const latest = (rows: string[]) => rows.reduce((a, b) => (micros(b) > micros(a) ? b : a));
function summary(c: Context, plan: Plan | null, orders: StoredOrder[], now: string) {
  const first = orders[0],
    symbol = plan?.symbol ?? first.symbol,
    id = plan?.id ?? first.id,
    kind: Kind = plan ? "plan" : "order";
  const ids = new Set(orders.map((o) => o.id)),
    fills = orders.filter((o) => o.status === "filled"),
    sold = fills.filter((o) => o.side === "sell"),
    bought = fills.filter((o) => o.side === "buy");
  const sum = (os: { quantity: number }[]) => os.reduce((n, o) => n + o.quantity, 0);
  const notes = c.state.journal.filter(
    (n) =>
      (n.plan_id === null && n.order_id !== null && ids.has(n.order_id)) ||
      (plan && n.plan_id === id && (n.order_id === null || ids.has(n.order_id))),
  );
  const due = !!plan?.review_date && plan.review_date <= dateInBeijing(c.state.archived_at ?? now);
  const held = sum(c.state.lots.filter((l) => l.symbol === symbol));
  const descriptions: string[] = [];
  if (plan?.status === "ended") descriptions.push("计划已由本人结束");
  if (fills.length) {
    descriptions.push(`已成交 ${fills.length} 笔`);
    if (sold.length && held) descriptions.push("部分卖出后仍持仓；已实现收益不代表整个计划最终收益");
    else if (held) descriptions.push("本轮该证券仍持仓");
  } else descriptions.push(orders.length ? "尚无成交；撤单判断不计作盈利交易" : "尚无关联委托");
  if (due) descriptions.push("已到复盘日期（北京时间）");
  const conclusions = c.conclusions.filter((x) => x.subject_type === kind && x.subject_id === id),
    last = conclusions.at(-1);
  const cover = {
    plan_version: plan?.version ?? null,
    filled_order_ids: fills.map((o) => o.id).sort(),
    due_review_date: due ? plan!.review_date : null,
    latest_conclusion_id: last?.id ?? null,
  };
  const reasons: string[] = [];
  if (last) {
    if (last.coverage.plan_version !== cover.plan_version) reasons.push("计划版本已变化");
    if (
      JSON.stringify([...new Set(last.coverage.filled_order_ids)].sort()) !==
      JSON.stringify(cover.filled_order_ids)
    )
      reasons.push("有新增已确认成交");
    if (last.coverage.due_review_date !== cover.due_review_date) reasons.push("已到新的约定复盘日期");
  }
  const review_state = last
    ? reasons.length
      ? "needs_update"
      : "reviewed"
    : fills.length || due
      ? "pending"
      : "not_due";
  return {
    id,
    plan,
    legacy_order: plan ? null : orderView(first, catalogRules, c.settings.calendar),
    notes,
    order_count: orders.length,
    filled_count: fills.length,
    bought_quantity: sum(bought),
    sold_quantity: sum(sold),
    remaining_quantity: sum(bought) - sum(sold),
    account_quantity: held,
    realized_pnl:
      sold.length && sold.every((o) => o.realized_pnl !== null)
        ? total(sold.map((o) => o.realized_pnl!))
        : null,
    currency: plan?.currency ?? first.currency,
    status: review_state === "needs_update" ? "pending" : review_state,
    actual_status: descriptions.join("；"),
    subject_type: kind,
    symbol,
    market: c.markets.get(symbol) ?? null,
    created_at: plan?.created_at ?? first.created_at,
    latest_record_at: latest([
      plan?.updated_at ?? first.created_at,
      ...orders.map((o) => o.created_at),
      ...orders.flatMap((o) => (o.confirmed_at ? [o.confirmed_at] : [])),
      ...notes.map((n) => n.created_at),
      ...conclusions.map((x) => x.created_at),
      ...c.alerts.filter((a) => plan && a.plan_id === id).map((a) => a.created_at),
    ]),
    review_state,
    update_reasons: reasons,
    coverage: cover,
  };
}
type Summary = ReturnType<typeof summary>;
function sorted(c: Context, now: string) {
  const grouped = new Map(c.plans.map((p) => [p.id, [] as StoredOrder[]])),
    legacy: StoredOrder[] = [];
  for (const o of c.state.orders) {
    if (o.plan_id === null) legacy.push(o);
    else grouped.get(o.plan_id)?.push(o);
  }
  return [
    ...c.plans.map((p) => summary(c, p, grouped.get(p.id)!, now)),
    ...legacy.map((o) => summary(c, null, [o], now)),
  ].sort(
    (a, b) => desc(a.created_at, b.created_at) || cmp(a.subject_type, b.subject_type) || cmp(a.id, b.id),
  );
}
const query = z.object({
  round_id: z.string().optional(),
  symbol: z.string().optional(),
  market: z.enum(["CN", "HK", "US"]).optional(),
  start_date: z.iso.date().optional(),
  end_date: z.iso.date().optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  plan_status: z.enum(["all", "draft", "active", "ended", "legacy"]).default("all"),
  review_state: z.enum(["all", "todo", "pending", "reviewed", "needs_update", "not_due"]).default("all"),
  cursor: z.string().optional(),
});
type Query = z.infer<typeof query>;
function matches(symbol: string | null, market: string | null, at: string, q: Query) {
  const day = dateInBeijing(at);
  return (
    (!q.symbol || symbol?.toLowerCase().includes(q.symbol.toLowerCase())) &&
    (!q.market || q.market === market) &&
    (!q.start_date || day >= q.start_date) &&
    (!q.end_date || day <= q.end_date)
  );
}
function detail(c: Context, kind: Kind, id: string, now: string, wait: boolean) {
  if (kind === "order" && c.state.orders.some((o) => o.id === id && o.plan_id !== null))
    throw new DomainError("review_plan_required", "有关联计划的委托请在对应计划内复盘");
  const review = sorted(c, now).find((r) => r.subject_type === kind && r.id === id);
  if (!review) throw new DomainError("review_missing", "本轮次中不存在该复盘主体", 404);
  const orders = c.state.orders.filter((o) => (review.plan ? o.plan_id === id : o.id === id));
  return {
    round_id: c.state.id,
    read_only: c.state.archived_at !== null,
    review,
    coverage: review.coverage,
    orders: orders.map((o) =>
      orderView(
        o,
        c.settings.catalog,
        c.settings.calendar,
        wait && c.state.archived_at === null
          ? { now, paused: c.settings.paused, failures: c.settings.failures }
          : undefined,
      ),
    ),
    conclusions: c.conclusions.filter((v) => v.subject_type === kind && v.subject_id === id),
  };
}
function journal(c: Context, q: Query, archive: boolean) {
  const rows = c.state.journal
    .map((n) => {
      const p = c.plans.find((p) => p.id === n.plan_id),
        o = c.state.orders.find((o) => o.id === n.order_id);
      let subject: Kind | null = null,
        id: string | null = null,
        sym: string | null = null;
      if (
        !(
          (n.plan_id && !p) ||
          (n.order_id && !o) ||
          (p && o && (o.plan_id !== p.id || o.symbol !== p.symbol))
        )
      ) {
        if (p) {
          subject = "plan";
          id = p.id;
          sym = p.symbol;
        } else if (o) {
          const linked = c.plans.find((p) => p.id === o.plan_id);
          if (o.plan_id === null) {
            subject = "order";
            id = o.id;
            sym = o.symbol;
          } else if (linked && linked.symbol === o.symbol) {
            subject = "plan";
            id = linked.id;
            sym = linked.symbol;
          }
        }
      }
      return {
        ...n,
        symbol: sym,
        market: sym ? (c.markets.get(sym) ?? null) : null,
        review_subject_type: subject,
        review_subject_id: id,
      };
    })
    .filter((n) => matches(n.symbol, n.market, n.created_at, q))
    .sort((a, b) => desc(a.created_at, b.created_at) || cmp(a.id, b.id));
  const result = paged(rows, q);
  if (archive)
    return {
      ...result,
      items: result.items.map(({ id, order_id, plan_id, text, created_at }) => ({
        id,
        order_id,
        plan_id,
        text,
        created_at,
      })),
    };
  return { ...result, round_id: c.state.id, read_only: c.state.archived_at !== null };
}
function filter(rows: Summary[], q: Query) {
  return rows.filter(
    (r) =>
      matches(r.symbol, r.market, r.latest_record_at, q) &&
      (q.plan_status === "all" || q.plan_status === (r.plan?.status ?? "legacy")),
  );
}
function selected(rows: Summary[], q: Query) {
  return rows.filter(
    (r) =>
      q.review_state === "all" ||
      q.review_state === r.review_state ||
      (q.review_state === "todo" && ["pending", "needs_update"].includes(r.review_state)),
  );
}
function workbench(c: Context, all: Summary[], q: Query) {
  const base = filter(all, q),
    rows = selected(base, q),
    counts = { pending: 0, needs_update: 0, reviewed: 0, not_due: 0 };
  for (const r of base) counts[r.review_state as keyof typeof counts]++;
  let tail = rows;
  if (q.cursor !== undefined) {
    let cur: { round_id: string; created_at: string; subject_type: Kind; subject_id: string };
    try {
      cur = z
        .object({
          round_id: z.string(),
          created_at: z.iso.datetime({ offset: true }),
          subject_type: z.enum(["order", "plan"]),
          subject_id: z.string(),
        })
        .parse(JSON.parse(atob(q.cursor.replaceAll("-", "+").replaceAll("_", "/"))));
    } catch {
      throw new DomainError("review_cursor", "分页位置无效，请刷新列表", 422);
    }
    if (cur.round_id !== c.state.id)
      throw new DomainError("review_round_changed", "轮次已变化，请重新载入列表");
    tail = rows.filter(
      (r) =>
        (desc(r.created_at, cur.created_at) ||
          cmp(r.subject_type, cur.subject_type) ||
          cmp(r.id, cur.subject_id)) > 0,
    );
  }
  const items = tail.slice(0, q.limit),
    last = items.at(-1);
  const next_cursor =
    tail.length > q.limit && last
      ? btoa(
          JSON.stringify({
            round_id: c.state.id,
            created_at: last.created_at,
            subject_type: last.subject_type,
            subject_id: last.id,
          }),
        )
          .replaceAll("+", "-")
          .replaceAll("/", "_")
      : null;
  return {
    items,
    total: rows.length,
    round_id: c.state.id,
    read_only: c.state.archived_at !== null,
    counts,
    next_cursor,
    limit: q.limit,
  };
}
type Detail = ReturnType<typeof detail>;
type Fact = {
  id: string;
  type: string;
  record_id: string;
  occurred_at: string | null;
  market_time: string | null;
  order: ReturnType<typeof orderView> | null;
  alert: Alert | null;
  note: Journal | null;
  conclusion: Conclusion | null;
  plan: Plan | null;
};
function facts(c: Context, d: Detail) {
  const rows: Fact[] = [];
  function add(type: string, record_id: string, occurred_at: string | null, extra: Partial<Fact> = {}) {
    rows.push({
      id: type + ":" + record_id,
      type,
      record_id,
      occurred_at,
      market_time: null,
      order: null,
      alert: null,
      note: null,
      conclusion: null,
      plan: null,
      ...extra,
    });
  }
  const p = d.review.plan;
  if (p) {
    add("plan_created", p.id, p.created_at);
    if (micros(p.updated_at) !== micros(p.created_at)) add("plan_updated", p.id, p.updated_at, { plan: p });
  }
  for (const o of d.orders) {
    const order = orderView({ ...o, fill_observation: null }, catalogRules, c.settings.calendar);
    add("order_submitted", o.id, o.created_at, { order });
    if (o.cancel_at) add("cancel_requested", o.id, o.cancel_at, { order });
    if (o.status === "filled")
      add("order_filled", o.id, o.confirmed_at, {
        market_time: o.filled_at,
        order: orderView(o, catalogRules, c.settings.calendar),
      });
    else if (["cancelled", "expired", "terminated"].includes(o.status) && o.confirmed_at)
      add("order_terminal", o.id, o.confirmed_at, { order });
  }
  for (const a of c.alerts)
    if (p && a.plan_id === p.id) add("alert", a.id, a.created_at, { market_time: a.market_time, alert: a });
  for (const n of d.review.notes) add("note", n.id, n.created_at, { note: n });
  for (const x of d.conclusions) add("conclusion", x.id, x.created_at, { conclusion: x });
  return rows.sort(
    (a, b) =>
      (a.occurred_at === null ? Infinity : micros(a.occurred_at)) -
        (b.occurred_at === null ? Infinity : micros(b.occurred_at)) ||
      cmp(a.type, b.type) ||
      cmp(a.record_id, b.record_id),
  );
}
export async function reviewRoute(
  req: Request,
  store: LedgerStore,
  ctx: ViewContext,
  now: string,
): Promise<Response | null> {
  const url = new URL(req.url),
    path = url.pathname,
    m = /^\/api\/reviews\/(plan|order)\/([^/]+)(?:\/(facts|conclusions))?$/.exec(path),
    arc = /^\/api\/rounds\/([^/]+)\/journal$/.exec(path);
  if (
    !m &&
    !arc &&
    !["/api/reviews", "/api/reviews/page", "/api/journal/page", "/api/reviews/export.csv"].includes(path)
  )
    return null;
  const q = parseFields(query, Object.fromEntries(url.searchParams), "query");
  if (q.start_date && q.end_date && q.start_date > q.end_date)
    throw new DomainError("date_range", "开始日期不能晚于结束日期", 422);
  if (m && m[3] === "conclusions" && req.method === "POST") {
    const b = parseFields(conclusionInput, await readInput(req), "body"),
      kind = m[1] as Kind,
      id = z.uuid().parse(m[2]),
      payload = JSON.stringify(b);
    return Response.json(
      store.atomic((conn) => {
        // 等待请求正文或其他写入时可能跨过北京时间午夜。
        const decisionTime = ctx.now?.() ?? new Date().toISOString();
        const [r] = conn.all<{ payload: string; data: string }>(
          "SELECT payload,data FROM review_conclusions WHERE id=?",
          b.request_id,
        );
        let x: Conclusion;
        let c: Context;
        if (r) {
          x = JSON.parse(r.data);
          if (r.payload !== payload || x.subject_id !== id || x.subject_type !== kind)
            throw new DomainError("request_conflict", "相同请求编号不能提交不同内容");
          c = context(conn, ctx, x.round_id);
        } else {
          c = context(conn, ctx, b.round_id);
          const current = detail(c, kind, id, decisionTime, false);
          if (c.state.archived_at !== null || conn.state().id !== b.round_id)
            throw new DomainError("archived_review", "轮次已切换，归档复盘只读；请保留草稿");
          if (JSON.stringify(current.coverage) !== JSON.stringify(b.coverage))
            throw new DomainError("review_conflict", "事实已变化，请刷新后保留草稿重新保存");
          x = {
            id: b.request_id,
            round_id: b.round_id,
            subject_type: kind,
            subject_id: id,
            conclusion: b.conclusion,
            deviation: b.deviation,
            next_action: b.next_action,
            created_at: decisionTime,
            coverage: b.coverage,
          };
          conn.run(
            "INSERT INTO review_conclusions VALUES(?,?,?,?,?,?)",
            x.id,
            x.round_id,
            kind,
            id,
            payload,
            JSON.stringify(x),
          );
          c.conclusions.push(x);
        }
        const saved = detail(c, kind, id, decisionTime, false);
        return { conclusion: x, round_id: saved.round_id, read_only: saved.read_only, review: saved.review };
      }),
    );
  }
  if (req.method !== "GET") return null;
  return store.snapshot((conn) => {
    const c = context(conn, ctx, arc ? z.uuid().parse(arc[1]) : q.round_id);
    if (arc || path === "/api/journal/page") return Response.json(journal(c, q, !!arc));
    if (m) {
      const loaded = detail(c, m[1] as Kind, z.uuid().parse(m[2]), now, !m[3]);
      if (!m[3]) return Response.json(loaded);
      if (m[3] === "facts")
        return Response.json({
          ...paged(facts(c, loaded), q),
          round_id: c.state.id,
          read_only: c.state.archived_at !== null,
        });
      return null;
    }
    const rows = sorted(c, now);
    if (path === "/api/reviews/page") return Response.json(workbench(c, rows, q));
    if (path === "/api/reviews/export.csv") return reviewCsv(c, selected(filter(rows, q), q), q, now);
    const status = z
      .enum(["all", "pending", "reviewed"])
      .default("all")
      .parse(url.searchParams.get("status") ?? undefined);
    return Response.json(
      paged(
        rows.filter((r) => status === "all" || r.status === status),
        q,
      ),
    );
  });
}
function reviewCsv(c: Context, rows: Summary[], q: Query, now: string) {
  const headers = [
    "轮次",
    "计划编号",
    "复盘状态",
    "实际情况",
    "委托编号",
    "证券",
    "币种",
    "方向",
    "委托状态",
    "成交数量",
    "成交价格",
    "费用",
    "已实现原币净收益（仅该卖单）",
    "市场成交时间",
    "确认时间",
    "行情来源",
    "委托当时计划快照",
    "旧委托理由",
    "复盘笔记",
    "记录类型",
    "主体类型",
    "主体ID",
    "计划版本",
    "覆盖事实",
    "结论",
    "偏差",
    "下次行动",
    "记录时间",
    "事实JSON",
  ];
  const entries: string[][] = [headers],
    seen = new Set<string>();
  const cell = (v: string | number | null | undefined) => (v == null ? "未记录" : safeCell(String(v)));
  for (const r of rows) {
    for (const f of facts(c, detail(c, r.subject_type, r.id, now, false))) {
      const o = f.order,
        x = f.conclusion,
        version =
          f.alert?.plan_version ?? o?.plan_version ?? x?.coverage.plan_version ?? f.plan?.version ?? null;
      if (f.note) seen.add(f.note.id);
      const compact = JSON.stringify(f, (k, v) => (k === "waiting" ? undefined : v));
      const values = [
        c.state.id,
        r.plan?.id,
        r.status,
        r.actual_status,
        o?.id,
        r.symbol,
        r.currency,
        o?.side,
        o?.status,
        o?.status === "filled" ? o.quantity : null,
        o?.fill_price,
        o?.fee,
        o?.realized_pnl,
        o?.filled_at ? pythonIso(o.filled_at) : null,
        o?.confirmed_at ? pythonIso(o.confirmed_at) : null,
        o?.source ?? f.alert?.source,
        o?.plan_snapshot ? JSON.stringify(o.plan_snapshot) : null,
        o?.reason,
        f.note?.text,
        f.type,
        r.subject_type,
        r.id,
        version,
        x ? JSON.stringify(x.coverage) : null,
        x?.conclusion,
        x?.deviation,
        x?.next_action,
        f.occurred_at ? pythonIso(f.occurred_at) : null,
        compact,
      ];
      const formatted = values.map(cell);
      for (const i of [10, 11, 12]) if (values[i] != null) formatted[i] = String(values[i]);
      entries.push(formatted);
    }
  }
  if (
    q.symbol === undefined &&
    !q.market &&
    !q.start_date &&
    !q.end_date &&
    q.plan_status === "all" &&
    q.review_state === "all"
  )
    for (const n of c.state.journal)
      if (!seen.has(n.id)) {
        const rec = Array<string>(headers.length).fill("未记录");
        rec[0] = c.state.id;
        rec[18] = safeCell(n.text);
        rec[19] = n.plan_id === null && n.order_id === null ? "independent_note" : "unresolved_note";
        rec[27] = pythonIso(n.created_at);
        rec[28] = JSON.stringify(n);
        entries.push(rec);
      }
  return csvRows(entries, "reviews.csv");
}
