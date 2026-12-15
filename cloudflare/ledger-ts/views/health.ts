import { setting } from "../maintenance";
import type { LedgerStore } from "../store";
import { FIVE_MIN, micros } from "../trading/types";
import { pythonIso } from "./common";

const DAY = 86_400_000;

export function backupHealth(store: LedgerStore, now: string, dailyBackup?: string) {
  const last_date = setting(store, "backup_day");
  if (dailyBackup === "off") return { last_date, status: "off" } as const;
  // 北京时间 04:00 起要求当天已备份，此前至少要有昨天的备份。
  const beijing = Date.parse(now) + 8 * 3_600_000;
  const due = new Date(beijing - 4 * 3_600_000).toISOString().slice(0, 10);
  return { last_date, status: last_date && last_date >= due ? "ok" : "overdue" } as const;
}

export function gapWindow(now: string) {
  return [pythonIso(new Date(Date.parse(now) - 7 * DAY).toISOString()), pythonIso(now)] as const;
}

export function heartbeat(store: LedgerStore, now: string, held: boolean, dailyBackup?: string) {
  const { last, count } = store.snapshot((c) => ({
    last: c.all<{ last_success: string }>("SELECT last_success FROM worker_heartbeat WHERE id=1")[0],
    count: c.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM worker_gaps WHERE ended_at>=? AND ended_at<=?",
      ...gapWindow(now),
    )[0].n,
  }));
  const elapsed = last ? micros(now) - micros(last.last_success) : NaN;
  const age = Number.isFinite(elapsed) ? Math.max(0, elapsed) : null;
  return {
    status: held ? "maintenance" : age === null || age > FIVE_MIN ? "stale" : "ok",
    heartbeat_age_seconds: age === null ? null : Math.floor(age / 1_000_000),
    backup_status: backupHealth(store, now, dailyBackup).status,
    gap_count_7d: count,
  };
}
