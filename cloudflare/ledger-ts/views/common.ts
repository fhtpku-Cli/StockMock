import { ledgerState, type LedgerState } from "../state";
import type { LedgerConnection } from "../store";
import { DomainError } from "../errors";
export function paged<T>(rows: T[], q: { offset: number; limit: number }) {
  return {
    items: rows.slice(q.offset, q.offset + q.limit),
    total: rows.length,
    offset: q.offset,
    limit: q.limit,
  };
}
export function readRound(c: LedgerConnection, id?: string | null): LedgerState {
  if (!id) return c.state();
  const [r] = c.all<{ data: string }>("SELECT data FROM rounds WHERE id=?", id);
  if (!r) throw new DomainError("round_missing", "练习轮次不存在", 404);
  return ledgerState.parse(JSON.parse(r.data));
}

export function pythonIso(s: string): string {
  return s
    .replace(/\.(\d+)(?=Z|[+-]\d\d:\d\d$)/, (_, f: string) => (Number(f) ? "." + f.padEnd(6, "0") : ""))
    .replace(/Z$/, "+00:00");
}
