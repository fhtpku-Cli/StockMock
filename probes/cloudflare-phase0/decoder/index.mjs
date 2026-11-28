import variant from "@jitl/quickjs-wasmfile-release-sync";
import compiled from "./quickjs.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

const symbols = new Set("AAPL MSFT AMZN GOOG META NVDA AMD IBM INTC CSCO ORCL CRM QCOM TXN ADI DIS KO PEP MCD WMT".split(" "));
const sdkURL = "https://finance.sina.com.cn/sinafinancesdk/js/sf_sdk.js";
const limit = 1_000_000;
const vmModule = newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule: compiled }));

async function readText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok || !response.body) throw Error("provider_status");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw Error("provider_size");
    }
    text += decoder.decode(value, { stream: true });
  }
}

function extract(sdk) {
  const marker = "this.xh5_S_KLC_D=";
  const ending = ";return v()()};var H=";
  const start = sdk.indexOf(marker);
  const end = sdk.indexOf(ending);
  if (start < 0 || end <= start || start !== sdk.lastIndexOf(marker) || end !== sdk.lastIndexOf(ending)) {
    throw Error("sdk_structure");
  }
  const source = sdk.slice(start + marker.length, end + ";return v()()}".length);
  if (!source.startsWith("function(t){")) throw Error("sdk_signature");
  return source;
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

async function compare(symbol) {
  const [sdk, raw] = await Promise.all([readText(sdkURL), readText(
    "https://finance.sina.com.cn/us_stock/company/hisdata/klc_kl_" + symbol + ".js"
  )]);
  const match = raw.match(new RegExp('^\\s*var KLC_KL_' + symbol + '="([A-Za-z0-9+/]+)"\\s*;'));
  if (!match) throw Error("daily_format");
  const ctx = (await vmModule).newContext();
  let output;
  try {
    ctx.runtime.setMemoryLimit(32 * 1024 * 1024);
    ctx.runtime.setMaxStackSize(512 * 1024);
    const deadline = Date.now() + 500;
    let polls = 0;
    ctx.runtime.setInterruptHandler(() => Date.now() >= deadline || ++polls > 4000);
    const script = "JSON.stringify((" + extract(sdk) + ")(" + JSON.stringify(match[1]) + ").slice(-252))";
    const result = ctx.evalCode(script);
    if (result.error) {
      result.error.dispose();
      throw Error("decode_failed");
    }
    try {
      output = ctx.getString(result.value);
    } finally {
      result.value.dispose();
    }
  } finally {
    ctx.dispose();
  }
  if (!output || output.length > limit || !JSON.parse(output).length) throw Error("output_size_or_empty");
  return { sdk: await digest(sdk), raw: await digest(raw), output: await digest(output) };
}

export default {
  async fetch(request) {
    const symbol = new URL(request.url).pathname.slice(1);
    if (!symbols.has(symbol)) return new Response("unknown symbol", { status: 404 });
    return Response.json(await compare(symbol));
  }
};
