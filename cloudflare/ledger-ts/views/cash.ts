import { pythonIso } from "./common";
import { D as Decimal } from "../trading/accounting";
import { DomainError } from "../errors";

import type { Currency, Entry, LedgerState } from "../state";
export type CashState = Pick<LedgerState, "id" | "cash" | "ledger">;
export interface LedgerQuery {
  offset: number;
  limit: number;
  boundary: number | null;
  start_date: string | null;
  end_date: string | null;
  currency: Currency | null;
  kind: string | null;
}

export function dateInBeijing(at: string): string {
  return new Date(Date.parse(at) + 8 * 3_600_000).toISOString().slice(0, 10);
}

function inPeriod(row: Entry, query: LedgerQuery): boolean {
  const day = dateInBeijing(row.created_at);
  return (!query.start_date || day >= query.start_date) && (!query.end_date || day <= query.end_date);
}

function matches(row: Entry, query: LedgerQuery): boolean {
  return (
    inPeriod(row, query) &&
    (query.currency === null || row.currency === query.currency) &&
    (query.kind === null || row.kind === query.kind)
  );
}

export function ledgerPage(state: CashState, query: LedgerQuery) {
  const boundary = query.boundary ?? state.ledger.length;
  if (boundary > state.ledger.length) throw new DomainError("LEDGER_CHANGED", "本轮流水已变化，请刷新第一页");
  const rows = state.ledger
    .slice(0, boundary)
    .reverse()
    .filter((row) => matches(row, query));
  return {
    items: rows.slice(query.offset, query.offset + query.limit),
    total: rows.length,
    offset: query.offset,
    limit: query.limit,
    boundary,
    round_id: state.id,
  };
}

// Python Decimal 的加减结果保留输入中最大的小数位数，供旧账本及 CSV 精确展示。
export function total(values: string[]): string {
  let value = new Decimal(0),
    scale = 0;
  for (const input of values) {
    const [digits, exponent = "0"] = input.toLowerCase().split("e");
    scale = Math.max(scale, (digits.split(".")[1]?.length ?? 0) - Number(exponent));
    value = value.plus(input);
  }
  return value.toFixed(scale);
}

function net(rows: Entry[]): string {
  return total(rows.map((row) => row.amount));
}
export function negative(value: string): string {
  return value.startsWith("-") ? value.slice(1) : new Decimal(value).isZero() ? value : "-" + value;
}
function inflow(rows: Entry[]): string {
  return net(rows.filter((row) => new Decimal(row.amount).gt(0)));
}
function outflow(rows: Entry[]): string {
  return negative(net(rows.filter((row) => new Decimal(row.amount).lt(0))));
}

export function cashStatement(state: CashState, query: LedgerQuery) {
  const currencies: Currency[] = ["CNY", "USD", "HKD"];
  return {
    round_id: state.id,
    start_date: query.start_date,
    end_date: query.end_date,
    boundary: state.ledger.length,
    currencies: currencies
      .filter((c) => query.currency === null || query.currency === c)
      .map((currency) => {
        const rows = state.ledger.filter((row) => row.currency === currency);
        const initial = currency === "CNY" ? "1000000" : "0";
        const before = rows.filter(
          (row) => query.start_date !== null && dateInBeijing(row.created_at) < query.start_date,
        );
        const period = rows.filter((row) => inPeriod(row, query));
        const opening = total([initial, net(before)]);
        const calculated = total([initial, net(rows)]);
        return {
          currency,
          initial_cash: initial,
          total_inflow: inflow(rows),
          total_outflow: outflow(rows),
          calculated_balance: calculated,
          ledger_balance: state.cash[currency],
          difference: total([state.cash[currency], negative(calculated)]),
          opening_balance: opening,
          period_inflow: inflow(period),
          period_outflow: outflow(period),
          period_net_change: net(period),
          closing_balance: total([opening, net(period)]),
          selected_net_change: net(period.filter((row) => query.kind === null || row.kind === query.kind)),
        };
      }),
  };
}

export function safeCell(text: string): string {
  return /^[=+@-]/u.test(text.trimStart()) || /^[\t\r\n]/u.test(text) ? "'" + text : text;
}
export function csvRows(rows: string[][], filename: string): Response {
  const escape = (cell: string) => (/[",\r\n]/u.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell);
  const text = "\uFEFF" + rows.map((row) => row.map(escape).join(",") + "\r\n").join("");
  return new Response(text, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}

export function ledgerCsv(state: CashState, query?: LedgerQuery): Response {
  let rows = state.ledger;
  if (query) rows = rows.filter((row) => matches(row, query)).reverse();
  const base = ["编号", "类型", "币种", "金额", "确认时间", "委托编号", "说明"];
  const header = query ? ["轮次", "开始日", "结束日", "筛选币种", "筛选类型", ...base] : base;
  const values = rows.map((row) => {
    const iso = pythonIso(row.created_at);
    const cells = [
      safeCell(row.id),
      safeCell(row.kind),
      row.currency,
      row.amount,
      iso,
      safeCell(row.order_id ?? ""),
      safeCell(row.note),
    ];
    return query
      ? [
          state.id,
          query.start_date ?? "",
          query.end_date ?? "",
          query.currency ?? "全部",
          safeCell(query.kind ?? "全部"),
          ...cells,
        ]
      : cells;
  });
  return csvRows([header, ...values], query ? "filtered-ledger.csv" : "ledger.csv");
}
