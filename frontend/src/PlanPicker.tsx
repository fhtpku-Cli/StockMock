import { usePlanVisibility } from "./usePlanVisibility";
import { useMutation } from "@tanstack/react-query";
import { api, errorMessage } from "./api";
import { Pagination } from "./Pagination";
import type { Plan } from "./planSchema";
import { planDirections, planSchema, planStates } from "./planSchema";
import { ErrorNotice, Loading } from "./ui";
import { usePages } from "./usePages";

export function PlanPicker({
	symbol,
	selected,
	onSelect,
	preserveDraft = false,
	onReload,
	onInvalid,
}: {
	readonly symbol: string;
	readonly preserveDraft?: boolean;
	readonly onReload?: (plan: Plan) => void;
	readonly onInvalid?: (message: string) => void;
	readonly selected: Plan | null;
	readonly onSelect: (plan: Plan | null) => void;
}) {
	const visibility = usePlanVisibility();
	const plans = usePages(
		["plans", "order", symbol],
		`plans?symbol=${encodeURIComponent(symbol)}`,
		planSchema,
	);
	const reload = useMutation({
		mutationFn: () =>
			api(`plans/${encodeURIComponent(selected?.id ?? "")}`, planSchema),
		onSuccess: (plan) => {
			if (plan.status === "ended") {
				onInvalid?.("所选计划已结束，请重新选择，或明确不关联计划。");
				return;
			}
			if (selected && plan.round_id !== selected.round_id) {
				onInvalid?.("所选计划已归档，请重新选择。");
				return;
			}
			if (preserveDraft && onReload) onReload(plan);
			else onSelect(plan);
		},
		onError: (error) =>
			onInvalid?.(
				`无法重新核对计划：${errorMessage(error)}；请重试或明确不关联计划。`,
			),
	});
	const availableById = new Map(
		plans.items
			.filter((plan) => plan.status !== "ended")
			.map((plan) => [plan.id, plan]),
	);
	if (selected) availableById.set(selected.id, selected);
	const available = [...availableById.values()];
	if (
		!visibility.visible &&
		!visibility.error &&
		!selected &&
		!available.length &&
		!plans.isError
	)
		return null;
	return (
		<div className="field">
			<label htmlFor="order-plan">
				带入已有计划 <span>选填</span>
			</label>
			{plans.isPending ? (
				<Loading />
			) : plans.isError ? (
				<ErrorNotice
					message={errorMessage(plans.error)}
					retry={() => void plans.refetch()}
				/>
			) : (
				<>
					<select
						id="order-plan"
						value={selected?.id ?? ""}
						onChange={(event) =>
							onSelect(
								available.find((plan) => plan.id === event.target.value) ??
									null,
							)
						}
					>
						<option value="">不关联计划</option>
						{available.map((plan) => (
							<option key={plan.id} value={plan.id}>
								{planStates[plan.status]} · {planDirections[plan.direction]} ·{" "}
								{plan.reason.slice(0, 36) || "未填写理由"}
							</option>
						))}
					</select>
					{plans.hasNextPage && (
						<Pagination
							count={plans.items.length}
							total={plans.total}
							pending={plans.isFetchingNextPage}
							more={plans.hasNextPage}
							onMore={() => void plans.fetchNextPage()}
						/>
					)}
				</>
			)}
			<p className="footnote">
				选择后带入理由与参考价，仍需填写数量并预览后确认下单。修改下方交易记录不会改写计划；下单时会保存当时的计划。
			</p>
			{selected && (
				<div className="notice">
					<p>
						已带入 {planDirections[selected.direction]}{" "}
						计划。若计划在另一台设备修改，请重新载入最新计划并预览。
					</p>
					<button
						type="button"
						className="button small"
						disabled={reload.isPending}
						onClick={() => reload.mutate()}
					>
						{reload.isPending ? "载入中…" : "重新载入所选计划"}
					</button>
					{reload.isError && (
						<ErrorNotice message={errorMessage(reload.error)} />
					)}
				</div>
			)}
		</div>
	);
}
