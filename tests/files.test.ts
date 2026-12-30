import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildCorpus, countLinesUpTo, wrapCorpus } from "../src/files.ts";
import { countTextLines, estimateTokens, stripCodeFences } from "../src/text.ts";

function fixture(content: string, name = "file.txt"): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-shunt-"));
	const file = join(dir, name);
	writeFileSync(file, content, "utf8");
	return file;
}

test("countLinesUpTo counts exact lines and stops above the cap", () => {
	const small = fixture("a\nb\nc\n");
	assert.equal(countLinesUpTo(small, 350), 3);

	const noTrailingNewline = fixture("a\nb\nc");
	assert.equal(countLinesUpTo(noTrailingNewline, 350), 3);

	const big = fixture("x\n".repeat(400));
	assert.equal(countLinesUpTo(big, 350), 351);
	assert.equal(countLinesUpTo(big, 400), 400);
});

test("countLinesUpTo ignores missing files, directories and binary files", () => {
	assert.equal(countLinesUpTo("/no/such/file.txt", 350), null);
	assert.equal(countLinesUpTo(tmpdir(), 350), null);
	assert.equal(countLinesUpTo(fixture("a\nb\n", "image.png"), 350), null);
	const withNul = fixture("a\0b\nc\n", "weird.txt");
	assert.equal(countLinesUpTo(withNul, 350), null);
});

test("buildCorpus wraps files and dedupes repeated paths", () => {
	const a = fixture("const x = 1;\n", "a.ts");
	const corpus = buildCorpus("/", [a, a], 10000);
	assert.equal(corpus.files.length, 1);
	assert.equal(corpus.files[0].lines, 1);
	const wrapped = wrapCorpus(corpus.files);
	assert.match(wrapped, /<file path="[^"]*a\.ts">/);
	assert.match(wrapped, /const x = 1;/);
});

test("buildCorpus throws clear errors for missing, binary and oversized input", () => {
	assert.throws(() => buildCorpus("/", [], 1000), /at least one path/);
	assert.throws(() => buildCorpus("/", ["/no/such/file.ts"], 1000), /not found/);
	assert.throws(() => buildCorpus("/", [fixture("x", "photo.jpg")], 1000), /binary/);
	const big = fixture("a\n".repeat(200));
	assert.throws(() => buildCorpus("/", [big], 50), /exceeds/);
});

test("stripCodeFences removes a wrapping fence and keeps the body", () => {
	assert.equal(stripCodeFences("```ts\nconst x = 1;\n```"), "const x = 1;");
	assert.equal(stripCodeFences("```\nline 1\nline 2\n```"), "line 1\nline 2");
	assert.equal(stripCodeFences("const x = 1;"), "const x = 1;");
	assert.equal(stripCodeFences("  \n```js\nexport {};\n```\n"), "export {};");
});

test("countTextLines and estimateTokens are consistent", () => {
	assert.equal(countTextLines(""), 0);
	assert.equal(countTextLines("a\nb\n"), 2);
	assert.equal(countTextLines("a\nb"), 2);
	assert.equal(estimateTokens(400), 100);
	assert.equal(estimateTokens(401), 101);
});
