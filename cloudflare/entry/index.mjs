// 唯一公网入口。DO 只接收经本入口筛选的请求头。
const ledgerHeaders = [
  "Accept", "Authorization", "Content-Type", "Cookie", "Origin", "X-StockMock-Retry",
];
const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);

function error(code, message, status) {
  return Response.json({ detail: { code, message } }, { status });
}

async function route(request, env) {
  const url = new URL(request.url);
  const configured = env.PUBLIC_ORIGIN;
  if (url.protocol !== "https:") {
    return error("https_required", "私有远程入口必须使用 HTTPS", 403);
  }
  if (url.origin !== configured ||
      (request.headers.has("Host") && request.headers.get("Host") !== url.host)) {
    return error("host_rejected", "访问地址无效", 403);
  }
  const origin = request.headers.get("Origin");
  if (!readMethods.has(request.method) && origin !== null && origin !== configured) {
    return error("origin_rejected", "拒绝跨站写入请求", 403);
  }

  const path = url.pathname;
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
  const forwarded = new Request(request, { headers, redirect: "manual" });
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
  async scheduled(_controller, env) {
    await env.LEDGER.getByName("account").ensure_alarm();
  },
};
