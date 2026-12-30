import { resolve } from "node:path";

export interface GateDecision {
	block: boolean;
	reason?: string;
}

export interface ReadGateInput {
	lineCount: number;
	minLines: number;
	displayPath: string;
	offset?: number;
	limit?: number;
}

export function evaluateRead(input: ReadGateInput): GateDecision {
	if (input.offset !== undefined || input.limit !== undefined) return { block: false };
	if (input.lineCount <= input.minLines) return { block: false };
	const count = input.lineCount === input.minLines + 1 ? `more than ${input.minLines}` : `${input.lineCount}`;
	return {
		block: true,
		reason:
			`pi-shunt: ${input.displayPath} has ${count} lines, above the ${input.minLines}-line limit. ` +
			`Do not read the whole file. Call bulk_read with one focused question and paths ["${input.displayPath}"] ` +
			`to get a bullet answer without loading the file. ` +
			`For exact lines, use read with offset/limit; targeted reads are always allowed.`,
	};
}

const READ_COMMANDS = new Set(["cat", "head", "tail", "less", "more"]);

export interface ParsedReadCommand {
	cmd: string;
	files: string[];
	/** True when the command asks for a bounded slice (head/tail with -n/-c/number). */
	targeted: boolean;
}

function basenameOf(token: string): string {
	const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
	return slash >= 0 ? token.slice(slash + 1) : token;
}

/** Split a simple command line into tokens, honoring single and double quotes. */
function tokenize(command: string): string[] {
	const tokens: string[] = [];
	const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(command)) !== null) {
		tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
	}
	return tokens;
}

/**
 * Parse a plain file-dump command (`cat file`, `head file`, `tail -n 50 file`,
 * `less file`, `more file`). Returns `null` for anything that is not a single
 * simple read: pipes, redirects, chains, subshells, grep, git, etc.
 */
export function parseSimpleReadCommand(command: string): ParsedReadCommand | null {
	const trimmed = command.trim();
	if (trimmed === "") return null;
	// Pipes, redirects, chains, subshells, background and newlines are targeted reads or not file dumps.
	if (/[|;&<>`\n]|\$\(/.test(trimmed)) return null;

	const tokens = tokenize(trimmed);
	if (tokens.length === 0) return null;
	const cmd = tokens[0];
	if (!READ_COMMANDS.has(cmd) && !READ_COMMANDS.has(basenameOf(cmd))) return null;

	const files: string[] = [];
	let targeted = false;
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "") continue;
		if (token.startsWith("-")) {
			if (cmd === "head" || cmd === "tail") {
				if (/^-\d+$/.test(token) || /^-[nc]\d+$/.test(token) || token === "-n" || token === "-c") {
					targeted = true;
					// `-n 50` / `-c 100`: the next token is a count, not a file.
					if ((token === "-n" || token === "-c") && i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1])) {
						i++;
					}
				}
			}
			continue;
		}
		files.push(token);
	}

	if (files.length === 0) return null;
	return { cmd, files, targeted };
}

export interface BashGateInput {
	command: string;
	cwd: string;
	minLines: number;
	/** Count lines up to minLines; returns null when the file is absent or not text. */
	countLines: (absolutePath: string) => number | null;
}

export function evaluateBash(input: BashGateInput): GateDecision {
	const parsed = parseSimpleReadCommand(input.command);
	if (!parsed) return { block: false };
	if (parsed.targeted) return { block: false };

	for (const file of parsed.files) {
		const absolute = resolve(input.cwd, file);
		const lines = input.countLines(absolute);
		if (lines !== null && lines > input.minLines) {
			const count = lines === input.minLines + 1 ? `more than ${input.minLines}` : `${lines}`;
			return {
				block: true,
				reason:
					`pi-shunt: \`${parsed.cmd} ${file}\` would dump ${count} lines (limit ${input.minLines}) into context. ` +
					`Use bulk_read with a focused question and paths ["${file}"], or a bounded read ` +
					`(for example \`head -n 80 ${file}\` or read with offset and limit).`,
			};
		}
	}
	return { block: false };
}
