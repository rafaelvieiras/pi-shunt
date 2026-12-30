import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateBash, evaluateRead, parseSimpleReadCommand } from "../src/gate.ts";
import { resolve } from "node:path";

test("evaluateRead blocks a whole-file read above the limit and points to bulk_read", () => {
	const decision = evaluateRead({ lineCount: 900, minLines: 350, displayPath: "src/big.ts" });
	assert.equal(decision.block, true);
	assert.match(decision.reason ?? "", /bulk_read/);
	assert.match(decision.reason ?? "", /src\/big\.ts/);
	assert.match(decision.reason ?? "", /offset\/limit/);
});

test("evaluateRead allows small files and targeted reads", () => {
	assert.equal(evaluateRead({ lineCount: 350, minLines: 350, displayPath: "small.ts" }).block, false);
	assert.equal(evaluateRead({ lineCount: 9000, minLines: 350, displayPath: "big.ts", offset: 800 }).block, false);
	assert.equal(evaluateRead({ lineCount: 9000, minLines: 350, displayPath: "big.ts", limit: 100 }).block, false);
});

test("parseSimpleReadCommand accepts plain dumps and rejects pipelines", () => {
	assert.deepEqual(parseSimpleReadCommand("cat src/big.ts"), {
		cmd: "cat",
		files: ["src/big.ts"],
		targeted: false,
	});
	assert.equal(parseSimpleReadCommand("cat src/big.ts | grep foo"), null);
	assert.equal(parseSimpleReadCommand("cat src/big.ts > out.txt"), null);
	assert.equal(parseSimpleReadCommand("cat a.ts && cat b.ts"), null);
	assert.equal(parseSimpleReadCommand("git show HEAD:big.ts"), null);
	assert.equal(parseSimpleReadCommand("rg pattern src/"), null);
});

test("parseSimpleReadCommand marks head and tail slices as targeted", () => {
	const withFlag = parseSimpleReadCommand("head -n 80 src/big.ts");
	assert.deepEqual(withFlag, { cmd: "head", files: ["src/big.ts"], targeted: true });
	assert.deepEqual(parseSimpleReadCommand("tail -50 src/big.ts"), {
		cmd: "tail",
		files: ["src/big.ts"],
		targeted: true,
	});
	assert.equal(parseSimpleReadCommand("head src/big.ts")?.targeted, false);
	assert.equal(parseSimpleReadCommand("cat -n src/big.ts")?.targeted, false);
});

test("evaluateBash blocks cat on a big file and allows small files", () => {
	const cwd = "/repo";
	const countLines = (absolute: string) =>
		absolute === resolve(cwd, "src/big.ts") ? 351 : absolute === resolve(cwd, "src/small.ts") ? 40 : null;

	const blocked = evaluateBash({ command: "cat src/big.ts", cwd, minLines: 350, countLines });
	assert.equal(blocked.block, true);
	assert.match(blocked.reason ?? "", /bulk_read/);
	assert.match(blocked.reason ?? "", /more than 350 lines/);

	assert.equal(evaluateBash({ command: "cat src/small.ts", cwd, minLines: 350, countLines }).block, false);
	assert.equal(evaluateBash({ command: "cat src/missing.ts", cwd, minLines: 350, countLines }).block, false);
	assert.equal(evaluateBash({ command: "head -n 20 src/big.ts", cwd, minLines: 350, countLines }).block, false);
	assert.equal(evaluateBash({ command: "cat src/big.ts | head", cwd, minLines: 350, countLines }).block, false);
});

test("evaluateBash blocks both files in a multi-file cat when one is big", () => {
	const cwd = "/repo";
	const countLines = (absolute: string) =>
		absolute === resolve(cwd, "src/big.ts") ? 900 : absolute === resolve(cwd, "src/small.ts") ? 10 : null;
	const decision = evaluateBash({
		command: "cat src/small.ts src/big.ts",
		cwd,
		minLines: 350,
		countLines,
	});
	assert.equal(decision.block, true);
});
