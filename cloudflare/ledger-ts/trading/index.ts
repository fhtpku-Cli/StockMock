import { readInput } from "../input";
import { DomainError } from "../errors";
import { TradingEngine } from "./engine";
import { orderInput, receipt } from "./requests";
import { orderView, recentEndings } from "./views";
export { TradingEngine };
export async function routeTrading(request: Request, engine: TradingEngine): Promise<Response | null> {
  const url = new URL(request.url),
    p = url.pathname,
    m = request.method;
  if (!p.startsWith("/api/orders")) return null;
  const catalog = engine.catalog(),
    now = engine.clock();
  const waiting = () => ({ now, paused: engine.paused, failures: engine.checkpoint().failed_since });
  if (m === "GET") {
    if (p === "/api/orders") {
      const w = waiting();
      return Response.json(
        engine
          .state()
          .orders.reverse()
          .map((o) => orderView(o, catalog, engine.calendar, w)),
      );
    }
    if (p === "/api/orders/recent-endings") return Response.json(recentEndings(engine.state(), catalog, now));
    const result = p.match(/^\/api\/orders\/receipts\/([^/]+)$/);
    if (result)
      return Response.json(
        orderView(
          engine.store.snapshot((c) => receipt(c, decodeURIComponent(result[1]))),
          catalog,
          engine.calendar,
          waiting(),
        ),
      );
  }
  if (m === "POST") {
    const cancel = p.match(/^\/api\/orders\/([^/]+)\/cancel$/);
    if (cancel)
      return Response.json(
        orderView(engine.cancel(decodeURIComponent(cancel[1]), now), catalog, engine.calendar, waiting()),
      );
    if (!["/api/orders", "/api/orders/preview", "/api/orders/size"].includes(p)) return null;
    const r = orderInput.parse(await readInput(request));
    if (p.endsWith("/preview")) return Response.json(await engine.preview(r, now));
    if (p.endsWith("/size")) {
      const percent = Number(url.searchParams.get("percent") ?? 100);
      if (!Number.isInteger(percent) || percent < 1 || percent > 100)
        throw new DomainError("invalid_percent", "仓位比例仅支持 25、50 或 100", 422);
      return Response.json(await engine.size(r, percent, now));
    }
    return Response.json(
      orderView(
        await engine.place(r, now, request.headers.get("X-StockMock-Retry") === "1"),
        catalog,
        engine.calendar,
        waiting(),
      ),
    );
  }
  return null;
}
export { healthRuntime, runTradeTick } from "./worker";
