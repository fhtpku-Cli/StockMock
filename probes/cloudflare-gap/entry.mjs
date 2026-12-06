import entry from "./production-entry.mjs";
export default {
	scheduled: entry.scheduled,
	async fetch(req, env) {
		const url = new URL(req.url);
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(req.headers.get("Authorization") || ""),
		);
		if (
			!crypto.subtle.timingSafeEqual(
				digest,
				Uint8Array.fromHex(env.PROBE_DIGEST),
			)
		)
			return new Response("Forbidden", { status: 403 });
		if (req.method !== "POST" || url.search)
			return new Response(null, { status: 404 });
		if (req.body) {
			const reader = req.body.getReader();
			const first = await reader.read();
			if (!first.done) {
				await reader.cancel();
				return new Response(null, { status: 400 });
			}
		}
		const d = env.LEDGER.getByName("account");
		if (url.pathname === "/facts") return new Response(await d.facts());
		if (url.pathname === "/wake") return new Response(await d.wake_twice());
		if (url.pathname === "/hold" || url.pathname === "/resume") {
			const path = url.pathname === "/hold" ? "enable" : "disable";
			return d.fetch(
				new Request("https://private.invalid/_maintenance/" + path, {
					method: "POST",
					headers: { Authorization: "Bearer " + env.PROBE_MGMT },
				}),
			);
		}
		if (url.pathname === "/closed-write")
			return d.fetch(
				new Request("https://private.invalid/api/journal", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: '{"text":"probe"}',
				}),
			);
		return new Response(null, { status: 404 });
	},
};
