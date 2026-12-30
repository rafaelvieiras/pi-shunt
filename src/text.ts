/** Rough token estimate shared by the status report. */
export function estimateTokens(chars: number): number {
	return Math.max(0, Math.ceil(chars / 4));
}

export function countTextLines(content: string): number {
	if (content === "") return 0;
	let lines = 0;
	for (let i = 0; i < content.length; i++) {
		if (content.charCodeAt(i) === 0x0a) lines++;
	}
	if (!content.endsWith("\n")) lines++;
	return lines;
}

/**
 * Remove a wrapping markdown code fence from generated code.
 *
 * The worker is instructed to output only code, but small models still wrap the
 * answer in fences. Only a fence that wraps the whole answer is stripped; other
 * content is returned trimmed so nothing is lost silently.
 */
export function stripCodeFences(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("```")) return trimmed;
	const firstLineEnd = trimmed.indexOf("\n");
	if (firstLineEnd === -1) return trimmed;
	const trailing = trimmed.endsWith("```");
	const body = trimmed.slice(firstLineEnd + 1, trailing ? trimmed.length - 3 : undefined).trimEnd();
	return body;
}

export function isFenceWrapped(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.startsWith("```") && trimmed.endsWith("```") && trimmed.indexOf("\n") !== -1;
}
