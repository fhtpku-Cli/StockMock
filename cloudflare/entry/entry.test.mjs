import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.mjs";

const BUSINESS_BODY_LIMIT = 128 * 1024;

const origin = "https://paper.example";
test("摘要 RPC 抛错只记录事件与异常类型，返回固定 503 和安全头", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const env = environment();
  env.LEDGER.getByName = () => ({
    async summary() { throw new TypeError("上游私有报文"); },
  });
  const response = await worker.fetch(new Request(origin + "/api/summary", {
    headers: { "CF-Connecting-IP": "192.0.2.1" },
  }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "valuation_busy" });
  assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Frame-Options"), "DENY");
  assert.deepEqual(errors.mock.calls.map((call) => call.arguments), [
    [JSON.stringify({ event: "summary_rpc_failed", error_type: "TypeError" })],
  ]);
});

test("摘要先检查 HTTPS、来源主机、方法和平台 IP，拒绝时不访问账本", async () => {
  const env = environment();
  for (const [site, method, headers, status, error] of [
    ["http://paper.example", "GET", {}, 403, "https_required"],
    ["https://other.example", "GET", {}, 403, "host_rejected"],
    [origin, "GET", { Host: "other.example" }, 403, "host_rejected"],
    [origin, "POST", { Origin: "https://other.example" }, 405, "method_not_allowed"],
    [origin, "HEAD", {}, 405, "method_not_allowed"],
    [origin, "OPTIONS", {}, 405, "method_not_allowed"],
    [origin, "GET", { "X-Forwarded-For": "192.0.2.1" }, 503, "missing_client_ip"],
  ]) {
    const response = await worker.fetch(new Request(site + "/api/summary", { method, headers }), env);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    if (status === 405) assert.equal(response.headers.get("Allow"), "GET");
  }
  assert.deepEqual(env.calls, []);
});

test("摘要只传授权头和平台 IP，丢弃账本额外字段并禁止缓存", async () => {
  const env = environment();
  const expected = {
    currency: "CNY", total_assets_cny: null, daily_change_cny: null, daily_change_pct: null,
    daily_change_since: null, pnl_cny: null, pnl_pct: null, position_count: 1,
    valuation_status: "missing", market_status: "unknown", as_of: null, sampled_at: "2026-12-21T00:00:00Z",
  };
  env.LEDGER.getByName = (id) => {
    assert.equal(id, "account");
    return { summary(...args) {
      env.calls.push(args);
      return { ...expected, positions: [{}], warnings: ["private"], composition: { price_times: {} }, round_id: "private" };
    } };
  };
  const response = await worker.fetch(new Request(origin + "/api/summary?ignored=1", {
    headers: { Authorization: "Bearer example", Cookie: "paper_session=example", "CF-Connecting-IP": "192.0.2.1" },
  }), env);
  assert.deepEqual(env.calls, [["Bearer example", "192.0.2.1"]]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Frame-Options"), "DENY");
});

function environment() {
  const calls = [];
  return {
    calls, PUBLIC_ORIGIN: origin,
    ASSETS: { fetch: () => new Response("static") },
    LEDGER: { getByName(id) {
      assert.equal(id, "account");
      return {
        async fetch(request) {
          calls.push(request);
          return new Response(await request.text(), { status: 202 });
        },
        ensure_alarm() { calls.push("alarm"); },
        poll_plans() { calls.push("plans"); },
      };
    } },
  };
}

test("业务与维护共用私有账本并保留业务请求信息", async () => {
  for (const path of ["/api/orders?a=1", "/_maintenance/import"]) {
    const env = environment();
    const response = await worker.fetch(new Request(origin + path, {
      method: "POST", body: "sample", headers: {
        Origin: origin, Authorization: "Bearer example", Cookie: "paper_session=example",
        "X-StockMock-Retry": "1", "CF-Connecting-IP": "192.0.2.9",
        "X-Forwarded-For": "192.0.2.10", Forwarded: "for=192.0.2.11",
      },
    }), env);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "sample");
    const [request] = env.calls;
    assert.equal(request.url, origin + path);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("Cookie"), "paper_session=example");
    assert.equal(request.headers.get("Authorization"), "Bearer example");
    assert.equal(request.headers.get("X-StockMock-Retry"), "1");
    assert.equal(request.headers.get("CF-Connecting-IP"), "192.0.2.9");
    assert.equal(request.headers.get("X-Forwarded-For"), null);
    assert.equal(request.headers.get("Forwarded"), null);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
});

test("主机、HTTPS、来源和缺失平台 IP 的错误在入口返回", async () => {
  const env = environment();
  for (const [url, headers, status] of [
    ["http://paper.example/api/orders", {}, 403],
    ["https://other.example/api/orders", {}, 403],
    [origin + "/api/orders", { Host: "other.example" }, 403],
    [origin + "/api/orders", { Origin: "https://other.example" }, 403],
    [origin + "/api/orders", { "X-Forwarded-For": "192.0.2.1" }, 503],
  ]) {
    const response = await worker.fetch(new Request(url, { method: "POST", headers }), env);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  }
  assert.deepEqual(env.calls, []);
});

test("缺少 Origin 的写请求仍交给应用、页面走静态服务、Cron 只调用同一账本", async () => {
  const env = environment();
  const response = await worker.fetch(new Request(origin + "/api/orders", {
    method: "POST", headers: { "CF-Connecting-IP": "192.0.2.9", Cookie: "paper_session=example" },
  }), env);
  assert.equal(response.status, 202);
  assert.equal(await (await worker.fetch(new Request(origin + "/orders"), env)).text(), "static");
  await worker.scheduled({ scheduledTime: 60_000 }, env);
  await worker.scheduled({ scheduledTime: 300_000 }, env);
  assert.deepEqual(env.calls.slice(1), ["plans", "plans", "alarm"]);
});

test("旧资源缺失时返回 404，页面导航仍可回退到首页", async () => {
  const env = environment();
  env.ASSETS.fetch = () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
  const missing = await worker.fetch(new Request(origin + "/assets/old.js"), env);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("Cache-Control"), "no-store");
  assert.equal((await worker.fetch(new Request(origin + "/orders"), env)).status, 200);
});

test("匿名心跳只接受合法主机的 GET，严格限制返回字段且禁止缓存", async () => {
  const env = environment();
  const expected = { status: "ok", heartbeat_age_seconds: 1, backup_status: "ok", gap_count_7d: 0 };
  env.LEDGER.getByName = () => ({
    async heartbeat(...args) {
      env.calls.push(args);
      return { ...expected, account: "private" };
    },
  });
  const url = origin + "/api/heartbeat";
  const result = await worker.fetch(new Request(url), env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await result.json(), expected);
  for (const method of ["HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) {
    const rejected = await worker.fetch(new Request(url, { method }), env);
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get("Allow"), "GET");
  }
  assert.equal((await worker.fetch(new Request(url, { headers: { Host: "other.example" } }), env)).status, 403);
  assert.deepEqual(env.calls, [[]]);
});

test("定时调用失败仅记录事件与异常类型，保留失败信号且不传播原文", async (t) => {
  const env = environment();
  const errors = t.mock.method(console, "error", () => {});
  env.LEDGER.getByName = () => ({
    async poll_plans() { throw new RangeError("TEST999 12345.67 Cookie=private"); },
  });
  await assert.rejects(worker.scheduled({ scheduledTime: 60000 }, env), { message: "scheduled_failed" });
  assert.deepEqual(errors.mock.calls.map(c => c.arguments), [
    [JSON.stringify({ event: "scheduled_failed", error_type: "RangeError" })],
  ]);
});

function chunks(path, sizes, extra = {}, method = "POST") {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < sizes.length) controller.enqueue(new Uint8Array(sizes[index++]).fill(65));
      else controller.close();
    },
  }, { highWaterMark: 0 });
  return new Request(origin + path, {
    method, body, duplex: "half",
    headers: { "CF-Connecting-IP": "192.0.2.9", Cookie: "paper_session=example", ...extra },
  });
}

test("恰好达到上限的正文原样送达，超出一个字节不会进入账本", async () => {
  for (const [path, method] of [["/api/journal", "POST"], ["/api/plans/example", "PUT"]]) {
    const env = environment();
    const exact = await worker.fetch(chunks(path, [2, BUSINESS_BODY_LIMIT - 2], {}, method), env);
    assert.equal(exact.status, 202);
    assert.equal((await exact.arrayBuffer()).byteLength, BUSINESS_BODY_LIMIT);
    for (const header of [{}, { "Content-Length": "1" }]) {
      const over = await worker.fetch(chunks(path, [2, BUSINESS_BODY_LIMIT - 1], header, method), env);
      assert.equal(over.status, 413);
    }
    assert.equal(env.calls.length, 1);
  }
});

test("提前拒绝长度过大和缺少会话的业务请求，不读取流", async () => {
  const env = environment();
  const oversized = chunks("/api/auth/login", [8], { "Content-Length": String(BUSINESS_BODY_LIMIT + 1) });
  assert.equal((await worker.fetch(oversized, env)).status, 413);
  assert.equal(oversized.bodyUsed, false);
  const anonymous = chunks("/api/journal", [8], { Cookie: "other=sample" });
  const response = await worker.fetch(anonymous, env);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).detail.code, "login_required");
  assert.equal(anonymous.bodyUsed, false);
  assert.deepEqual(env.calls, []);
});

test("维护控制请求剥离正文，导入流交账本验证后读取", async () => {
  const env = environment();
  const control = chunks("/_maintenance/enable", [8]);
  assert.equal(await (await worker.fetch(control, env)).text(), "");
  assert.equal(control.bodyUsed, false);
  const input = chunks("/_maintenance/import", [8], { Authorization: "Bearer example", "Content-Length": "8" });
  assert.equal(await (await worker.fetch(input, env)).text(), "AAAAAAAA");
  assert.equal(env.calls.at(-1).headers.get("Content-Length"), "8");
});

test("最长笔记按 JSON 代理对转义后仍可完整传递", async () => {
  const body = '{"text":"' + "\\uD83D\\uDE00".repeat(10000) + '","order_id":null,"plan_id":null}';
  const env = environment();
  const response = await worker.fetch(new Request(origin + "/api/journal", {
    method: "POST", body, headers: { "CF-Connecting-IP": "192.0.2.9", Cookie: "paper_session=example" },
  }), env);
  assert.equal(response.status, 202);
  assert.equal(await response.text(), body);
});
