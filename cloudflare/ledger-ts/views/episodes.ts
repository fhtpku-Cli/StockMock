import { DomainError } from "../errors";
import { localDay } from "../market/calendar";
import type { Currency, LedgerState, StoredOrder } from "../state";
import type { LedgerStore } from "../store";
import { micros, type Item } from "../trading/types";
import type { Adjustment } from "./adjustments";
import { D } from "../trading/accounting";

const boundary = "拆合股前数量核对不上，本段首买或清仓边界可能不准";
interface Event {
  kind: string;
  at: string;
  market_date: string;
  currency: Currency;
  quantity: number;
  price: string | null;
  fee: string | null;
  position_after: number;
  order_id: string | null;
  ratio: string | null;
  cash_per_share: string | null;
  cash_amount: string | null;
  payment_status: string | null;
  note: string | null;
}
interface Episode {
  index: number;
  opened_at: string;
  opened_market_date: string;
  closed_at: string | null;
  closed_market_date: string | null;
  buy_count: number;
  sell_count: number;
  peak_quantity: number;
  exact: boolean;
  notes: Set<string>;
  events: Event[];
}
interface Input {
  at: string;
  secondary: string;
  id: string;
  rank: number;
  order?: StoredOrder;
  adjustment?: Adjustment;
  missing?: string[];
}
function aware(input: string) {
  const s = /(Z|[+-]\d\d:\d\d)$/i.test(input) ? input : input + "Z";
  const u = micros(s),
    ms = Math.floor(u / 1000),
    date = new Date(ms).toISOString().slice(0, 19),
    fraction = ((u % 1e6) + 1e6) % 1e6;
  return date + (fraction ? "." + String(fraction).padStart(6, "0") : "") + "Z";
}
function midnight(day: string, market: Item["market"]) {
  if (market !== "US") return aware(day + "T00:00:00+08:00");
  const text = day + "T00:00:00",
    summer = Date.parse(text + "-04:00");
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    hourCycle: "h23",
  }).format(summer);
  return aware(text + (hour === "00" ? "-04:00" : "-05:00"));
}
function joined(notes: Iterable<string>) {
  return [...notes].join("；") || null;
}
export function replay(state: LedgerState, actions: Adjustment[], item: Item, when: string) {
  const as_of = aware(when),
    day = (s: string) => localDay(item.market, Date.parse(s)),
    orders = state.orders.filter((o) => o.symbol === item.symbol && o.status === "filled");
  const inputs: Input[] = orders.map((o) => {
    const missing = (["filled_at", "fill_price", "fee"] as const).filter((k) => o[k] === null);
    return {
      at: aware(o.filled_at ?? o.confirmed_at ?? o.created_at),
      secondary: aware(o.confirmed_at ?? o.created_at),
      id: o.id,
      rank: missing.length ? 3 : 2,
      order: o,
      missing,
    };
  });
  for (const a of actions)
    inputs.push({
      at: midnight(a.effective_date, item.market),
      secondary: aware(a.created_at),
      id: a.id,
      rank: a.kind === "split" ? 0 : 1,
      adjustment: a,
    });
  inputs.sort(
    (a, b) =>
      micros(a.at) - micros(b.at) ||
      a.rank - b.rank ||
      micros(a.secondary) - micros(b.secondary) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const seen = new Set<string>(),
    pending = new Map<string, Set<string>>(),
    outside: Event[] = [],
    episodes: Episode[] = [];
  let current: Episode | null = null,
    position = 0;
  function mark(notes: string[]) {
    if (notes.length) seen.add("部分公司行动的分段边界未知");
    if (current) for (const n of notes) current.notes.add(n);
  }
  function close(at: string) {
    if (current) {
      current.closed_at = at;
      current.closed_market_date = day(at);
      current = null;
    }
  }
  function event(
    kind: string,
    at: string,
    currency: Currency,
    quantity: number,
    fields: Partial<Event> = {},
  ) {
    (current ? current.events : outside).push({
      kind,
      at,
      market_date: day(at),
      currency,
      quantity,
      price: null,
      fee: null,
      position_after: position,
      order_id: null,
      ratio: null,
      cash_per_share: null,
      cash_amount: null,
      payment_status: null,
      note: null,
      ...fields,
    });
  }
  for (const i of inputs) {
    const o = i.order,
      a = i.adjustment;
    if (o) {
      const fields = { price: o.fill_price, fee: o.fee, order_id: o.id };
      if (i.missing?.length) {
        const list = i.missing.join("、");
        seen.add("已成交委托缺少字段：" + list);
        event("anomaly", i.at, o.currency, o.quantity, {
          ...fields,
          note: "成交记录缺少字段：" + list + "；不参与数量变化",
        });
        continue;
      }
      if (o.side === "buy") {
        const kind = current ? "add" : "first_buy";
        if (!current) {
          position = 0;
          current = {
            index: episodes.length + 1,
            opened_at: i.at,
            opened_market_date: day(i.at),
            closed_at: null,
            closed_market_date: null,
            buy_count: 0,
            sell_count: 0,
            peak_quantity: 0,
            exact: true,
            notes: new Set(pending.get(day(i.at))),
            events: [],
          };
          episodes.push(current);
        }
        position += o.quantity;
        current.buy_count++;
        current.peak_quantity = Math.max(current.peak_quantity, position);
        event(kind, i.at, o.currency, o.quantity, fields);
      } else {
        const notes: string[] = [],
          kind = !current || o.quantity >= position ? "close" : "reduce";
        if (!current) {
          seen.add("存在卖出时没有进行中持仓段的异常记录");
          notes.push("卖出时没有进行中的持仓段");
        } else {
          current.sell_count++;
          if (o.quantity > position) {
            seen.add("存在卖出数量超过重放持仓的异常记录");
            notes.push("卖出数量超过重放持仓，本段首买或清仓边界可能不准");
            mark(notes);
          }
        }
        position = Math.max(0, position - o.quantity);
        event(kind, i.at, o.currency, o.quantity, { ...fields, note: joined(notes) });
        if (kind === "close") close(i.at);
      }
    } else if (a) {
      const notes: string[] = [];
      if (
        orders.some(
          (o) =>
            o.filled_at &&
            day(o.filled_at) >= a.effective_date &&
            micros(aware(o.filled_at)) < micros(aware(a.created_at)),
        )
      )
        notes.push("生效日当天或之后存在早于登记的成交，本段首买或清仓边界可能不准");
      if (actions.filter((x) => x.effective_date === a.effective_date).length > 1)
        notes.push("同日多条调整按约定类型序、登记时间与编号稳定展示，本段首买或清仓边界可能不准");
      mark(notes);
      if (!current)
        pending.set(a.effective_date, new Set([...(pending.get(a.effective_date) ?? []), ...notes]));
      if (a.kind === "dividend") {
        event("dividend", i.at, a.currency, current ? position : 0, {
          cash_per_share: a.cash_per_share,
          cash_amount: new D(a.cash_delta).isZero() ? a.receivable_amount : a.cash_delta,
          payment_status: a.payment_status,
          note: joined(notes),
        });
        continue;
      }
      if (!current) {
        seen.add("存在没有对应持仓段的拆合股记录");
        notes.push("拆合股没有对应的进行中持仓段");
      } else {
        const matched = position === a.quantity_before;
        position = a.quantity_after;
        if (!matched) {
          seen.add("存在拆合股前数量核对不上");
          notes.push(boundary);
          mark([boundary]);
        }
        if (matched && current.exact) {
          const scaled = BigInt(current.peak_quantity) * BigInt(a.quantity_after);
          if (a.quantity_before > 0 && scaled % BigInt(a.quantity_before) === 0n)
            current.peak_quantity = Number(scaled / BigInt(a.quantity_before));
          else {
            const n = "历史最大持仓无法按拆合股后口径精确换算";
            notes.push(n);
            mark([n]);
            current.exact = false;
            current.peak_quantity = position;
          }
        } else {
          current.exact = false;
          current.peak_quantity = position;
        }
      }
      event("split", i.at, a.currency, a.quantity_after, {
        ratio: a.numerator + ":" + a.denominator,
        note: joined(notes),
      });
      if (current && position === 0) close(i.at);
    }
  }
  const held = state.lots.filter((l) => l.symbol === item.symbol).reduce((n, l) => n + l.quantity, 0);
  if (held !== position) seen.add(`与当前持仓核对不上：重放为 ${position}，当前为 ${held}`);
  const market_today = day(as_of);
  return {
    symbol: item.symbol,
    name: item.name,
    currency: item.currency,
    round_id: state.id,
    as_of,
    market_today,
    reconciled: !seen.size,
    reconcile_note: joined(seen),
    episodes: episodes
      .reverse()
      .map(({ exact: _, notes, ...e }) => ({
        ...e,
        status: e.closed_at ? "closed" : "open",
        holding_days: Math.max(
          0,
          (Date.parse(e.closed_market_date ?? market_today) - Date.parse(e.opened_market_date)) / 86400000,
        ),
        boundary_note: joined(notes),
      })),
    outside_events: outside,
  };
}
export function positionEpisodes(store: LedgerStore, catalog: readonly Item[], symbol: string, at: string) {
  const item = catalog.find((x) => x.symbol === symbol);
  if (!item) throw new DomainError("unknown_symbol", "标的不在已接入清单", 404);
  return store.snapshot((c) => {
    const s = c.state();
    const actions = c
      .all<{ data: string }>("SELECT data FROM adjustments WHERE round_id=? AND symbol=?", s.id, symbol)
      .map((r) => JSON.parse(r.data) as Adjustment);
    return replay(s, actions, item, at);
  });
}
