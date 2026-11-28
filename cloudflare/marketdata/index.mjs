import variant from "@jitl/quickjs-wasmfile-release-sync";
import compiled from "./quickjs.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

const vmModule = newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule: compiled }));
const maxOutput = 1_000_000;
const hosts = new Set([
  "qt.gtimg.cn", "web.ifzq.gtimg.cn", "quotes.sina.cn", "stock.finance.sina.com.cn",
  "finance.sina.com.cn", "api.frankfurter.dev", "smartbox.gtimg.cn", "searchapi.eastmoney.com",
  "www.hkex.com.hk",
]);

function error(code, detail, status = 502) {
  return Response.json({ code, detail }, { status });
}

function providerURL(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !hosts.has(url.hostname)) {
    throw new Error("unsupported provider");
  }
  return url;
}

async function download(input) {
  const { limit } = input;
  if (![1_000_000, 2_000_000].includes(limit)) return error("invalid_request", "响应上限无效", 400);
  let url = providerURL(input.url);
  const signal = AbortSignal.timeout(15000);
  for (let count = 0; count <= 10; count++) {
    const response = await fetch(url, { signal, redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
      await response.body?.cancel();
      url = providerURL(new URL(response.headers.get("location"), url));
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return error("http_error", String(response.status));
    }
    const reader = response.body?.getReader();
    if (!reader) return new Response(new Uint8Array());
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return error("response_too_large", "limit=" + limit);
      }
      chunks.push(value);
    }
    return new Response(new Blob(chunks), { headers: { "Content-Type": "application/octet-stream" } });
  }
  return error("network_error", "重定向次数过多");
}

async function decode(script) {
  if (typeof script !== "string" || script.length > 2_100_000) return error("invalid_daily_encoding", "解码输入超出上限");
  const ctx = (await vmModule).newContext();
  try {
    ctx.runtime.setMemoryLimit(32 * 1024 * 1024);
    ctx.runtime.setMaxStackSize(512 * 1024);
    const deadline = Date.now() + 500;
    let polls = 0;
    ctx.runtime.setInterruptHandler(() => Date.now() >= deadline || ++polls > 4000);
    const result = ctx.evalCode(script);
    if (result.error) {
      result.error.dispose();
      return error("daily_decode_failed", "解码格式变化或超出运行资源限制");
    }
    try {
      if (ctx.typeof(result.value) !== "string") return error("invalid_daily_decoded", "解码结果无效");
      const output = ctx.getString(result.value);
      if (output.length > maxOutput) return error("invalid_daily_decoded", "解码结果超出上限");
      return new Response(output, { headers: { "Content-Type": "application/json" } });
    } finally {
      result.value.dispose();
    }
  } finally {
    ctx.dispose();
  }
}

export default {
  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    try {
      const path = new URL(request.url).pathname;
      if (path === "/read") return await download(await request.json());
      if (path === "/decode") return await decode((await request.json()).script);
      return new Response(null, { status: 404 });
    } catch {
      return error("network_error", "行情来源请求失败或超时");
    }
  },
};
