// 唯一公网入口。DO 只接收经本入口筛选的请求头。
const ledgerHeaders = [
  "Accept", "Authorization", "Content-Type", "Cookie", "Origin", "X-StockMock-Retry",
];
const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);

function error(code, message, status) {
  return Response.json({ detail: { code, message } }, { status });
}

// 最长日记为 10,000 字符，Unicode 代理对按 JSON 转义后最多占 120,000 字节。
const BUSINESS_BODY_LIMIT = 128 * 1024;

// 仅提前拒绝已知受保护的写接口；登录、登出和未知路径仍沿用应用的响应。
const protectedPosts = new Set([
  "/api/orders", "/api/orders/preview", "/api/orders/size", "/api/watchlist",
  "/api/plans", "/api/journal", "/api/rounds/reset", "/api/adjustments", "/api/fx/convert",
]);
const protectedPostPatterns = [
  /^\/api\/orders\/[^/]+\/cancel$/,
  /^\/api\/alerts\/[^/]+\/read$/,
  /^\/api\/reviews\/[^/]+\/[^/]+\/conclusions$/,
  /^\/api\/instruments\/[^/]+\/enable$/,
  /^\/api\/adjustments\/[^/]+\/pay$/,
];

function protectedWrite(method, path) {
  if (method === "POST") return protectedPosts.has(path) || protectedPostPatterns.some(pattern => pattern.test(path));
  if (method === "PUT") return /^\/api\/plans\/[^/]+$/.test(path);
  return method === "DELETE" && /^\/api\/watchlist\/[^/]+$/.test(path);
}

function tooLarge() {
  return error("body_too_large", "提交内容过大，请缩短后重试", 413);
}

async function businessBody(request) {
  if (Number(request.headers.get("Content-Length")) > BUSINESS_BODY_LIMIT) return tooLarge();
  if (!request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(BUSINESS_BODY_LIMIT);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (value.byteLength > bytes.length - size) {
        await reader.cancel();
        return tooLarge();
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function summaryJson(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

async function summary(request, env) {
  if (request.method !== "GET") return summaryJson({ error: "method_not_allowed" }, 405, { Allow: "GET" });
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return summaryJson({ error: "missing_client_ip" }, 503);
  let result;
  try {
    result = await env.LEDGER.getByName("account").summary(request.headers.get("Authorization"), ip);
  } catch (error) {
    const error_type = error instanceof Error ? error.constructor.name : "Unknown";
    console.error(JSON.stringify({ event: "summary_rpc_failed", error_type }));
    return summaryJson({ error: "valuation_busy" }, 503);
  }
  if (result.error === "unauthorized") return summaryJson({ error: "unauthorized" }, 401);
  if (result.error === "summary_rate_limited") {
    return summaryJson({ error: "summary_rate_limited" }, 429, { "Retry-After": result.retryAfter === 300 ? "300" : "60" });
  }
  if (result.error) {
    return summaryJson({ error: result.error === "maintenance_mode" ? "maintenance_mode" : "valuation_busy" }, 503);
  }
  const {
    currency, total_assets_cny, daily_change_cny, daily_change_pct, daily_change_since, pnl_cny,
    pnl_pct, position_count, valuation_status, market_status, as_of, sampled_at,
  } = result;
  return summaryJson({
    currency, total_assets_cny, daily_change_cny, daily_change_pct, daily_change_since, pnl_cny,
    pnl_pct, position_count, valuation_status, market_status, as_of, sampled_at,
  });
}

async function route(request, env) {
  const url = new URL(request.url);
  const configured = env.PUBLIC_ORIGIN;
  const isSummary = url.pathname === "/api/summary";
  if (url.protocol !== "https:") {
    if (isSummary) return summaryJson({ error: "https_required" }, 403);
    return error("https_required", "私有远程入口必须使用 HTTPS", 403);
  }
  if (url.origin !== configured ||
      (request.headers.has("Host") && request.headers.get("Host") !== url.host)) {
    if (isSummary) return summaryJson({ error: "host_rejected" }, 403);
    return error("host_rejected", "访问地址无效", 403);
  }
  if (isSummary) return summary(request, env);
  const origin = request.headers.get("Origin");
  if (!readMethods.has(request.method) && origin !== null && origin !== configured) {
    return error("origin_rejected", "拒绝跨站写入请求", 403);
  }

  const path = url.pathname;
  if (path === "/api/heartbeat") {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const { status, heartbeat_age_seconds, backup_status, gap_count_7d } =
      await env.LEDGER.getByName("account").heartbeat();
    return Response.json({ status, heartbeat_age_seconds, backup_status, gap_count_7d });
  }
  if (!["/api", "/_maintenance"].some(prefix => path === prefix || path.startsWith(prefix + "/"))) {
    const asset = await env.ASSETS.fetch(request);
    if (path.startsWith("/assets/") && asset.headers.get("Content-Type")?.startsWith("text/html")) {
      return error("asset_unavailable", "页面已更新，请刷新后继续。", 404);
    }
    return asset;
  }
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return error("client_unavailable", "暂时无法识别请求来源", 503);
  const headers = new Headers({ "CF-Connecting-IP": ip });
  for (const name of ledgerHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  let body = null;
  if (path === "/api" || path.startsWith("/api/")) {
    if (protectedWrite(request.method, path) &&
        !/(?:^|;)\s*paper_session=[^;\s]+/.test(headers.get("Cookie") ?? "")) {
      return error("login_required", "请先登录个人账户", 401);
    }
    body = await businessBody(request);
    if (body instanceof Response) return body;
  } else if (path === "/_maintenance/import" && request.method === "POST") {
    // 只有账本能验证独立导入凭据，流留给它在通过验证后限长读取。
    body = request.body;
    const length = request.headers.get("Content-Length");
    if (length !== null) headers.set("Content-Length", length);
  }
  const forwarded = new Request(url, { method: request.method, body, headers, redirect: "manual", duplex: "half" });
  return env.LEDGER.getByName("account").fetch(forwarded);
}

export default {
  async fetch(request, env) {
    const result = await route(request, env);
    const response = new Response(result.body, result);
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("X-Frame-Options", "DENY");
    if (!new URL(request.url).pathname.startsWith("/assets/") || !response.ok) {
      response.headers.set("Cache-Control", "no-store");
    }
    return response;
  },
  async scheduled(controller, env) {
    try {
      const ledger = env.LEDGER.getByName("account");
      const minute = Math.floor(controller.scheduledTime / 60_000);
      const jobs = [ledger.poll_plans()];
      if (minute % 5 === 0) jobs.push(ledger.ensure_alarm());
      await Promise.all(jobs);
    } catch (error) {
      const error_type = error instanceof Error ? error.constructor.name : "Unknown";
      console.error(JSON.stringify({ event: "scheduled_failed", error_type }));
      throw new Error("scheduled_failed");
    }
  },
};
