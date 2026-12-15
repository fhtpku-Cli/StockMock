import { ArrowRight } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { reviewCursorSchema } from "./reviewSchema";
import { ErrorNotice } from "./ui";

export function ReviewEntry({
	roundId,
	open,
}: {
	readonly roundId: string;
	readonly open: () => void;
}) {
	const query = useQuery({
		queryKey: ["reviews", "count", roundId],
		queryFn: () =>
			api("reviews/page?review_state=todo&limit=1", reviewCursorSchema),
		refetchInterval: 30000,
	});
	if (query.isError)
		return (
			<ErrorNotice
				message="暂时无法读取待复盘笔数。"
				retry={() => void query.refetch()}
			/>
		);
	if (query.data?.round_id !== roundId) return null;
	const { pending, needs_update } = query.data.counts;
	const count = pending + needs_update;
	return count ? (
		<button type="button" className="text-button" onClick={open}>
			待复盘 {count} 笔 <ArrowRight />
		</button>
	) : null;
}
