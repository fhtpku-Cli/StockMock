import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { alertPageSchema, planPageSchema } from "./planSchema";

export function showPlans(
	total: number | undefined,
	unread: number | undefined,
) {
	return (total ?? 0) > 0 || (unread ?? 0) > 0;
}

export function usePlanCount(enabled: boolean) {
	return useQuery({
		enabled,
		queryKey: ["plans", "count"],
		queryFn: () => api("plans?limit=1", planPageSchema),
		refetchInterval: 30000,
	});
}

export function usePlanVisibility() {
	const plans = usePlanCount(true);
	const alerts = useQuery({
		enabled: plans.data?.total === 0,
		queryKey: ["alerts", "count"],
		queryFn: () => api("alerts?unread_only=true&limit=1", alertPageSchema),
		refetchInterval: 30000,
	});
	return {
		visible: showPlans(plans.data?.total, alerts.data?.unread_count),
		error: plans.error ?? alerts.error,
	};
}
