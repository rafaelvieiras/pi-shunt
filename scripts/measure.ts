#!/usr/bin/env node
/**
 * pi-shunt baseline and usage report.
 *
 * Reads Pi session logs (JSONL) and reports:
 *   - requests and token usage (fresh input, cache read/write, output)
 *   - tool calls by tool
 *   - gate candidates: whole-file reads and plain file dumps above the line limit
 *   - how many later turns in the session would carry those tokens
 *   - pi-shunt delegation events (bulk_read / code_write) when present
 *   - optional 9router cross-check through ssh + sqlite3 (server-side view)
 *
 * Usage:
 *   node scripts/measure.ts --days 14
 *   node scripts/measure.ts --days 14 --provider 9router --model ocg/deepseek-v4.1-flash
 *   node scripts/measure.ts --days 14 --json report.json \
 *     --9router-ssh root@host --9router-db /path/to/data.sqlite
 */
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseSimpleReadCommand } from "../src/gate.ts";
import { countTextLines, estimateTokens } from "../src/text.ts";

const ANSWER_RATIO = 0.13; // smoke: 1.643 of 12.759 chars returned from the worker

export interface DayBucket {
	date: string;
	requests: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	candidateReads: number;
	candidateReadTokens: number;
	candidateBash: number;
	candidateBashTokens: number;
	bulkReads: number;
	codeWrites: number;
}

export interface Report {
	since: string;
	until: string;
	days: number;
	minLines: number;
	filters: { provider?: string; model?: string };
	sessions: number;
	requests: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	cacheShare: number;
	models: Record<string, { requests: number; input: number; cacheRead: number; output: number }>;
	toolCalls: Record<string, number>;
	toolResultTokens: Record<string, number>;
	toolResultCalls: Record<string, number>;
	candidates: {
		readCount: number;
		readTokens: number;
		bashCount: number;
		bashTokens: number;
		uniqueFiles: string[];
		contextTokenTurns: number;
		estimatedSavedTokens: number;
		estimatedSavedTokenTurns: number;
	};
	delegations: {
		bulkReads: number;
		codeWrites: number;
		corpusTokens: number;
		answerTokens: number;
		generatedTokens: number;
		workerInputTokens: number;
		workerOutputTokens: number;
	};
	byDay: Record<string, DayBucket>;
	nineRouter?: Array<{ date: string; requests: number; prompt: number; cached: number; completion: number }>;
}

interface PendingCall {
	name: string;
	arguments: Record<string, unknown>;
	turn: number;
}

interface CandidateEvent {
	turn: number;
	tokens: number;
	file: string;
}

function parseArgs(argv: string[]) {
	const args: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const item = argv[i];
		if (!item.startsWith("--")) continue;
		const key = item.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) args[key] = true;
		else {
			args[key] = next;
			i++;
		}
	}
	return args;
}

function* walkJsonl(dir: string): Generator<string> {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) yield* walkJsonl(full);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield full;
	}
}

function emptyDay(date: string): DayBucket {
	return {
		date,
		requests: 0,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		candidateReads: 0,
		candidateReadTokens: 0,
		candidateBash: 0,
		candidateBashTokens: 0,
		bulkReads: 0,
		codeWrites: 0,
	};
}

function dayFor(byDay: Record<string, DayBucket>, timestamp: number): DayBucket {
	const date = new Date(timestamp).toISOString().slice(0, 10);
	return (byDay[date] ??= emptyDay(date));
}

export async function measure(options: {
	sessionsDir: string;
	sinceMs: number;
	untilMs: number;
	minLines: number;
	provider?: string;
	model?: string;
}): Promise<Report> {
	const report: Report = {
		since: new Date(options.sinceMs).toISOString(),
		until: new Date(options.untilMs).toISOString(),
		days: Math.max(1, Math.round((options.untilMs - options.sinceMs) / 86400000)),
		minLines: options.minLines,
		filters: { provider: options.provider, model: options.model },
		sessions: 0,
		requests: 0,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		cacheShare: 0,
		models: {},
		toolCalls: {},
		toolResultTokens: {},
		toolResultCalls: {},
		candidates: {
			readCount: 0,
			readTokens: 0,
			bashCount: 0,
			bashTokens: 0,
			uniqueFiles: [],
			contextTokenTurns: 0,
			estimatedSavedTokens: 0,
			estimatedSavedTokenTurns: 0,
		},
		delegations: {
			bulkReads: 0,
			codeWrites: 0,
			corpusTokens: 0,
			answerTokens: 0,
			generatedTokens: 0,
			workerInputTokens: 0,
			workerOutputTokens: 0,
		},
		byDay: {},
	};
	const uniqueFiles = new Set<string>();

	for (const file of walkJsonl(options.sessionsDir)) {
		let mtime: number;
		try {
			mtime = statSync(file).mtimeMs;
		} catch {
			continue;
		}
		// A session active inside the window has mtime inside the window.
		if (mtime < options.sinceMs) continue;

		let sessionMatched = false;
		let turns = 0;
		const pending = new Map<string, PendingCall>();
		const sessionCandidates: CandidateEvent[] = [];

		const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
		for await (const line of lines) {
			if (!line.includes('"type":"message"')) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry.type !== "message") continue;
			const message = entry.message ?? {};
			const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
			if (timestamp === undefined) continue;
			if (timestamp < options.sinceMs || timestamp > options.untilMs) continue;

			if (message.role === "assistant") {
				if (options.provider && message.provider !== options.provider) continue;
				if (options.model && message.model !== options.model) continue;
				sessionMatched = true;
				report.requests++;
				const usage = message.usage ?? {};
				const input = Number(usage.input ?? 0);
				const cacheRead = Number(usage.cacheRead ?? 0);
				const cacheWrite = Number(usage.cacheWrite ?? 0);
				const output = Number(usage.output ?? 0);
				report.input += input;
				report.cacheRead += cacheRead;
				report.cacheWrite += cacheWrite;
				report.output += output;
				const key = `${message.provider ?? "?"}/${message.model ?? "?"}`;
				const modelBucket = (report.models[key] ??= { requests: 0, input: 0, cacheRead: 0, output: 0 });
				modelBucket.requests++;
				modelBucket.input += input;
				modelBucket.cacheRead += cacheRead;
				modelBucket.output += output;
				const day = dayFor(report.byDay, timestamp);
				day.requests++;
				day.input += input;
				day.cacheRead += cacheRead;
				day.cacheWrite += cacheWrite;
				day.output += output;

				const turn = turns++;
				const content = Array.isArray(message.content) ? message.content : [];
				for (const block of content) {
					if (block?.type !== "toolCall") continue;
					const name = String(block.name ?? "?");
					report.toolCalls[name] = (report.toolCalls[name] ?? 0) + 1;
					pending.set(String(block.id ?? ""), {
						name,
						arguments: (block.arguments ?? {}) as Record<string, unknown>,
						turn,
					});
				}
				continue;
			}

			if (message.role === "toolResult") {
				const call = pending.get(String(message.toolCallId ?? ""));
				if (!call) continue;
				pending.delete(String(message.toolCallId ?? ""));
				const content = Array.isArray(message.content) ? message.content : [];
				const text = content
					.filter((block: any) => block?.type === "text" && typeof block.text === "string")
					.map((block: any) => block.text as string)
					.join("\n");
				const chars = text.length;
				const tokens = estimateTokens(chars);
				const linesCount = countTextLines(text);
				const day = dayFor(report.byDay, timestamp);
				report.toolResultTokens[call.name] = (report.toolResultTokens[call.name] ?? 0) + tokens;
				report.toolResultCalls[call.name] = (report.toolResultCalls[call.name] ?? 0) + 1;

				if (call.name === "read" && call.arguments.offset === undefined && call.arguments.limit === undefined) {
					const filePath = String(call.arguments.path ?? "");
					if (linesCount > options.minLines) {
						report.candidates.readCount++;
						report.candidates.readTokens += tokens;
						if (filePath) uniqueFiles.add(filePath);
						sessionCandidates.push({ turn: call.turn, tokens, file: filePath });
						day.candidateReads++;
						day.candidateReadTokens += tokens;
					}
				} else if (call.name === "bash") {
					const command = String(call.arguments.command ?? "");
					const parsed = parseSimpleReadCommand(command);
					if (parsed && !parsed.targeted && linesCount > options.minLines) {
						report.candidates.bashCount++;
						report.candidates.bashTokens += tokens;
						for (const f of parsed.files) uniqueFiles.add(f);
						sessionCandidates.push({ turn: call.turn, tokens, file: parsed.files[0] ?? "" });
						day.candidateBash++;
						day.candidateBashTokens += tokens;
					}
				} else if (call.name === "bulk_read" || call.name === "code_write") {
					const details = (message.details ?? {}) as Record<string, unknown>;
					const usage = (details.usage ?? {}) as Record<string, unknown>;
					if (call.name === "bulk_read") {
						report.delegations.bulkReads++;
						day.bulkReads++;
						report.delegations.corpusTokens += Number(details.corpusTokensEstimate ?? 0);
						report.delegations.answerTokens += estimateTokens(Number(details.answerChars ?? chars));
					} else {
						report.delegations.codeWrites++;
						day.codeWrites++;
						if (details.written === true) {
							report.delegations.generatedTokens += estimateTokens(Number(details.bytes ?? 0));
							report.delegations.answerTokens += 0;
						} else {
							report.delegations.answerTokens += tokens;
						}
					}
					report.delegations.workerInputTokens += Number(usage.inputTokens ?? 0);
					report.delegations.workerOutputTokens += Number(usage.outputTokens ?? 0);
				}
			}
		}

		if (sessionMatched) {
			report.sessions++;
			// Context carry: each candidate token set stays in context for the
			// assistant turns after the tool call, up to the end of the session.
			for (const candidate of sessionCandidates) {
				report.candidates.contextTokenTurns += candidate.tokens * Math.max(0, turns - 1 - candidate.turn);
			}
		}
	}

	const prompt = report.input + report.cacheRead + report.cacheWrite;
	report.cacheShare = prompt > 0 ? report.cacheRead / prompt : 0;
	const grossCandidateTokens = report.candidates.readTokens + report.candidates.bashTokens;
	report.candidates.estimatedSavedTokens = Math.round(grossCandidateTokens * (1 - ANSWER_RATIO));
	report.candidates.estimatedSavedTokenTurns = Math.round(report.candidates.contextTokenTurns * (1 - ANSWER_RATIO));
	report.candidates.uniqueFiles = [...uniqueFiles];
	return report;
}

function queryNineRouter(options: {
	ssh: string;
	db: string;
	sinceIso: string;
	untilIso: string;
	provider: string;
	model?: string;
}): Array<{ date: string; requests: number; prompt: number; cached: number; completion: number }> {
	const modelFilter = options.model ? `and model='${options.model.replaceAll("'", "''")}'` : "";
	const sql =
		`select date(timestamp), count(*), sum(promptTokens), ` +
		`sum(cast(coalesce(json_extract(tokens,'$.cached_tokens'),0) as integer)), sum(completionTokens) ` +
		`from usageHistory where timestamp >= '${options.sinceIso}' and timestamp <= '${options.untilIso}' ` +
		`and provider='${options.provider.replaceAll("'", "''")}' ${modelFilter} ` +
		`group by 1 order by 1;\n`;
	const output = execFileSync("ssh", [options.ssh, `sqlite3 -readonly ${options.db}`], {
		input: sql,
		encoding: "utf8",
	});
	return output
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [date, requests, prompt, cached, completion] = line.split("|");
			return {
				date,
				requests: Number(requests),
				prompt: Number(prompt),
				cached: Number(cached),
				completion: Number(completion),
			};
		});
}

function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

export function renderReport(report: Report): string {
	const out: string[] = [];
	const prompt = report.input + report.cacheRead + report.cacheWrite;
	out.push(`# pi-shunt report`);
	out.push(`window: ${report.since.slice(0, 10)} .. ${report.until.slice(0, 10)} (${report.days} days), min lines: ${report.minLines}`);
	if (report.filters.provider || report.filters.model) {
		out.push(`filters: provider=${report.filters.provider ?? "*"} model=${report.filters.model ?? "*"}`);
	}
	out.push("");
	out.push("## Pi sessions");
	out.push(`sessions: ${report.sessions}, requests: ${formatNumber(report.requests)}`);
	out.push(
		`tokens: fresh input ${formatNumber(report.input)}, cache read ${formatNumber(report.cacheRead)}, ` +
			`cache write ${formatNumber(report.cacheWrite)}, output ${formatNumber(report.output)}; ` +
			`prompt ${formatNumber(prompt)}; cache share ${(report.cacheShare * 100).toFixed(1)}%`,
	);
	out.push("");
	out.push("### Models");
	for (const [key, value] of Object.entries(report.models).sort((a, b) => b[1].requests - a[1].requests)) {
		out.push(`- ${key}: ${formatNumber(value.requests)} req, input ${formatNumber(value.input)}, cache ${formatNumber(value.cacheRead)}, output ${formatNumber(value.output)}`);
	}
	out.push("");
	out.push("### Tool calls");
	out.push(
		Object.entries(report.toolCalls)
			.sort((a, b) => b[1] - a[1])
			.map(([name, count]) => `${name}=${count}`)
			.join(", ") || "(none)",
	);
	out.push("");
	out.push("### Tool result tokens (content sent back to the model)");
	out.push(
		Object.entries(report.toolResultTokens)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 12)
			.map(([name, tokens]) => `- ${name}: ~${formatNumber(tokens)} tokens (${formatNumber(report.toolResultCalls[name] ?? 0)} results)`)
			.join("\n") || "(none)",
	);
	out.push("");
	out.push("### Gate candidates (what pi-shunt would block)");
	const c = report.candidates;
	out.push(
		`- whole-file read above ${report.minLines} lines: ${formatNumber(c.readCount)} calls, ~${formatNumber(c.readTokens)} tokens, ` +
			`${c.uniqueFiles.length} distinct paths`,
	);
	out.push(`- plain bash file dump above ${report.minLines} lines: ${formatNumber(c.bashCount)} calls, ~${formatNumber(c.bashTokens)} tokens`);
	out.push(`- context carry: ~${formatNumber(c.contextTokenTurns)} token-turns (tokens times later turns in the session)`);
	out.push(
		`- if each candidate returned a worker answer (~${Math.round(ANSWER_RATIO * 100)}% of corpus): ` +
			`~${formatNumber(c.estimatedSavedTokens)} tokens saved once, ~${formatNumber(c.estimatedSavedTokenTurns)} token-turns saved`,
	);
	out.push("");
	out.push("### pi-shunt delegations");
	const d = report.delegations;
	out.push(
		`- bulk_read: ${d.bulkReads} calls, corpus ~${formatNumber(d.corpusTokens)} tokens, answers ~${formatNumber(d.answerTokens)} tokens; ` +
			`code_write: ${d.codeWrites} calls, generated ~${formatNumber(d.generatedTokens)} tokens (not loaded into main context)`,
	);
	out.push(`- worker usage: input ~${formatNumber(d.workerInputTokens)}, output ~${formatNumber(d.workerOutputTokens)} tokens`);
	out.push("");
	out.push("### By day");
	out.push("| date | req | fresh in | cache read | output | gate reads | gate read tok | gate bash | gate bash tok | bulk_read | code_write |");
	out.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
	const days = Object.values(report.byDay).sort((a, b) => a.date.localeCompare(b.date));
	for (const day of days) {
		out.push(
			`| ${day.date} | ${formatNumber(day.requests)} | ${formatNumber(day.input)} | ${formatNumber(day.cacheRead)} | ${formatNumber(day.output)} | ` +
				`${day.candidateReads} | ${formatNumber(day.candidateReadTokens)} | ${day.candidateBash} | ${formatNumber(day.candidateBashTokens)} | ` +
				`${day.bulkReads} | ${day.codeWrites} |`,
		);
	}
	if (report.nineRouter && report.nineRouter.length > 0) {
		out.push("");
		out.push("### 9router (server-side, all clients)");
		out.push("| date | req | prompt tok | cached tok | cache % | completion tok |");
		out.push("|---|---:|---:|---:|---:|---:|");
		for (const row of report.nineRouter) {
			const cachePct = row.prompt > 0 ? ((row.cached / row.prompt) * 100).toFixed(1) : "0.0";
			out.push(
				`| ${row.date} | ${formatNumber(row.requests)} | ${formatNumber(row.prompt)} | ${formatNumber(row.cached)} | ${cachePct}% | ${formatNumber(row.completion)} |`,
			);
		}
	}
	return out.join("\n");
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const days = Number(args.days ?? 14);
	const untilMs = args.until ? Date.parse(`${args.until}T23:59:59Z`) : Date.now();
	const sinceMs = args.since
		? Date.parse(`${args.since}T00:00:00Z`)
		: untilMs - Math.max(1, days) * 86400000;
	const sessionsDir = args.sessions
		? resolve(String(args.sessions))
		: join(homedir(), ".pi", "agent", "sessions");
	if (!existsSync(sessionsDir)) {
		console.error(`sessions dir not found: ${sessionsDir}`);
		process.exit(1);
	}
	const report = await measure({
		sessionsDir,
		sinceMs,
		untilMs,
		minLines: Number(args["min-lines"] ?? 350),
		provider: args.provider ? String(args.provider) : undefined,
		model: args.model ? String(args.model) : undefined,
	});
	if (args["9router-ssh"] && args["9router-db"]) {
		try {
			report.nineRouter = queryNineRouter({
				ssh: String(args["9router-ssh"]),
				db: String(args["9router-db"]),
				sinceIso: new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
				untilIso: new Date(untilMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
				provider: String(args["9router-provider"] ?? "opencode-go"),
				model: args["9router-model"] ? String(args["9router-model"]) : undefined,
			});
		} catch (error) {
			console.error(`9router query failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	console.log(renderReport(report));
	if (args.json) {
		writeFileSync(String(args.json), `${JSON.stringify(report, null, 2)}\n`);
		console.error(`json written to ${args.json}`);
	}
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
	await main();
}
