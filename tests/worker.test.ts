import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBulkReadUserText, runWorker } from "../src/worker.ts";

const model = { id: "ocg/worker", provider: "9router" };

test("runWorker returns the text answer and usage from the model registry", async () => {
	let seenContext: unknown;
	let seenOptions: Record<string, unknown> | undefined;
	const result = await runWorker({
		modelRegistry: {
			async complete(_model, context, options) {
				seenContext = context;
				seenOptions = options as Record<string, unknown>;
				return {
					stopReason: "stop",
					content: [{ type: "text", text: " - point one\n- point two " }],
					usage: { input: 12, output: 7, totalTokens: 19 },
				};
			},
		},
		model,
		systemPrompt: "SYSTEM",
		userText: "USER",
		timeoutMs: 1000,
		temperature: 0.2,
	});
	assert.equal(result.text, "- point one\n- point two");
	assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 7, totalTokens: 19 });
	const context = seenContext as { systemPrompt: string; messages: Array<{ role: string }> };
	assert.equal(context.systemPrompt, "SYSTEM");
	assert.equal(context.messages[0].role, "user");
	assert.equal(seenOptions?.temperature, 0.2);
});

test("runWorker throws on provider error and empty answers", async () => {
	await assert.rejects(
		runWorker({
			modelRegistry: {
				async complete() {
					return { stopReason: "error", errorMessage: "boom", content: [] };
				},
			},
			model,
			systemPrompt: "S",
			userText: "U",
			timeoutMs: 1000,
		}),
		/boom/,
	);

	await assert.rejects(
		runWorker({
			modelRegistry: {
				async complete() {
					return { stopReason: "stop", content: [{ type: "text", text: "   " }] };
				},
			},
			model,
			systemPrompt: "S",
			userText: "U",
			timeoutMs: 1000,
		}),
		/empty answer/,
	);
});

test("runWorker times out and reports the timeout", async () => {
	const controller = new AbortController();
	await assert.rejects(
		runWorker({
			modelRegistry: {
				complete(_model, _context, options) {
					return new Promise((resolve) => {
						const signal = (options as { signal: AbortSignal }).signal;
						signal.addEventListener("abort", () => resolve({ stopReason: "aborted", content: [] }));
					});
				},
			},
			model,
			systemPrompt: "S",
			userText: "U",
			signal: controller.signal,
			timeoutMs: 20,
		}),
		/timed out/,
	);
});

test("buildBulkReadUserText wraps question and files in XML blocks", () => {
	const text = buildBulkReadUserText("What does x do?", '<file path="a.ts">\nx\n</file>');
	assert.match(text, /<question>\nWhat does x do\?\n<\/question>/);
	assert.match(text, /<files>\n<file path="a\.ts">/);
});
