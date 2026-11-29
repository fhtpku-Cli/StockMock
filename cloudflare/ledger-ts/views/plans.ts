import { DomainError } from "../errors";
import type { LedgerState, PlanSnapshot, StoredOrder } from "../state";
import type { OrderInput } from "../trading/types";
import { dateInBeijing } from "./cash";

export interface PlanConnection {
  all(sql: string, ...values: (string | number | null)[]): Record<string, unknown>[];
  run(sql: string, ...values: (string | number | null)[]): unknown;
}
interface Monitoring {
  status: "pending" | "valid" | "unavailable";
  message: string;
  checked_at: string | null;
  market_time: string | null;
  price: string | null;
  source: string | null;
}
export type Plan = PlanSnapshot & { monitoring: Monitoring };
export const pending = (): Monitoring => ({
  status: "pending",
  message: "等待后台观察",
  checked_at: null,
  market_time: null,
  price: null,
  source: null,
});

export function loadPlan(conn: PlanConnection, id: string): Plan {
  const [row] = conn.all("SELECT data FROM plans WHERE id=?", id);
  if (!row) throw new DomainError("plan_missing", "计划不存在", 404);
  const plan: Plan = JSON.parse(String(row.data));
  const [result] = conn.all(
    "SELECT data FROM plan_monitoring WHERE plan_id=? AND version=?",
    id,
    String(plan.version),
  );
  plan.monitoring = result ? JSON.parse(String(result.data)) : (plan.monitoring ?? pending());
  return plan;
}

export function roundPlans(conn: PlanConnection, roundId: string): Plan[] {
  return conn
    .all("SELECT id FROM plans WHERE round_id=? ORDER BY rowid DESC", roundId)
    .map((row) => loadPlan(conn, String(row.id)));
}

export function ensureCurrent(state: LedgerState, plan: PlanSnapshot) {
  if (state.id !== plan.round_id) throw new DomainError("archived_plan", "归档轮次的计划只读");
}

export function savePlan(conn: PlanConnection, plan: Plan) {
  if (
    plan.status === "active" &&
    conn.all(
      "SELECT id FROM plans WHERE round_id=? AND symbol=? AND status='active' AND id<>? LIMIT 1",
      plan.round_id,
      plan.symbol,
      plan.id,
    ).length
  )
    throw new DomainError("active_plan_exists", "该证券已有进行中计划，请先结束原计划");
  conn.run(
    `INSERT INTO plans VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    status=excluded.status,version=excluded.version,data=excluded.data`,
    plan.id,
    plan.round_id,
    plan.symbol,
    plan.status,
    plan.version,
    JSON.stringify({ ...plan, monitoring: pending() }),
  );
}

function snapshot(conn: PlanConnection, state: LedgerState, request: OrderInput): PlanSnapshot | null {
  if (request.plan_id === null) {
    if (request.plan_version !== null)
      throw new DomainError("plan_required", "计划版本必须与计划编号一起提交", 422);
    return null;
  }
  const { monitoring: _, ...plan } = loadPlan(conn, request.plan_id);
  ensureCurrent(state, plan);
  if (plan.symbol !== request.symbol) throw new DomainError("plan_symbol", "计划与委托证券不一致", 422);
  if (plan.version !== request.plan_version)
    throw new DomainError("plan_conflict", "计划已修改，请重新载入后再次预览");
  if (plan.status === "ended") throw new DomainError("plan_ended", "已结束计划不能关联新委托");
  return plan;
}
const syncConflict = () =>
  new DomainError("plan_sync_conflict", "该证券刚有进行中计划。可带入该计划，或取消同步后重新预览。");
function checkDate(request: OrderInput, now: string) {
  if (request.plan_review_date && request.plan_review_date < dateInBeijing(now))
    throw new DomainError("invalid_review_date", "计划复盘日期不能早于北京时间今天", 422);
}
export function verifyPlan(conn: PlanConnection, state: LedgerState, request: OrderInput, now: string): void {
  checkDate(request, now);
  if (
    request.save_as_plan &&
    conn.all(
      "SELECT id FROM plans WHERE round_id=? AND symbol=? AND status='active' LIMIT 1",
      state.id,
      request.symbol,
    ).length
  )
    throw syncConflict();
  snapshot(conn, state, request);
}

export function attachPlan(
  conn: PlanConnection,
  state: LedgerState,
  request: OrderInput,
  order: StoredOrder,
) {
  let plan: PlanSnapshot | null;
  if (request.save_as_plan) {
    checkDate(request, order.created_at);
    const created: Plan = {
      id: crypto.randomUUID(),
      round_id: state.id,
      symbol: order.symbol,
      currency: order.currency,
      direction: "buy",
      status: "active",
      reason: request.reason,
      target_price: request.target_price,
      stop_price: request.stop_price,
      review_date: request.plan_review_date ?? null,
      invalidation: "",
      version: 1,
      created_at: order.created_at,
      updated_at: order.created_at,
      monitoring: pending(),
    };
    try {
      savePlan(conn, created);
    } catch (error) {
      if (error instanceof DomainError && error.code === "active_plan_exists") throw syncConflict();
      throw error;
    }
    const { monitoring: _, ...fields } = created;
    plan = fields;
  } else plan = snapshot(conn, state, request);
  return { plan_id: plan?.id ?? null, plan_version: plan?.version ?? null, plan_snapshot: plan };
}
