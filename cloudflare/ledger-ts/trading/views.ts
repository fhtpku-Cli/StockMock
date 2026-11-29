import { D } from "./accounting";
import { active, micros, type StoredOrder, type Item, type LedgerState, type TradingCalendar } from "./types";
export function candidateInterval(o: StoredOrder, catalog: readonly Item[], cal: TradingCalendar) {
  const end = o.cancel_at && micros(o.cancel_at) < micros(o.expires_at) ? o.cancel_at : o.expires_at;
  try {
    const item = catalog.find((i) => i.symbol === o.symbol);
    if (item) {
      const first = cal.firstCandidateInterval(item, o.active_at, end);
      if (first)
        return {
          status: "available",
          start: first[0],
          end: first[1],
          reason: "首个候选完整区间；有效行情到达并满足价格条件才可能成交，不是预计成交时间",
        };
      return {
        status: "none",
        start: null,
        end: null,
        reason: "生效至截止没有完整候选区间，不会新增成交机会，等待后台确认",
      };
    }
  } catch {
    /* 已归档委托即使超出日历范围仍可查看。 */
  }
  return { status: "unknown", start: null, end: null, reason: "交易日历或证券规则不可用，首个候选区间未知" };
}
interface Waiting {
  now: string;
  paused?: ReadonlySet<string>;
  failures?: Record<string, string>;
}
function beijing(s: string) {
  return new Date(Date.parse(s) + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
}
export function orderView(o: StoredOrder, catalog: readonly Item[], cal: TradingCalendar, ctx?: Waiting) {
  const first = candidateInterval(o, catalog, cal);
  const checked = o.last_sample_at;
  const view = (code: string, message: string, since: string | null = null) => ({
    code,
    message,
    since,
    checked_through: checked,
  });
  let waiting = null;
  if (ctx && active(o)) {
    const now = micros(ctx.now),
      failure = ctx.failures?.[o.symbol];
    if (ctx.paused?.has(o.symbol)) waiting = view("paused", "已人工暂停，委托保留至截止或撤单确认");
    else if (failure)
      waiting = view(
        "source_failing",
        `分钟线自北京时间 ${beijing(failure)} 起获取失败，恢复后仍会先处理合格旧区间`,
        failure,
      );
    else if (now >= Math.min(micros(o.expires_at), micros(o.cancel_at ?? o.expires_at)))
      waiting = view("after_cutoff", "已到截止，等待截止前区间确认，确认时间取决于行情到达情况");
    else if (now < micros(o.active_at))
      waiting = view("not_active", `尚未生效，将于北京时间 ${beijing(o.active_at)} 生效`);
    else if (!checked || !first.end || micros(checked) < Math.max(micros(o.active_at), micros(first.end)))
      waiting = view("awaiting_first", "已生效，等待首个候选完整区间处理");
    else
      waiting = view(
        "checked_not_met",
        `本系统已处理至 ${beijing(checked).slice(11, 16)}，尚未满足成交条件；不代表市场全部成交`,
      );
  }
  return { ...o, first_candidate_interval: first, waiting };
}
export function recentEndings(state: LedgerState, catalog: readonly Item[], now: string) {
  const start = new Date(Date.parse(beijing(now).slice(0, 10) + "T00:00:00+08:00") - 2 * 86400000);
  const rows = state.orders
    .flatMap((o) => {
      if (active(o)) return [];
      const end = o.confirmed_at ?? (o.status === "cancelled" ? o.cancel_at : null);
      if (!end || micros(end) < start.valueOf() * 1000 || micros(end) > micros(now)) return [];
      return [{ o, end }];
    })
    .sort((a, b) => micros(b.end) - micros(a.end) || (a.o.id < b.o.id ? -1 : a.o.id > b.o.id ? 1 : 0));
  const items = rows.slice(0, 10).map(({ o, end }) => {
    const released = o.status !== "filled",
      buy = o.side === "buy";
    const cash_changes = (["CNY", "USD", "HKD"] as const).flatMap((currency) => {
      const entries = state.ledger.filter((e) => e.order_id === o.id && e.currency === currency);
      const amount = entries.reduce((n, e) => n.plus(e.amount), new D(0));
      return amount.isZero()
        ? []
        : [
            {
              currency,
              amount: amount.toFixed(Math.max(...entries.map((e) => e.amount.split(".")[1]?.length ?? 0))),
            },
          ];
    });
    return {
      order_id: o.id,
      symbol: o.symbol,
      name: catalog.find((i) => i.symbol === o.symbol)?.name ?? null,
      side: o.side,
      quantity: o.quantity,
      status: o.status,
      status_reason: o.status_reason,
      currency: o.currency,
      fill_price: o.fill_price,
      filled_at: o.filled_at,
      ended_at: end,
      cash_changes,
      released_cny: released && buy ? o.reserved_cny : null,
      released_foreign: released && buy ? o.reserved_foreign : null,
      released_shares: released && !buy ? o.quantity : null,
    };
  });
  return {
    window_start: beijing(start.toISOString()).replace(" ", "T") + "+08:00",
    window_end: now,
    items,
    more: rows.length > 10,
  };
}
