import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, parseModelSpec, type ShuntConfig } from "./config.ts";
import { buildCorpus, countLinesUpTo, resolveDisplayPath, wrapCorpus } from "./files.ts";
import { evaluateBash, evaluateRead } from "./gate.ts";
import { addDelegation, createStats, statsSummary, type ShuntStats } from "./stats.ts";
import { countTextLines, estimateTokens, stripCodeFences } from "./text.ts";
import {
	BULK_READER_PROMPT,
	CODE_WRITER_PROMPT,
	buildBulkReadUserText,
	buildCodeWriteUserText,
	runWorker,
} from "./worker.ts";

const PROJECT_CONFIG_PATH = ".pi/shunt.json";

export interface RegisterOptions {
	/** Environment variables, defaults to process.env. */
	env?: Record<string, string | undefined>;
}

function readProjectConfig(cwd: string, trusted: boolean): Record<string, unknown> | undefined {
	if (!trusted) return undefined;
	const file = resolve(cwd, PROJECT_CONFIG_PATH);
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function configFor(ctx: ExtensionContext, env: Record<string, string | undefined>): ShuntConfig {
	const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
	return loadConfig({ env, project: readProjectConfig(ctx.cwd, trusted) });
}

function sessionIdOf(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager?.getSessionId?.() ?? "global";
	} catch {
		return "global";
	}
}

function resolveWorkerModel(ctx: ExtensionContext, cfg: ShuntConfig) {
	const registry = ctx.modelRegistry as
		| { find?: (provider: string, modelId: string) => unknown }
		| undefined;
	if (!registry || typeof registry.find !== "function") return undefined;

	const active = ctx.model as { id?: string; provider?: string } | undefined;
	const spec = cfg.model ? parseModelSpec(cfg.model, cfg.provider) : undefined;
	if (!spec) {
		// No explicit worker configured: delegate to the active model itself. The
		// file still never enters the main context, so the savings stay.
		return active ? active : undefined;
	}
	const provider = spec.provider ?? active?.provider;
	if (!provider) return undefined;
	const found = registry.find(provider, spec.modelId);
	return found;
}

function workerLabel(model: unknown): string {
	if (!model || typeof model !== "object") return "unknown";
	const m = model as { id?: string; provider?: string };
	return m.provider && m.id ? `${m.provider}/${m.id}` : m.id || "unknown";
}

async function writeWithQueue(absolutePath: string, content: string): Promise<void> {
	const run = async () => {
		mkdirSync(dirname(absolutePath), { recursive: true });
		writeFileSync(absolutePath, content.endsWith("\n") ? content : `${content}\n`, "utf8");
	};
	try {
		const mod = (await import("@earendil-works/pi-coding-agent")) as {
			withFileMutationQueue?: (path: string, fn: () => Promise<void>) => Promise<void>;
		};
		if (typeof mod.withFileMutationQueue === "function") {
			await mod.withFileMutationQueue(absolutePath, run);
			return;
		}
	} catch {
		// Fall back to a direct write when the helper is unavailable.
	}
	await run();
}

export function registerShunt(pi: ExtensionAPI, options: RegisterOptions = {}): void {
	const env = options.env ?? (process.env as Record<string, string | undefined>);
	const stats: ShuntStats = createStats();
	const disabledSessions = new Set<string>();

	function configured(ctx: ExtensionContext): { cfg: ShuntConfig; worker: unknown } | undefined {
		const cfg = configFor(ctx, env);
		if (cfg.disabled) return undefined;
		if (disabledSessions.has(sessionIdOf(ctx))) return undefined;
		const worker = resolveWorkerModel(ctx, cfg);
		if (!worker) return undefined;
		return { cfg, worker };
	}

	pi.on("tool_call", async (event, ctx) => {
		const ready = configured(ctx);
		if (!ready) return;

		if (event.toolName === "read") {
			const input = (event.input ?? {}) as { path?: unknown; offset?: unknown; limit?: unknown };
			if (typeof input.path !== "string") return;
			const { absolute, display } = resolveDisplayPath(ctx.cwd, input.path);
			const lines = countLinesUpTo(absolute, ready.cfg.minLines);
			if (lines === null) return;
			const decision = evaluateRead({
				lineCount: lines,
				minLines: ready.cfg.minLines,
				displayPath: display,
				offset: typeof input.offset === "number" ? input.offset : undefined,
				limit: typeof input.limit === "number" ? input.limit : undefined,
			});
			if (!decision.block) return;
			stats.blockedReads++;
			return { block: true, reason: decision.reason };
		}

		if (event.toolName === "bash") {
			const input = (event.input ?? {}) as { command?: unknown };
			if (typeof input.command !== "string") return;
			const decision = evaluateBash({
				command: input.command,
				cwd: ctx.cwd,
				minLines: ready.cfg.minLines,
				countLines: (absolute) => countLinesUpTo(absolute, ready.cfg.minLines),
			});
			if (!decision.block) return;
			stats.blockedBash++;
			return { block: true, reason: decision.reason };
		}
	});

	pi.registerTool({
		name: "bulk_read",
		label: "Bulk Read",
		description:
			"Delegate reading one or more large files to a worker model and return only a concise bullet answer. " +
			"The files never enter your context. Use it instead of reading large files whole, and for questions that span several files. " +
			"One-shot: ask a focused question. Line numbers in the answer can be approximate; confirm exact lines with read offset/limit or grep before editing.",
		promptSnippet:
			"bulk_read: ask a focused question about one or more large files without loading them into context",
		promptGuidelines: [
			"Use bulk_read for questions about files above the line limit instead of reading them whole.",
			"Before editing, confirm exact lines with read offset/limit or grep; bulk_read summaries can omit or misstate line numbers.",
		],
		parameters: Type.Object({
			question: Type.String({ description: "One focused question about the files" }),
			paths: Type.Array(Type.String(), {
				minItems: 1,
				description: "File paths, relative to the working directory or absolute",
			}),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const cfg = configFor(ctx, env);
			if (cfg.disabled) throw new Error("pi-shunt is disabled (SHUNT_DISABLED or /shunt off)");
			const worker = resolveWorkerModel(ctx, cfg);
			if (!worker) {
				throw new Error(
					"pi-shunt: no worker model available. Set SHUNT_MODEL (provider/modelId) or select a model first.",
				);
			}
			const corpus = buildCorpus(ctx.cwd, params.paths, cfg.maxCorpusBytes);
			const wrapped = wrapCorpus(corpus.files);
			const userText = buildBulkReadUserText(params.question, wrapped);
			const result = await runWorker({
				modelRegistry: ctx.modelRegistry as never,
				model: worker,
				systemPrompt: BULK_READER_PROMPT,
				userText,
				signal,
				timeoutMs: cfg.timeoutSeconds * 1000,
				temperature: cfg.temperature,
			});
			addDelegation(stats, "bulk_read", wrapped.length, result.text.length, result.usage);
			const files = corpus.files.map((file) => ({ path: file.display, lines: file.lines, bytes: file.bytes }));
			const corpusTokens = estimateTokens(wrapped.length);
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					files,
					corpusBytes: corpus.totalBytes,
					corpusTokensEstimate: corpusTokens,
					answerChars: result.text.length,
					worker: workerLabel(worker),
					usage: result.usage,
				},
			};
		},
	});

	pi.registerTool({
		name: "code_write",
		label: "Code Write",
		description:
			"Generate code with a worker model from a spec and a reference file, following the reference patterns. " +
			"When target is given, the code goes straight to disk and only a short confirmation returns; the generated code never enters your context. " +
			"Use it for tests, config stubs, type stubs and boilerplate. The reference file is required.",
		promptSnippet:
			"code_write: generate boilerplate code from a spec plus a reference file and write it straight to disk",
		promptGuidelines: [
			"Use code_write for tests, stubs and boilerplate that follow an existing file's pattern; pass that file as reference.",
		],
		parameters: Type.Object({
			spec: Type.String({ description: "What to generate" }),
			reference: Type.String({ description: "Existing file whose patterns and style the worker must match" }),
			target: Type.Optional(
				Type.String({ description: "File to write, relative to the working directory; omit to print the code" }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const cfg = configFor(ctx, env);
			if (cfg.disabled) throw new Error("pi-shunt is disabled (SHUNT_DISABLED or /shunt off)");
			const worker = resolveWorkerModel(ctx, cfg);
			if (!worker) {
				throw new Error(
					"pi-shunt: no worker model available. Set SHUNT_MODEL (provider/modelId) or select a model first.",
				);
			}
			const reference = buildCorpus(ctx.cwd, [params.reference], cfg.maxCorpusBytes).files[0];
			const userText = buildCodeWriteUserText(params.spec, reference.display, reference.content);
			const result = await runWorker({
				modelRegistry: ctx.modelRegistry as never,
				model: worker,
				systemPrompt: CODE_WRITER_PROMPT,
				userText,
				signal,
				timeoutMs: cfg.timeoutSeconds * 1000,
				temperature: cfg.temperature,
			});
			const code = stripCodeFences(result.text);

			if (!params.target) {
				addDelegation(stats, "code_write", reference.bytes + params.spec.length, code.length, result.usage);
				return {
					content: [{ type: "text", text: code }],
					details: {
						reference: reference.display,
						worker: workerLabel(worker),
						usage: result.usage,
					},
				};
			}

			const absoluteTarget = resolve(ctx.cwd, params.target);
			const alreadyExists = existsSync(absoluteTarget);
			if (alreadyExists && ctx.hasUI && typeof ctx.ui?.confirm === "function") {
				const ok = await ctx.ui.confirm("pi-shunt: overwrite file?", absoluteTarget);
				if (!ok) {
					return {
						content: [{ type: "text", text: `Cancelled: ${params.target} was not changed.` }],
						details: { target: params.target, written: false },
					};
				}
			}
			await writeWithQueue(absoluteTarget, code);
			const lines = countTextLines(code.endsWith("\n") ? code : `${code}\n`);
			const bytes = Buffer.byteLength(code, "utf8");
			addDelegation(stats, "code_write", reference.bytes + params.spec.length, 0, result.usage);
			return {
				content: [
					{
						type: "text",
						text:
							`Wrote ${lines} lines to ${params.target} with the worker model (${workerLabel(worker)}). ` +
							`The generated code was not loaded into your context.`,
					},
				],
				details: {
					target: params.target,
					written: true,
					overwrote: alreadyExists,
					lines,
					bytes,
					reference: reference.display,
					worker: workerLabel(worker),
					usage: result.usage,
				},
			};
		},
	});

	pi.registerCommand("shunt", {
		description: "Control pi-shunt: /shunt on | off | status",
		handler: async (args, ctx) => {
			const sessionId = sessionIdOf(ctx);
			const command = (args ?? "").trim().toLowerCase();
			const cfg = configFor(ctx, env);
			const worker = resolveWorkerModel(ctx, cfg);
			const notify = (message: string, level: "info" | "warning" = "info") => {
				if (ctx.hasUI && typeof ctx.ui?.notify === "function") ctx.ui.notify(message, level);
			};

			if (command === "on") {
				disabledSessions.delete(sessionId);
				notify("pi-shunt: on for this session");
				return;
			}
			if (command === "off") {
				disabledSessions.add(sessionId);
				notify("pi-shunt: off for this session");
				return;
			}
			if (command !== "" && command !== "status") {
				notify("Usage: /shunt [on|off|status]", "warning");
				return;
			}
			const sessionState = disabledSessions.has(sessionId) ? "off (this session)" : cfg.disabled ? "off (config)" : "on";
			const modelText = worker ? workerLabel(worker) : "not resolved";
			notify(
				[
					`pi-shunt: ${sessionState}`,
					`min lines: ${cfg.minLines}, timeout: ${cfg.timeoutSeconds}s, worker: ${modelText}`,
					statsSummary(stats),
				].join("\n"),
			);
		},
	});
}
