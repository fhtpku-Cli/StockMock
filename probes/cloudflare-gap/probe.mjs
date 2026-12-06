import { Ledger as ProductLedger } from "../../cloudflare/ledger-ts/index.ts";
import { exportLedger } from "../../cloudflare/ledger-ts/transfer.ts";
import { health } from "../../cloudflare/ledger-ts/views/portfolio.ts";
export class Ledger extends ProductLedger {
	async facts() {
		const now = new Date().toISOString(),
			store = this.store;
		const { heartbeat, gaps, state } = store.snapshot((c) => ({
			heartbeat:
				c.all("SELECT last_success FROM worker_heartbeat WHERE id=1")[0]
					?.last_success ?? null,
			gaps: c
				.all(
					"SELECT started_at,ended_at,markets,cause FROM worker_gaps ORDER BY started_at",
				)
				.map((x) => [x.started_at, x.ended_at, x.markets, x.cause]),
			state: c.state(),
		}));
		const view = health(store, now);
		const tables = exportLedger(store)
			.trimEnd()
			.split("\n")
			.slice(1)
			.map((s) => JSON.parse(s));
		return JSON.stringify({
			now,
			heartbeat,
			gaps,
			view_count: view.gap_count_7d,
			recent: view.recent_gaps,
			alarm: await this.ctx.storage.getAlarm(),
			maintenance: this.maintenance.held,
			tables,
			cash: state.cash,
			orders: state.orders.length,
			lots: state.lots.length,
			ledger: state.ledger.length,
			r2: !!this.env.BACKUPS,
		});
	}
	async wake_twice() {
		await this.alarm();
		await this.alarm();
		await this.ensure_alarm();
		const a = await this.ctx.storage.getAlarm();
		await this.ensure_alarm();
		return JSON.stringify({
			first_alarm: a,
			second_alarm: await this.ctx.storage.getAlarm(),
		});
	}
}
export default {
	fetch() {
		return new Response(null, { status: 404 });
	},
};
