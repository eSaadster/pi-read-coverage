/**
 * Read Coverage Extension
 *
 * Project-local pi extension that overrides the built-in `read` tool, delegates
 * to the original implementation, and annotates each read result with the exact
 * percentage of the file that was exposed to the model.
 *
 * It accounts for:
 * - `offset` / `limit` arguments
 * - built-in read truncation (50KB / 2000 lines)
 * - cumulative unique line coverage across repeated reads of the same file
 */

import type { ExtensionAPI, ReadToolDetails } from "@earendil-works/pi-coding-agent";
import { createReadTool, formatSize } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

type ReadCoverageDetails = ReadToolDetails & {
	readCoverage?: {
		path: string;
		absolutePath: string;
		totalLines: number;
		totalBytes: number;
		requestedStartLine: number;
		requestedEndLine: number;
		deliveredStartLine: number;
		deliveredEndLine: number;
		deliveredLines: number;
		deliveredBytes: number;
		linePercent: number;
		bytePercent: number;
		cumulativeLines: number;
		cumulativeLinePercent: number;
		truncated: boolean;
	};
};

type Range = { start: number; end: number }; // inclusive, 1-indexed

const cumulativeRanges = new Map<string, Range[]>();
let currentTurnReads: Array<NonNullable<ReadCoverageDetails["readCoverage"]>> = [];

function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 100;
	return Math.max(0, Math.min(100, value));
}

function formatPercent(value: number): string {
	if (value === 100) return "100%";
	if (value === 0) return "0%";
	return `${value.toFixed(value < 10 ? 2 : 1)}%`;
}

function addRange(path: string, next: Range): Range[] {
	if (next.end < next.start) return cumulativeRanges.get(path) ?? [];
	const ranges = [...(cumulativeRanges.get(path) ?? []), next].sort((a, b) => a.start - b.start);
	const merged: Range[] = [];

	for (const range of ranges) {
		const previous = merged[merged.length - 1];
		if (!previous || range.start > previous.end + 1) {
			merged.push({ ...range });
		} else {
			previous.end = Math.max(previous.end, range.end);
		}
	}

	cumulativeRanges.set(path, merged);
	return merged;
}

function countRanges(ranges: Range[]): number {
	return ranges.reduce((sum, range) => sum + Math.max(0, range.end - range.start + 1), 0);
}

async function computeCoverage(path: string, cwd: string, offset?: number, limit?: number, details?: ReadToolDetails) {
	const absolutePath = resolve(cwd, path.replace(/^@/, ""));
	const buffer = await readFile(absolutePath);
	const text = buffer.toString("utf8");
	const totalBytes = buffer.byteLength;
	const totalLines = text.length === 0 ? 0 : text.split("\n").length;

	if (totalLines === 0) {
		return {
			path,
			absolutePath,
			totalLines: 0,
			totalBytes,
			requestedStartLine: 0,
			requestedEndLine: 0,
			deliveredStartLine: 0,
			deliveredEndLine: 0,
			deliveredLines: 0,
			deliveredBytes: 0,
			linePercent: 100,
			bytePercent: 100,
			cumulativeLines: 0,
			cumulativeLinePercent: 100,
			truncated: false,
		};
	}

	const requestedStartLine = Math.max(1, Math.floor(offset ?? 1));
	const requestedLineCount = Math.max(0, Math.floor(limit ?? totalLines));
	const requestedEndLine = limit === undefined
		? totalLines
		: Math.min(totalLines, requestedStartLine + requestedLineCount - 1);

	const selectedLines = requestedEndLine >= requestedStartLine ? requestedEndLine - requestedStartLine + 1 : 0;
	const truncation = details?.truncation;
	const deliveredLines = truncation?.truncated ? Math.min(selectedLines, truncation.outputLines) : selectedLines;
	const deliveredBytes = truncation?.truncated ? truncation.outputBytes : Buffer.byteLength(
		text.split("\n").slice(requestedStartLine - 1, requestedEndLine).join("\n"),
		"utf8",
	);
	const deliveredStartLine = deliveredLines > 0 ? requestedStartLine : 0;
	const deliveredEndLine = deliveredLines > 0 ? requestedStartLine + deliveredLines - 1 : 0;

	const ranges = addRange(absolutePath, { start: deliveredStartLine, end: deliveredEndLine });
	const cumulativeLines = Math.min(totalLines, countRanges(ranges));

	return {
		path,
		absolutePath,
		totalLines,
		totalBytes,
		requestedStartLine,
		requestedEndLine,
		deliveredStartLine,
		deliveredEndLine,
		deliveredLines,
		deliveredBytes,
		linePercent: clampPercent((deliveredLines / totalLines) * 100),
		bytePercent: clampPercent(totalBytes === 0 ? 100 : (deliveredBytes / totalBytes) * 100),
		cumulativeLines,
		cumulativeLinePercent: clampPercent((cumulativeLines / totalLines) * 100),
		truncated: Boolean(truncation?.truncated),
	};
}

export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();
	const originalRead = createReadTool(cwd);

	pi.on("agent_start", () => {
		currentTurnReads = [];
	});

	pi.on("message_end", (event) => {
		if (currentTurnReads.length === 0) return;
		if (event.message.role !== "assistant") return;
		if (event.message.stopReason === "toolUse") return;

		const lines = currentTurnReads.map((coverage) => {
			const range = coverage.deliveredLines > 0 ? ` lines ${coverage.deliveredStartLine}-${coverage.deliveredEndLine}` : "";
			return `• ${coverage.path}: ${formatPercent(coverage.linePercent)} (${coverage.deliveredLines}/${coverage.totalLines}${range})`;
		});
		const footer = `\n\n---\n_Read coverage this turn:_\n${lines.join("\n")}`;
		currentTurnReads = [];

		const message = { ...event.message, content: [...event.message.content] };
		for (let i = message.content.length - 1; i >= 0; i--) {
			const part = message.content[i];
			if (part.type === "text") {
				message.content[i] = { ...part, text: `${part.text}${footer}` };
				return { message };
			}
		}

		message.content.push({ type: "text", text: footer.trimStart() });
		return { message };
	});

	pi.registerTool({
		name: "read",
		label: "read",
		description: `${originalRead.description}\n\nThis project-local override annotates every text file read with exact per-call and cumulative line coverage percentages.`,
		parameters: originalRead.parameters,

		async execute(toolCallId, params, signal, onUpdate) {
			const result = await originalRead.execute(toolCallId, params, signal, onUpdate);
			const content = result.content[0];

			// Images and failed reads keep the original behavior/rendering.
			if (content?.type !== "text" || content.text.startsWith("Error reading file:")) {
				return result;
			}

			try {
				const baseDetails = result.details as ReadToolDetails | undefined;
				const readCoverage = await computeCoverage(params.path, cwd, params.offset, params.limit, baseDetails);
				currentTurnReads.push(readCoverage);
				return {
					...result,
					details: {
						...(baseDetails ?? {}),
						readCoverage,
					} satisfies ReadCoverageDetails,
				};
			} catch {
				// If coverage calculation fails, never break the read tool.
				return result;
			}
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("read "));
			text += theme.fg("accent", args.path);
			const parts: string[] = [];
			if (args.offset) parts.push(`offset=${args.offset}`);
			if (args.limit) parts.push(`limit=${args.limit}`);
			if (parts.length > 0) text += theme.fg("dim", ` (${parts.join(", ")})`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			if (isPartial) return new Text(theme.fg("warning", "Reading..."), 0, 0);

			const content = result.content[0];
			if (content?.type === "image") return new Text(theme.fg("success", "Image loaded"), 0, 0);
			if (content?.type !== "text") return new Text(theme.fg("error", "No content"), 0, 0);

			const details = result.details as ReadCoverageDetails | undefined;
			const coverage = details?.readCoverage;
			if (!coverage) {
				return new Text(content.text.split("\n")[0] ?? "Read complete", 0, 0);
			}

			let text = theme.fg("success", `read ${formatPercent(coverage.linePercent)} of file`);
			text += theme.fg(
				"dim",
				` (${coverage.deliveredLines}/${coverage.totalLines} lines, ${formatSize(coverage.deliveredBytes)}/${formatSize(coverage.totalBytes)})`,
			);

			if (coverage.truncated) text += theme.fg("warning", " [truncated]");
			if (coverage.cumulativeLinePercent !== coverage.linePercent) {
				text += theme.fg("muted", ` · cumulative ${formatPercent(coverage.cumulativeLinePercent)}`);
			}

			if (expanded) {
				text += "\n" + theme.fg("dim", `delivered lines ${coverage.deliveredStartLine}-${coverage.deliveredEndLine}`);
				text += "\n" + theme.fg("dim", `requested lines ${coverage.requestedStartLine}-${coverage.requestedEndLine}`);
				text += "\n" + theme.fg("dim", `absolute path: ${coverage.absolutePath}`);
			}

			return new Text(text, 0, 0);
		},
	});

	pi.registerCommand("read-coverage", {
		description: "Show cumulative read coverage tracked by the project-local read coverage extension",
		handler: async (_args, ctx) => {
			const rows = [...cumulativeRanges.entries()].map(([file, ranges]) => `${file}: ${countRanges(ranges)} unique line(s) read`);
			ctx.ui.notify(rows.length > 0 ? rows.join("\n") : "No file reads tracked yet.", "info");
		},
	});
}
