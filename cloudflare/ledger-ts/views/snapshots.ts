import Decimal from "decimal.js";
import { csvRows, dateInBeijing, negative, safeCell, total } from "./cash";

interface Failure {
  captured_at: string;
  status: "stale" | "missing";
  issues: string[];
}
export interface Snapshot {
  id: string;
  round_id: string;
  day: string;
  captured_at: string;
  total_assets_cny: string | null;
  pnl_cny: string | null;
  status: "complete" | "stale" | "missing";
  issues: string[];
  price_times: Record<string, string>;
  first_failure: Failure | null;
}
export interface SnapshotQuery {
  range: "all" | "7d" | "30d" | "90d" | "custom";
  start_date: string | null;
  end_date: string | null;
}
const dayNumber = (s: string) => Date.parse(s + "T00:00:00Z") / 86_400_000;
const complete = (s: Snapshot): s is Snapshot & { total_assets_cny: string } =>
  s.status === "complete" && s.total_assets_cny !== null;
const point = (s: Snapshot) => ({
  day: s.day,
  captured_at: s.captured_at,
  total_assets_cny: s.total_assets_cny,
});

export function drawdown(items: Snapshot[]) {
  const segments: (Snapshot & { total_assets_cny: string })[][] = [];
  let current: (Snapshot & { total_assets_cny: string })[] = [];
  for (const item of items) {
    if (!complete(item)) {
      current = [];
      continue;
    }
    if (!current.length || dayNumber(item.day) - dayNumber(current[current.length - 1].day) !== 1) {
      current = [];
      segments.push(current);
    }
    current.push(item);
  }
  let best: { peak: Snapshot; trough: Snapshot; ratio: Decimal; amount: string } | undefined;
  const valid = segments.filter((s) => s.length >= 2);
  for (const segment of valid) {
    for (const [index, peak] of segment.entries()) {
      const high = new Decimal(peak.total_assets_cny);
      if (!high.gt(0)) continue;
      for (const trough of segment.slice(index + 1)) {
        const low = new Decimal(trough.total_assets_cny);
        if (!high.gt(low)) continue;
        const ratio = high.minus(low).div(high).times(100);
        if (
          !best ||
          ratio.gt(best.ratio) ||
          (ratio.eq(best.ratio) &&
            (trough.day < best.trough.day || (trough.day === best.trough.day && peak.day < best.peak.day)))
        ) {
          best = {
            peak,
            trough,
            ratio,
            amount: total([peak.total_assets_cny, negative(trough.total_assets_cny)]),
          };
        }
      }
    }
  }
  const broken = items.length
    ? dayNumber(items[items.length - 1].day) - dayNumber(items[0].day) + 1 - items.filter(complete).length
    : 0;
  if (!best)
    return {
      status: valid.length ? "no_drop" : "insufficient",
      reason: valid.length ? "连续完整记录中没有出现回落" : "连续完整记录不足两天，无法计算回落",
      peak: null,
      trough: null,
      amount_cny: null,
      percent: null,
      segments_used: valid.length,
      broken_days: broken,
    };
  return {
    status: "computed",
    reason: `从 ${best.peak.day.slice(5)} 的高点回落到 ${best.trough.day.slice(5)} 的低点`,
    peak: point(best.peak),
    trough: point(best.trough),
    amount_cny: best.amount,
    percent: best.ratio.toFixed(2, Decimal.ROUND_HALF_UP),
    segments_used: valid.length,
    broken_days: broken,
  };
}

export function snapshotRange(
  state: { id: string; created_at: string; archived_at: string | null },
  all: Snapshot[],
  query: SnapshotQuery,
  now: string,
) {
  let end = dateInBeijing(state.archived_at ?? now),
    start = dateInBeijing(state.created_at);
  if (query.range === "custom") {
    start = query.start_date!;
    end = query.end_date!;
  } else if (query.range !== "all")
    start = new Date((dayNumber(end) - Number.parseInt(query.range) + 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
  const items = all.filter((p) => p.day >= start && p.day <= end);
  const first = items[0] ?? null,
    last = items[items.length - 1] ?? null;
  const n = items.filter(complete).length,
    missing = Math.max(0, dayNumber(end) - dayNumber(start) + 1 - items.length);
  const continuous = !!items.length && !missing && n === items.length;
  let change: string | null = null,
    reason = "没有实际记录";
  if (first && last) {
    reason = "只有一个记录日，不能计算首末变化";
    if (first.day !== last.day) {
      reason = "实际首末记录估值不完整";
      if (complete(first) && complete(last)) {
        change = total([last.total_assets_cny, negative(first.total_assets_cny)]);
        reason = continuous ? "已记录首末资产变化" : "已记录首末资产变化；覆盖不连续或含不完整估值";
      }
    }
  }
  return {
    round_id: state.id,
    start_date: start,
    end_date: end,
    items,
    recorded_days: items.length,
    complete_days: n,
    missing_days: missing,
    first,
    last,
    change_cny: change,
    continuous,
    reason,
    drawdown: drawdown(items),
  };
}

export function pythonIso(s: string): string {
  return s
    .replace(/\.(\d+)(?=Z|[+-]\d\d:\d\d$)/, (_, f: string) => (Number(f) ? "." + f.padEnd(6, "0") : ""))
    .replace(/Z$/, "+00:00");
}
export function snapshotCsv(items: Snapshot[]): Response {
  const header = [
    "轮次",
    "北京时间记录日",
    "实际采集时间",
    "人民币总资产",
    "本轮收益",
    "状态",
    "问题",
    "行情及汇率时间",
    "首次失败时间",
    "首次失败状态",
    "首次失败原因",
  ];
  const rows = items.map((p) => [
    p.round_id,
    p.day,
    pythonIso(p.captured_at),
    p.total_assets_cny ?? "",
    p.pnl_cny ?? "",
    p.status,
    safeCell(p.issues.join("；")),
    "{" +
      Object.entries(p.price_times)
        .map(([k, v]) => JSON.stringify(k) + ": " + JSON.stringify(pythonIso(v)))
        .join(", ") +
      "}",
    p.first_failure ? pythonIso(p.first_failure.captured_at) : "",
    p.first_failure?.status ?? "",
    safeCell(p.first_failure?.issues.join("；") ?? ""),
  ]);
  return csvRows([header, ...rows], "snapshots.csv");
}
