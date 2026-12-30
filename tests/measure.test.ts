import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { measure } from "../scripts/measure.ts";

function sessionLine(entry: unknown): string {
	return JSON.stringify(entry);
}

test("measure counts tokens, gate candidates, context carry and delegations", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-shunt-measure-"));
	const now = Date.now();
	const bigOutput = "line\n".repeat(400).trimEnd();
	const lines = [
		sessionLine({ type: "session", id: "s1", timestamp: new Date(now).toISOString(), cwd: dir }),
		sessionLine({
			type: "message",
			message: {
				role: "assistant",
				provider: "9router",
				model: "ocg/test",
				timestamp: now - 3000,
				usage: { input: 100, cacheRead: 1000, cacheWrite: 0, output: 50 },
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "big.ts" } }],
			},
		}),
		sessionLine({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				timestamp: now - 2000,
				content: [{ type: "text", text: bigOutput }],
			},
		}),
		sessionLine({
			type: "message",
			message: {
				role: "assistant",
				provider: "9router",
				model: "ocg/test",
				timestamp: now - 1000,
				usage: { input: 200, cacheRead: 5000, cacheWrite: 0, output: 70 },
				content: [{ type: "toolCall", id: "c2", name: "bulk_read", arguments: { question: "q" } }],
			},
		}),
		sessionLine({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c2",
				toolName: "bulk_read",
				timestamp: now - 500,
				content: [{ type: "text", text: "answer" }],
				details: {
					corpusTokensEstimate: 500,
					answerChars: 400,
					usage: { inputTokens: 480, outputTokens: 100 },
				},
			},
		}),
	];
	writeFileSync(join(dir, "session.jsonl"), lines.join("\n"));

	const report = await measure({
		sessionsDir: dir,
		sinceMs: now - 86400000,
		untilMs: now + 1000,
		minLines: 350,
		provider: "9router",
		model: "ocg/test",
	});

	assert.equal(report.sessions, 1);
	assert.equal(report.requests, 2);
	assert.equal(report.input, 300);
	assert.equal(report.cacheRead, 6000);
	assert.equal(report.output, 120);
	assert.equal(report.toolCalls.read, 1);
	assert.equal(report.toolCalls.bulk_read, 1);
	assert.equal(report.candidates.readCount, 1);
	assert.equal(report.candidates.readTokens > 0, true);
	// One remaining turn carries the read result.
	assert.equal(report.candidates.contextTokenTurns, report.candidates.readTokens);
	assert.equal(report.delegations.bulkReads, 1);
	assert.equal(report.delegations.corpusTokens, 500);
	assert.equal(report.delegations.answerTokens, 100);
	assert.equal(report.delegations.workerInputTokens, 480);
});
