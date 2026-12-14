import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { Adjustments } from "./Adjustments";
import { Archive } from "./Archive";
import { api, errorMessage, time } from "./api";
import { refreshAfterRoundReset } from "./refreshAfterRoundReset";
import { acknowledgmentSchema, roundsSchema } from "./schema";
import { ErrorNotice, Loading, Modal } from "./ui";
import { useOnline } from "./useOnline";
export function Settings({
	onClose,
	onLogout,
}: {
	readonly onClose: () => void;
	readonly onLogout: () => void;
}) {
	const online = useOnline();
	const [adjusting, setAdjusting] = useState(false);
	const [archiveId, setArchiveId] = useState<string | null>(null);
	const [confirmation, setConfirmation] = useState("");
	const [resetId] = useState(() => crypto.randomUUID());
	const client = useQueryClient();
	const rounds = useQuery({
		queryKey: ["rounds"],
		queryFn: () => api("rounds", roundsSchema),
	});
	const reset = useMutation({
		mutationFn: () =>
			api("rounds/reset", z.object({ round_id: z.string() }), {
				request_id: resetId,
				confirmation,
			}),
		onSuccess: async () => {
			await refreshAfterRoundReset(client);
			onClose();
		},
	});
	const logout = useMutation({
		mutationFn: () => api("auth/logout", acknowledgmentSchema, {}),
		onSuccess: () => {
			client.clear();
			onLogout();
		},
	});
	return (
		<>
			<Modal
				title="练习设置"
				onClose={onClose}
				closeDisabled={reset.isPending || logout.isPending}
			>
				<div className="settings-section">
					<h3>练习轮次</h3>
					{rounds.isPending ? (
						<Loading />
					) : rounds.isError ? (
						<ErrorNotice message={errorMessage(rounds.error)} />
					) : (
						[...rounds.data]
							.sort((a, b) => a.created_at.localeCompare(b.created_at))
							.map((r, index) => (
								<div key={r.id} className="round-row">
									<span>练习轮次 {index + 1}</span>
									<small>
										{time(r.created_at)} ·{" "}
										{r.archived_at ? "已归档" : "当前轮次"}
									</small>
									{r.archived_at && (
										<button
											type="button"
											className="text-button"
											onClick={() => setArchiveId(r.id)}
										>
											查看历史
										</button>
									)}
								</div>
							))
					)}
				</div>
				<div className="settings-section">
					<h3>个人空间</h3>
					<p>这里的资金与交易均为模拟，不连接真实证券账户。</p>
					<button
						type="button"
						className="button"
						onClick={() => logout.mutate()}
						disabled={logout.isPending}
					>
						退出登录
					</button>
					{logout.isError && (
						<ErrorNotice message={errorMessage(logout.error)} />
					)}
				</div>
				<div className="settings-section">
					<h3>公司行动</h3>
					<p>核对公告后，人工登记分红、拆股或合股，保留完整账本依据。</p>
					<button
						type="button"
						className="button"
						onClick={() => setAdjusting(true)}
					>
						分红与拆股
					</button>
				</div>
				<div className="settings-section">
					<h3>开始新练习</h3>
					<p className="footnote">
						结束当前轮次后保留历史记录，新轮次恢复 100
						万元本金。有进行中的委托时，请先等待结束或撤单。
					</p>
					<label htmlFor="reset-confirm">输入“重新开始”以确认</label>
					<input
						id="reset-confirm"
						value={confirmation}
						onChange={(e) => setConfirmation(e.target.value)}
						autoComplete="off"
					/>
					<button
						type="button"
						className="button danger"
						disabled={!online || confirmation !== "重新开始" || reset.isPending}
						onClick={() => reset.mutate()}
					>
						{reset.isPending ? "正在归档…" : "归档本轮，开始新练习"}
					</button>
					{reset.isError && <ErrorNotice message={errorMessage(reset.error)} />}
				</div>
				<p className="footnote">
					手机和电脑登录同一个云端账户。电脑关机后，云端仍会处理模拟委托和计划提示。交易需联网，账户不做离线缓存。港股可查看报价与日线，暂不提供分时行情和模拟交易。
				</p>
			</Modal>
			{adjusting && <Adjustments onClose={() => setAdjusting(false)} />}
			{archiveId && (
				<Archive roundId={archiveId} onClose={() => setArchiveId(null)} />
			)}
		</>
	);
}
