// 仅用于隔离演练，公网入口与私有账本使用同一轮专用凭据。
import { secretMatches } from "../cloudflare/ledger-ts/auth";

interface Env {
  REPLAY_ADMIN_KEY: string;
  LEDGER: Fetcher;
  MARKETDATA: Fetcher;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (!env.REPLAY_ADMIN_KEY ||
        !(await secretMatches(req.headers.get("Authorization") ?? "", "Bearer " + env.REPLAY_ADMIN_KEY)))
      return new Response(null, { status: 403 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const path = new URL(req.url).pathname;
    if (path === "/clock") return Response.json({ at: new Date().toISOString() });
    if (path !== "/read") return env.LEDGER.fetch(req);
    const { url, limit } = await req.json<{ url: string; limit: number }>();
    if (url.startsWith("futu:")) return Response.json({
      source: url, retrieved_at: new Date().toISOString(),
      error: ["futu_not_configured", "云端演练无本机 OpenD"],
    });
    const result = await env.MARKETDATA.fetch("https://market.internal/read", {
      method: "POST", body: JSON.stringify({ url, limit }),
    });
    if (!result.ok) {
      const { code, detail } = await result.json<{ code:string; detail:string }>();
      return Response.json({ source: url, retrieved_at: new Date().toISOString(), error: [code, detail] });
    }
    const bytes = new Uint8Array(await result.arrayBuffer());
    const at = new Date().toISOString();
    let binary = "";
    for (let start = 0; start < bytes.length; start += 8192)
      binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    return Response.json({ source: url, retrieved_at: at, body: btoa(binary) });
  },
};
