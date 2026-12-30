import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerShunt } from "../src/extension.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function harness() {
	const handlers: Record<string, Handler[]> = {};
	const tools: Record<string, { execute: (...args: any[]) => Promise<any>; description: string }> = {};
	const commands: Record<string, Handler> = {};
	const pi = {
		on(event: string, handler: Handler) {
			(handlers[event] ??= []).push(handler);
		},
		registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any>; description: string }) {
			tools[tool.name] = tool;
		},
		registerCommand(name: string, command: { handler: Handler }) {
			commands[name] = command.handler;
		},
	};
	return { pi, handlers, tools, commands };
}

function project(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "pi-shunt-ext-"));
	for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content, "utf8");
	return root;
}

function makeCtx(cwd: string, complete?: (...args: any[]) => Promise<unknown>, hasUI = false) {
	const notifications: string[] = [];
	const prompts: unknown[] = [];
	const ctx = {
		cwd,
		hasUI,
		model: { id: "ocg/deepseek-v4.1-flash", provider: "9router" },
		modelRegistry: {
			find(provider: string, modelId: string) {
				return provider === "9router" ? { provider, id: modelId } : undefined;
			},
			complete:
				complete ??
				(async () => ({
					stopReason: "stop",
					content: [{ type: "text", text: "- answer bullet" }],
					usage: { input: 20, output: 8, totalTokens: 28 },
				})),
		},
		sessionManager: { getSessionId: () => "session-1" },
		isProjectTrusted: () => true,
		ui: {
			notify(message: string) {
				notifications.push(message);
			},
			async confirm(title: string, message: string) {
				prompts.push([title, message]);
				return true;
			},
		},
	};
	return { ctx, notifications, prompts };
}

const ENV = { SHUNT_MODEL: "9router/ocg/deepseek-v4.1-flash", SHUNT_MIN_LINES: "100" };

test("read and bash hooks block large files and let targeted reads through", async () => {
	const cwd = project({ "big.ts": "line\n".repeat(150), "small.ts": "line\n".repeat(10) });
	const { pi, handlers } = harness();
	registerShunt(pi as never, { env: ENV });
	const { ctx } = makeCtx(cwd);
	const toolCall = handlers.tool_call[0];

	const blocked = (await toolCall({ toolName: "read", input: { path: "big.ts" } }, ctx)) as {
		block: boolean;
		reason: string;
	};
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /bulk_read/);

	assert.equal(await toolCall({ toolName: "read", input: { path: "big.ts", offset: 10, limit: 20 } }, ctx), undefined);
	assert.equal(await toolCall({ toolName: "read", input: { path: "small.ts" } }, ctx), undefined);

	const bashBlocked = (await toolCall(
		{ toolName: "bash", input: { command: "cat big.ts" } },
		ctx,
	)) as { block: boolean };
	assert.equal(bashBlocked.block, true);
	assert.equal(await toolCall({ toolName: "bash", input: { command: "cat big.ts | head -5" } }, ctx), undefined);
});

test("bulk_read delegates the question to the worker and returns only the answer", async () => {
	const cwd = project({ "big.ts": "export const answer = 42;\n".repeat(120) });
	const { pi, tools } = harness();
	registerShunt(pi as never, { env: ENV });

	let capturedContext: any;
	const { ctx } = makeCtx(cwd, async (_model, context) => {
		capturedContext = context;
		return {
			stopReason: "stop",
			content: [{ type: "text", text: "- `answer` is 42 (big.ts:1)" }],
			usage: { input: 300, output: 12, totalTokens: 312 },
		};
	});

	const result = await tools.bulk_read.execute(
		"call-1",
		{ question: "What does big.ts export?", paths: ["big.ts"] },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.content[0].text, "- `answer` is 42 (big.ts:1)");
	assert.equal(capturedContext.systemPrompt.includes("structured bullets only"), true);
	assert.equal(capturedContext.messages[0].content[0].text.includes("export const answer = 42;"), true);
	assert.equal(result.details.files[0].path, "big.ts");
	assert.equal(result.details.worker, "9router/ocg/deepseek-v4.1-flash");
	assert.equal(result.details.usage.inputTokens, 300);
	// The big file content never comes back to the main model.
	assert.equal(JSON.stringify(result.content).includes("export const answer = 42;"), false);
});

test("code_write writes the fence-stripped answer straight to the target", async () => {
	const cwd = project({ "reference.ts": "export const a = 1;\n" });
	const { pi, tools } = harness();
	registerShunt(pi as never, { env: ENV });
	const { ctx } = makeCtx(cwd, async () => ({
		stopReason: "stop",
		content: [{ type: "text", text: "```ts\nexport const b = 2;\n```" }],
		usage: { input: 50, output: 9 },
	}));

	const result = await tools.code_write.execute(
		"call-2",
		{ spec: "Add b", reference: "reference.ts", target: "nested/target.ts" },
		undefined,
		undefined,
		ctx,
	);
	const written = join(cwd, "nested/target.ts");
	assert.equal(existsSync(written), true);
	assert.equal(readFileSync(written, "utf8"), "export const b = 2;\n");
	assert.match(result.content[0].text, /Wrote 1 lines to nested\/target\.ts/);
	assert.equal(result.content[0].text.includes("export const b = 2;"), false);

	const printed = await tools.code_write.execute(
		"call-3",
		{ spec: "Add b", reference: "reference.ts" },
		undefined,
		undefined,
		makeCtx(cwd, async () => ({
			stopReason: "stop",
			content: [{ type: "text", text: "```ts\nexport const c = 3;\n```" }],
		})).ctx,
	);
	assert.equal(printed.content[0].text, "export const c = 3;");
});

test("code_write asks before overwriting an existing file in the UI", async () => {
	const cwd = project({ "reference.ts": "export const a = 1;\n", "target.ts": "old\n" });
	const { pi, tools } = harness();
	registerShunt(pi as never, { env: ENV });
	const { ctx, prompts } = makeCtx(
		cwd,
		async () => ({ stopReason: "stop", content: [{ type: "text", text: "export const d = 4;" }] }),
		true,
	);
	const result = await tools.code_write.execute(
		"call-4",
		{ spec: "Add d", reference: "reference.ts", target: "target.ts" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(prompts.length, 1);
	assert.equal(result.details.written, true);
	assert.equal(result.details.overwrote, true);
});

test("/shunt off disables the gate and status reports counters", async () => {
	const cwd = project({ "big.ts": "line\n".repeat(150) });
	const { pi, handlers, tools, commands } = harness();
	registerShunt(pi as never, { env: ENV });
	const { ctx, notifications } = makeCtx(cwd, undefined, true);
	const toolCall = handlers.tool_call[0];

	await commands.shunt("off", ctx);
	assert.equal(await toolCall({ toolName: "read", input: { path: "big.ts" } }, ctx), undefined);

	await commands.shunt("on", ctx);
	const blocked = (await toolCall({ toolName: "read", input: { path: "big.ts" } }, ctx)) as { block: boolean };
	assert.equal(blocked.block, true);
	await tools.bulk_read.execute(
		"call-5",
		{ question: "q", paths: ["big.ts"] },
		undefined,
		undefined,
		ctx,
	);
	await commands.shunt("status", ctx);
	const status = notifications.at(-1) ?? "";
	assert.match(status, /pi-shunt: on/);
	assert.match(status, /blocked reads: 1/);
	assert.match(status, /bulk_read: 1/);
});

test("the worker defaults to the active model when SHUNT_MODEL is unset", async () => {
	const cwd = project({ "big.ts": "line\n".repeat(150) });
	const { pi, handlers } = harness();
	registerShunt(pi as never, { env: { SHUNT_MIN_LINES: "100" } });
	const { ctx } = makeCtx(cwd);
	const blocked = (await handlers.tool_call[0]({ toolName: "read", input: { path: "big.ts" } }, ctx)) as {
		block: boolean;
	};
	assert.equal(blocked.block, true);
});
