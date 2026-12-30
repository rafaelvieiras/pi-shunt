export const DEFAULT_MIN_LINES = 350;
export const DEFAULT_TIMEOUT_SECONDS = 60;
export const DEFAULT_MAX_CORPUS_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TEMPERATURE = 0.2;

export interface ShuntConfig {
	disabled: boolean;
	minLines: number;
	timeoutSeconds: number;
	maxCorpusBytes: number;
	temperature: number;
	/** Worker model spec: "provider/modelId" or a bare model id (uses the active provider). */
	model?: string;
	provider?: string;
}

export interface ShuntConfigInput {
	/** Parsed `.pi/shunt.json` for the current project, if any. */
	project?: Record<string, unknown>;
	env?: Record<string, string | undefined>;
}

function positiveInt(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
	}
	return fallback;
}

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed >= min && parsed <= max) return parsed;
	}
	return fallback;
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function truthy(value: unknown): boolean {
	if (value === true) return true;
	if (typeof value !== "string") return false;
	const normalized = value.trim().toLowerCase();
	return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

export function loadConfig(input: ShuntConfigInput = {}): ShuntConfig {
	const env = input.env ?? {};
	const project = input.project ?? {};
	const model = text(env.SHUNT_MODEL) ?? text(project.model);
	const provider = text(env.SHUNT_PROVIDER) ?? text(project.provider);
	return {
		disabled: truthy(env.SHUNT_DISABLED) || project.disabled === true,
		minLines: positiveInt(env.SHUNT_MIN_LINES ?? project.minLines, DEFAULT_MIN_LINES),
		timeoutSeconds: positiveInt(env.SHUNT_TIMEOUT_SECONDS ?? project.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS),
		maxCorpusBytes: positiveInt(env.SHUNT_MAX_CORPUS_BYTES ?? project.maxCorpusBytes, DEFAULT_MAX_CORPUS_BYTES),
		temperature: numberInRange(env.SHUNT_TEMPERATURE ?? project.temperature, DEFAULT_TEMPERATURE, 0, 2),
		model,
		provider,
	};
}

export interface ModelSpec {
	provider?: string;
	modelId: string;
}

/** Split `provider/modelId` at the first slash unless a provider is given explicitly. */
export function parseModelSpec(model: string, provider?: string): ModelSpec {
	if (provider) return { provider, modelId: model };
	const slash = model.indexOf("/");
	if (slash > 0) return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
	return { modelId: model };
}
