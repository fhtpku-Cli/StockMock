import type { LedgerStore } from "../store";
import { dateInBeijing } from "./cash";
import { readValuation, type AssetContext } from "./portfolio";
import type { Snapshot } from "./snapshots";

export async function capture(
  store: LedgerStore,
  ctx: AssetContext,
  started: string,
  clock = () => new Date().toISOString(),
) {
  const day = dateInBeijing(started);
  const existing = store.snapshot((c) => {
    const state = c.state();
    const [r] = c.all<{ data: string }>(
      "SELECT data FROM snapshots WHERE round_id=? AND day=?",
      state.id,
      day,
    );
    return { state, complete: r && JSON.parse(r.data).status === "complete" };
  });
  if (existing.complete) return;
  const { state, valuation, result, status } = await readValuation(store, ctx, started, false);
  const encoded = JSON.stringify(state);
  if (encoded !== JSON.stringify(existing.state)) return;
  const completed = clock();
  if (dateInBeijing(completed) !== day) return;
  const issues = result.composition.issues;
  const point: Snapshot = {
    id: crypto.randomUUID(),
    round_id: state.id,
    day,
    captured_at: completed,
    total_assets_cny: valuation.total,
    pnl_cny: result.pnl_cny,
    status,
    issues,
    price_times: valuation.times,
    first_failure: status === "complete" ? null : { captured_at: completed, status, issues },
  };
  store.atomic((c) => {
    if (JSON.stringify(c.state()) !== encoded || dateInBeijing(clock()) !== day) return;
    const [r] = c.all<{ data: string }>(
      "SELECT data FROM snapshots WHERE round_id=? AND day=?",
      state.id,
      day,
    );
    if (r) {
      const prior: Snapshot = JSON.parse(r.data);
      if (prior.status === "complete" || status !== "complete") return;
      point.id = prior.id;
      point.first_failure = prior.first_failure ?? {
        captured_at: prior.captured_at,
        status: prior.status,
        issues: prior.issues,
      };
    }
    c.run(
      "INSERT INTO snapshots VALUES(?,?,?) ON CONFLICT(round_id,day) DO UPDATE SET data=excluded.data",
      state.id,
      day,
      JSON.stringify(point),
    );
  });
}
