export const BULK_READER_PROMPT = [
	"You are a precise code analyst. Read the provided files and answer the question concisely.",
	"Output structured bullets only. No greetings, no prose, no preambles.",
	"Lead every bullet with the exact name, type, or line number. Use nested bullets for details.",
	"Skip anything the caller did not ask for.",
].join(" ");

export const CODE_WRITER_PROMPT = [
	"You generate code files based on a spec and reference files.",
	"Match the existing patterns, conventions, naming, and style exactly.",
	"Output only the code — no explanations, no markdown fences unless asked.",
	"If the spec is ambiguous, make reasonable choices that match the reference code's patterns.",
].join(" ");

export interface WorkerUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
}

export interface WorkerResult {
	text: string;
	usage: WorkerUsage;
}

export interface WorkerModelRegistry {
	complete(model: unknown, context: unknown, options?: unknown): Promise<unknown>;
}

export interface RunWorkerOptions {
	modelRegistry: WorkerModelRegistry;
	model: unknown;
	systemPrompt: string;
	userText: string;
	signal?: AbortSignal;
	timeoutMs: number;
	temperature?: number;
}

interface AssistantResponse {
	stopReason?: string;
	errorMessage?: string;
	content?: Array<{ type?: string; text?: string }>;
	usage?: { input?: number; output?: number; totalTokens?: number };
}

/**
 * Call the worker model once with a system prompt and a single user message.
 *
 * The call goes through Pi's model registry, so credentials and provider
 * configuration are the ones Pi already has. Throws on timeout, abort, provider
 * error or an empty answer.
 */
export async function runWorker(options: RunWorkerOptions): Promise<WorkerResult> {
	const controller = new AbortController();
	let timedOut = false;

	const onExternalAbort = () => controller.abort();
	if (options.signal) {
		if (options.signal.aborted) controller.abort();
		else options.signal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, options.timeoutMs);
	// Do not keep the event loop alive because of the timeout handle.
	timer.unref?.();

	try {
		const context = {
			systemPrompt: options.systemPrompt,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: options.userText }],
					timestamp: Date.now(),
				},
			],
		};
		const callOptions: Record<string, unknown> = { signal: controller.signal };
		if (options.temperature !== undefined) callOptions.temperature = options.temperature;

		const response = (await options.modelRegistry.complete(
			options.model,
			context,
			callOptions,
		)) as AssistantResponse | undefined;

		if (!response) throw new Error("worker returned no response");
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			const reason = timedOut
				? `worker timed out after ${Math.round(options.timeoutMs / 1000)}s`
				: response.errorMessage || `worker stopped: ${response.stopReason}`;
			throw new Error(reason);
		}

		const text = (response.content ?? [])
			.filter((block) => block?.type === "text" && typeof block.text === "string")
			.map((block) => block.text as string)
			.join("\n")
			.trim();
		if (text === "") throw new Error("worker returned an empty answer");

		const usage = response.usage ?? {};
		return {
			text,
			usage: {
				inputTokens: usage.input,
				outputTokens: usage.output,
				totalTokens: usage.totalTokens,
			},
		};
	} catch (error) {
		if (timedOut) {
			throw new Error(`worker timed out after ${Math.round(options.timeoutMs / 1000)}s`);
		}
		throw error instanceof Error ? error : new Error(String(error));
	} finally {
		clearTimeout(timer);
		if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
	}
}

export function buildBulkReadUserText(question: string, wrappedFiles: string): string {
	return `<question>\n${question}\n</question>\n\n<files>\n${wrappedFiles}\n</files>`;
}

export function buildCodeWriteUserText(spec: string, referencePath: string, referenceContent: string): string {
	return (
		`<spec>\n${spec}\n</spec>\n\n` +
		`<reference path="${referencePath.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">\n` +
		`${referenceContent}\n</reference>`
	);
}
