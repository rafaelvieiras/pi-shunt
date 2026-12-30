import { closeSync, openSync, readSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { countTextLines } from "./text.ts";

/** Extensions that are never worth counting or delegating as text. */
const BINARY_EXTENSIONS = new Set([
	".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".avif",
	".pdf", ".zip", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".tar",
	".png", ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac",
	".mp4", ".mkv", ".mov", ".avi", ".webm", ".wmv",
	".woff", ".woff2", ".ttf", ".otf", ".eot",
	".so", ".dll", ".dylib", ".o", ".a", ".class", ".jar", ".wasm", ".exe",
	".sqlite", ".db", ".bin", ".dat", ".der", ".p12", ".keystore",
]);

export function isProbablyText(filePath: string): boolean {
	return !BINARY_EXTENSIONS.has(extname(filePath).toLowerCase());
}

/**
 * Count the lines of a file, stopping once the count exceeds `cap`.
 *
 * Returns:
 *   - the exact line count when it is `<= cap`
 *   - `cap + 1` when the file has more than `cap` lines
 *   - `null` when the path is missing, not a regular file, has a binary
 *     extension, or contains a NUL byte in its first chunk.
 */
export function countLinesUpTo(filePath: string, cap: number): number | null {
	let stats;
	try {
		stats = statSync(filePath);
	} catch {
		return null;
	}
	if (!stats.isFile()) return null;
	if (!isProbablyText(filePath)) return null;

	let fd;
	try {
		fd = openSync(filePath, "r");
	} catch {
		return null;
	}

	const chunk = Buffer.allocUnsafe(64 * 1024);
	let lines = 0;
	let bytes = 0;
	let lastByte = 0;
	try {
		while (bytes < stats.size) {
			const read = readSync(fd, chunk, 0, chunk.length, null);
			if (read <= 0) break;
			if (bytes === 0 && chunk.subarray(0, read).includes(0)) return null;
			bytes += read;
			for (let i = 0; i < read; i++) {
				if (chunk[i] === 0x0a) {
					lines++;
					if (lines > cap) return cap + 1;
				}
			}
			lastByte = chunk[read - 1];
		}
	} finally {
		closeSync(fd);
	}
	if (bytes > 0 && lastByte !== 0x0a) lines++;
	return lines;
}

/** Resolve a path and return it as a short display path relative to `cwd` when possible. */
export function resolveDisplayPath(cwd: string, filePath: string): { absolute: string; display: string } {
	const absolute = resolve(cwd, filePath);
	const rel = relative(cwd, absolute);
	const display = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split("\\").join("/") : absolute;
	return { absolute, display };
}

export interface CorpusFile {
	/** Path as shown to the worker model. */
	display: string;
	content: string;
	lines: number;
	bytes: number;
}

export interface Corpus {
	files: CorpusFile[];
	totalBytes: number;
}

/**
 * Read files into a corpus. Throws with a clear message on missing files,
 * binary files, directories or when the corpus exceeds `maxBytes`.
 */
export function buildCorpus(cwd: string, paths: string[], maxBytes: number): Corpus {
	if (!Array.isArray(paths) || paths.length === 0) {
		throw new Error("bulk_read needs at least one path");
	}
	const files: CorpusFile[] = [];
	const seen = new Set<string>();
	let totalBytes = 0;

	for (const raw of paths) {
		if (typeof raw !== "string" || raw.trim() === "") throw new Error("bulk_read: empty path");
		const { absolute, display } = resolveDisplayPath(cwd, raw);
		if (seen.has(absolute)) continue;
		seen.add(absolute);

		let stats;
		try {
			stats = statSync(absolute);
		} catch {
			throw new Error(`bulk_read: file not found: ${display}`);
		}
		if (!stats.isFile()) throw new Error(`bulk_read: not a regular file: ${display}`);
		if (!isProbablyText(absolute)) throw new Error(`bulk_read: binary file is not supported: ${display}`);

		const buffer = Buffer.alloc(stats.size);
		let fd;
		try {
			fd = openSync(absolute, "r");
			let offset = 0;
			while (offset < stats.size) {
				const read = readSync(fd, buffer, offset, stats.size - offset, offset);
				if (read <= 0) break;
				offset += read;
			}
			if (buffer.subarray(0, Math.min(offset, 4096)).includes(0)) {
				throw new Error(`bulk_read: binary file is not supported: ${display}`);
			}
			totalBytes += offset;
			if (totalBytes > maxBytes) {
				throw new Error(
					`bulk_read: corpus exceeds ${maxBytes} bytes (SHUNT_MAX_CORPUS_BYTES); pass fewer or smaller files`,
				);
			}
			const content = buffer.subarray(0, offset).toString("utf8");
			files.push({
				display,
				content,
				lines: countTextLines(content),
				bytes: offset,
			});
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	return { files, totalBytes };
}

/** Wrap corpus files in XML tags so the worker sees explicit boundaries. */
export function wrapCorpus(files: CorpusFile[]): string {
	return files
		.map((file) => `<file path="${escapeAttribute(file.display)}">\n${file.content}\n</file>`)
		.join("\n\n");
}

function escapeAttribute(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}
