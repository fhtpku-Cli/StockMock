import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.mjs";

const origin = "https://paper.example";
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
      };
    } },
  };
}

test("业务与维护共用私有账本并保留业务请求信息", async () => {
  for (const path of ["/api/orders?a=1", "/_maintenance/import"]) {
    const env = environment();
    const response = await worker.fetch(new Request(origin + path, {
      method: "POST", body: "sample", headers: {
        Origin: origin, Authorization: "Bearer example", Cookie: "session=example",
        "X-StockMock-Retry": "1", "CF-Connecting-IP": "192.0.2.9",
        "X-Forwarded-For": "192.0.2.10", Forwarded: "for=192.0.2.11",
      },
    }), env);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "sample");
    const [request] = env.calls;
    assert.equal(request.url, origin + path);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("Cookie"), "session=example");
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
    method: "POST", headers: { "CF-Connecting-IP": "192.0.2.9" },
  }), env);
  assert.equal(response.status, 202);
  assert.equal(await (await worker.fetch(new Request(origin + "/orders"), env)).text(), "static");
  await worker.scheduled({}, env);
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls.at(-1), "alarm");
});

test("旧资源缺失时返回 404，页面导航仍可回退到首页", async () => {
  const env = environment();
  env.ASSETS.fetch = () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
  const missing = await worker.fetch(new Request(origin + "/assets/old.js"), env);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("Cache-Control"), "no-store");
  assert.equal((await worker.fetch(new Request(origin + "/orders"), env)).status, 200);
});
