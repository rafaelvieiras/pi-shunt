import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MIN_LINES, loadConfig, parseModelSpec } from "../src/config.ts";

test("loadConfig returns defaults for an empty environment", () => {
	const cfg = loadConfig({ env: {} });
	assert.equal(cfg.disabled, false);
	assert.equal(cfg.minLines, DEFAULT_MIN_LINES);
	assert.equal(cfg.timeoutSeconds, 60);
	assert.equal(cfg.model, undefined);
});

test("environment variables override the project config", () => {
	const cfg = loadConfig({
		project: { minLines: 500, model: "9router/ocg/worker-a", timeoutSeconds: 45 },
		env: { SHUNT_MIN_LINES: "200", SHUNT_MODEL: "9router/ocg/worker-b", SHUNT_TIMEOUT_SECONDS: "90" },
	});
	assert.equal(cfg.minLines, 200);
	assert.equal(cfg.model, "9router/ocg/worker-b");
	assert.equal(cfg.timeoutSeconds, 90);
});

test("project config applies when the environment is empty", () => {
	const cfg = loadConfig({ project: { minLines: 500, model: "ocg/worker" }, env: {} });
	assert.equal(cfg.minLines, 500);
	assert.equal(cfg.model, "ocg/worker");
});

test("invalid numbers fall back to the default", () => {
	const cfg = loadConfig({ env: { SHUNT_MIN_LINES: "abc", SHUNT_TIMEOUT_SECONDS: "-5" } });
	assert.equal(cfg.minLines, DEFAULT_MIN_LINES);
	assert.equal(cfg.timeoutSeconds, 60);
});

test("disabled is true for project true or truthy env values", () => {
	assert.equal(loadConfig({ project: { disabled: true } }).disabled, true);
	assert.equal(loadConfig({ env: { SHUNT_DISABLED: "1" } }).disabled, true);
	assert.equal(loadConfig({ env: { SHUNT_DISABLED: "false" } }).disabled, false);
	assert.equal(loadConfig({ env: { SHUNT_DISABLED: "" } }).disabled, false);
});

test("parseModelSpec splits only the first slash", () => {
	assert.deepEqual(parseModelSpec("9router/ocg/deepseek-v4.1-flash"), {
		provider: "9router",
		modelId: "ocg/deepseek-v4.1-flash",
	});
	assert.deepEqual(parseModelSpec("ocg/deepseek-v4.1-flash", "9router"), {
		provider: "9router",
		modelId: "ocg/deepseek-v4.1-flash",
	});
	assert.deepEqual(parseModelSpec("deepseek-v4.1-flash"), { modelId: "deepseek-v4.1-flash" });
});
