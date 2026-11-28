const encoder = new TextEncoder();

export default {
  async fetch(request, env) {
    const authorization = request.headers.get("Authorization") ?? "";
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(authorization));
    const expected = Uint8Array.fromHex(env.PROBE_DIGEST);
    if (!crypto.subtle.timingSafeEqual(digest, expected)) {
      return new Response("Forbidden", { status: 403 });
    }
    const ledger = env.LEDGER.getByName("synthetic");
    const path = new URL(request.url).pathname;
    if (path === "/account" && request.method === "GET") {
      return Response.json(JSON.parse(await ledger.account_summary()));
    }
    if (path === "/prepare" && request.method === "POST") {
      return Response.json(JSON.parse(await ledger.prepare_tick()));
    }
    if (path === "/trade" && request.method === "POST") {
      let order;
      try {
        order = await request.json();
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        return new Response("Invalid JSON", { status: 422 });
      }
      if (order?.symbol !== "TEST199" || order?.quantity !== 100 || Object.keys(order).length !== 2) {
        return new Response("Invalid order", { status: 422 });
      }
      return Response.json(JSON.parse(await ledger.measure_tick()));
    }
    return new Response("Not found", { status: 404 });
  },
};
