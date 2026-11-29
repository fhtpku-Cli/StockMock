import { DomainError } from "../errors";
import type { LedgerStore, LedgerConnection } from "../store";
import { D } from "../trading/accounting";
import { micros, previousMicro, type Sample, type Item } from "../trading/types";
import { isOpen } from "../market/calendar";
import { loadPlan, roundPlans, pending, type Plan } from "./plans";
import { dateInBeijing, csvRows, safeCell } from "./cash";
import { pythonIso } from "./snapshots";
import type { WorkerView } from "./portfolio";

type Condition = "review_due" | "target" | "stop";
export interface Alert {
  id: string;
  round_id: string;
  plan_id: string;
  plan_version: number;
  symbol: string;
  condition: Condition;
  message: string;
  created_at: string;
  market_time: string | null;
  price: string | null;
  source: string | null;
  read_at: string | null;
}
interface PlanProvider {
  intraday(symbol: string): Promise<readonly Sample[]>;
}
export const planHealth = (store: LedgerStore): WorkerView =>
  last.get(store) ?? { last_run: null, status: "starting" };
const last = new WeakMap<LedgerStore, WorkerView>();
const running = new WeakSet<LedgerStore>();
function alert(
  c: LedgerConnection,
  plan: Plan,
  condition: Condition,
  text: string,
  at: string,
  quote?: Sample,
) {
  const a: Alert = {
    id: crypto.randomUUID(),
    round_id: plan.round_id,
    plan_id: plan.id,
    plan_version: plan.version,
    symbol: plan.symbol,
    condition,
    message: text,
    created_at: at,
    market_time: quote?.market_time ?? null,
    price: quote?.price ?? null,
    source: quote?.source ?? null,
    read_at: null,
  };
  c.run(
    "INSERT INTO plan_alerts VALUES(?,?,?,?,?,?) ON CONFLICT(plan_id,version,condition) DO NOTHING",
    a.id,
    a.round_id,
    a.plan_id,
    a.plan_version,
    a.condition,
    JSON.stringify(a),
  );
}
function stillActive(c: LedgerConnection, p: Plan) {
  const current = loadPlan(c, p.id);
  return c.state().id === p.round_id && current.status === "active" && current.version === p.version;
}
export async function pollPlans(
  store: LedgerStore,
  catalog: readonly Item[],
  provider: PlanProvider,
  paused: ReadonlySet<string> = new Set(),
  clock = () => new Date().toISOString(),
) {
  if (running.has(store)) return;
  running.add(store);
  try {
    const now = clock();
    const { plans, cursor } = store.snapshot((c) => ({
      plans: roundPlans(c, c.state().id).filter((p) => p.status === "active"),
      cursor: Number(c.all("SELECT value FROM runtime_state WHERE name='plan_cursor'")[0]?.value ?? 0),
    }));
    for (const p of plans)
      if (p.review_date && p.review_date <= dateInBeijing(now))
        store.atomic((c) => {
          if (stillActive(c, p))
            alert(c, p, "review_due", "已到计划复盘日期 " + p.review_date + "（北京时间）", now);
        });
    const start = plans.length ? cursor % plans.length : 0;
    const slice = [...plans.slice(start), ...plans.slice(0, start)].slice(0, 16);
    for (const p of slice) {
      let sample: Sample | undefined;
      if (!paused.has(p.symbol)) {
        try {
          const samples = await provider.intraday(p.symbol);
          sample = samples.reduce<Sample | undefined>(
            (a, b) => (!a || micros(b.market_time) > micros(a.market_time) ? b : a),
            undefined,
          );
          const item = catalog.find((i) => i.symbol === p.symbol);
          if (
            !item ||
            !sample?.interval_start ||
            !isOpen(item, sample.interval_start) ||
            !isOpen(item, previousMicro(sample.market_time))
          )
            sample = undefined;
        } catch {
          sample = undefined;
        }
      }
      const checked = clock(),
        q = sample,
        obs = pending();
      obs.checked_at = checked;
      obs.status = "unavailable";
      obs.message = "行情缺失或来源失败，暂不能判断到价";
      if (q) {
        const t = micros(q.market_time),
          r = micros(q.retrieved_at),
          n = micros(checked),
          s = q.interval_start ? micros(q.interval_start) : NaN;
        const ok =
          new D(q.price).isFinite() &&
          new D(q.price).gt(0) &&
          !!q.volume &&
          new D(q.volume).isFinite() &&
          new D(q.volume).gt(0) &&
          q.symbol === p.symbol &&
          q.currency === p.currency &&
          q.tradable &&
          q.source.trim() &&
          s < t &&
          t - s <= 300_000_000 &&
          t <= r &&
          r <= n &&
          n - t <= 1_200_000_000;
        obs.price = new D(q.price).isFinite() ? q.price : null;
        obs.market_time = q.market_time;
        obs.source = q.source;
        obs.status = ok ? "valid" : "unavailable";
        obs.message = ok
          ? "已观察到有效延迟样本，不代表精准触价"
          : "报价未来、过期、停牌或未核验，暂不能判断到价";
      }
      store.atomic((c) => {
        if (!stillActive(c, p)) return;
        c.run(
          "INSERT INTO plan_monitoring VALUES(?,?,?) ON CONFLICT(plan_id) DO UPDATE SET version=excluded.version,data=excluded.data",
          p.id,
          p.version,
          JSON.stringify(obs),
        );
        if (obs.status !== "valid" || !q) return;
        for (const condition of ["target", "stop"] as const) {
          const threshold = condition === "target" ? p.target_price : p.stop_price;
          if (
            threshold !== null &&
            (condition === "target" ? new D(q.price).gte(threshold) : new D(q.price).lte(threshold))
          ) {
            const label = condition === "target" ? "目标参考价" : "止损参考价";
            alert(
              c,
              p,
              condition,
              `观察到有效样本达到当时${label} ${threshold} ${p.currency}；仅供复盘，不自动交易，不代表精准触价`,
              checked,
              q,
            );
          }
        }
      });
    }
    const next = plans.length ? (start + slice.length) % plans.length : 0;
    store.atomic((c) =>
      c.run(
        "INSERT INTO runtime_state VALUES('plan_cursor',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        String(next),
      ),
    );
    last.set(store, { last_run: clock(), status: "running" });
  } catch (error) {
    last.set(store, { last_run: clock(), status: "计划观察暂不可用，下轮重试" });
    throw error;
  } finally {
    running.delete(store);
  }
}
export function alerts(c: LedgerConnection, round: string): Alert[] {
  return c
    .all<{ data: string }>("SELECT data FROM plan_alerts WHERE round_id=? ORDER BY rowid DESC", round)
    .map((row) => JSON.parse(row.data));
}
export function markRead(store: LedgerStore, id: string, now: string) {
  return store.atomic((c) => {
    const [row] = c.all<{ data: string }>("SELECT data FROM plan_alerts WHERE id=?", id);
    if (!row) throw new DomainError("alert_missing", "提示不存在", 404);
    const a: Alert = JSON.parse(row.data);
    if (a.round_id !== c.state().id) throw new DomainError("archived_alert", "归档提示只读");
    if (!a.read_at) {
      a.read_at = now;
      c.run("UPDATE plan_alerts SET data=? WHERE id=?", JSON.stringify(a), id);
    }
    return a;
  });
}
export function alertsCsv(items: Alert[]) {
  return csvRows(
    [
      [
        "提示编号",
        "轮次",
        "计划编号",
        "计划版本",
        "证券",
        "条件",
        "说明",
        "产生时间",
        "市场样本时间",
        "样本价格",
        "来源",
        "已读时间",
      ],
      ...items.map((a) =>
        [
          a.id,
          a.round_id,
          a.plan_id,
          String(a.plan_version),
          a.symbol,
          a.condition,
          a.message,
          pythonIso(a.created_at),
          a.market_time ? pythonIso(a.market_time) : null,
          a.price,
          a.source,
          a.read_at ? pythonIso(a.read_at) : null,
        ].map((v) => safeCell(v ?? "未记录")),
      ),
    ],
    "alerts.csv",
  );
}
