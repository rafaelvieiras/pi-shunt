import { estimateTokens } from "./text.ts";

export interface ShuntStats {
	blockedReads: number;
	blockedBash: number;
	bulkReads: number;
	codeWrites: number;
	corpusTokens: number;
	answerTokens: number;
	workerInputTokens: number;
	workerOutputTokens: number;
}

export function createStats(): ShuntStats {
	return {
		blockedReads: 0,
		blockedBash: 0,
		bulkReads: 0,
		codeWrites: 0,
		corpusTokens: 0,
		answerTokens: 0,
		workerInputTokens: 0,
		workerOutputTokens: 0,
	};
}

export function addDelegation(
	stats: ShuntStats,
	kind: "bulk_read" | "code_write",
	corpusChars: number,
	answerChars: number,
	usage: { inputTokens?: number; outputTokens?: number },
): void {
	if (kind === "bulk_read") stats.bulkReads++;
	else stats.codeWrites++;
	stats.corpusTokens += estimateTokens(corpusChars);
	stats.answerTokens += estimateTokens(answerChars);
	stats.workerInputTokens += usage.inputTokens ?? 0;
	stats.workerOutputTokens += usage.outputTokens ?? 0;
}

/** Conservative estimate of context tokens the main model did not have to carry. */
export function savedTokens(stats: ShuntStats): number {
	return Math.max(0, stats.corpusTokens - stats.answerTokens);
}

export function statsSummary(stats: ShuntStats): string {
	const saved = savedTokens(stats);
	return (
		`blocked reads: ${stats.blockedReads}, blocked bash: ${stats.blockedBash}, ` +
		`bulk_read: ${stats.bulkReads}, code_write: ${stats.codeWrites}, ` +
		`corpus ~${stats.corpusTokens} tok, answers ~${stats.answerTokens} tok, ` +
		`saved in main context ~${saved} tok; worker used ~${stats.workerInputTokens} in / ~${stats.workerOutputTokens} out tok`
	);
}
