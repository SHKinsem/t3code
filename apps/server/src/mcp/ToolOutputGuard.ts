import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

export const DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES = 24 * 1024;
export const DEFAULT_TOOL_OUTPUT_MAX_INLINE_LINES = 250;
const DEFAULT_HEAD_LINES = 40;
const DEFAULT_TAIL_LINES = 60;
const DEFAULT_MAX_ERROR_LINES = 25;
const MAX_LINE_PREVIEW_CHARS = 400;

const KEY_ERROR_LINE_PATTERN =
  /\b(?:error|err!|fail|failed|failure|exception|traceback|panic|fatal|assertionerror|syntaxerror|typeerror|referenceerror|unhandled|segfault|ts\d{4}|e[a-z]{3,})\b|^\s*(?:✗|×|✖|FAIL\s|ERROR\s|E\s{2,})/i;

export interface ToolOutputSummaryOptions {
  readonly maxInlineBytes?: number | undefined;
  readonly maxInlineLines?: number | undefined;
  readonly headLines?: number | undefined;
  readonly tailLines?: number | undefined;
  readonly maxErrorLines?: number | undefined;
  /** File path where the full output lives (either original file or spill file). */
  readonly filePath?: string | undefined;
  /** Optional hint explaining how to read specific line ranges back on demand. */
  readonly readHint?: string | undefined;
}

export interface SummarizedToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly totalBytes: number;
  readonly errorLinesExtracted: number;
}

function clipLine(line: string): string {
  return line.length <= MAX_LINE_PREVIEW_CHARS
    ? line
    : `${line.slice(0, MAX_LINE_PREVIEW_CHARS - 1)}…`;
}

function fitBudget(
  lines: ReadonlyArray<string>,
  startLineNumber: number,
  budgetBytes: number,
): {
  readonly rendered: string;
  readonly count: number;
} {
  const kept: Array<string> = [];
  let bytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const formatted = `L${startLineNumber + index}: ${clipLine(lines[index]!)}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && bytes + lineBytes > budgetBytes) break;
    kept.push(formatted);
    bytes += lineBytes;
  }
  return { rendered: kept.join("\n"), count: kept.length };
}

function fitTailBudget(
  lines: ReadonlyArray<string>,
  startLineNumber: number,
  budgetBytes: number,
): {
  readonly rendered: string;
  readonly startIndex: number;
} {
  const kept: Array<string> = [];
  let bytes = 0;
  let startIndex = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const formatted = `L${startLineNumber + index}: ${clipLine(lines[index]!)}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && bytes + lineBytes > budgetBytes) break;
    kept.unshift(formatted);
    bytes += lineBytes;
    startIndex = index;
  }
  return { rendered: kept.join("\n"), startIndex };
}

/**
 * Keeps oversized logs, test runs, or large file reads from snowballing repeated prompt prefixes.
 * Returns text unchanged when within inline bounds; otherwise returns numbered head + key errors +
 * tail summary referencing the full file path and line numbers for targeted follow-up reads.
 */
export function summarizeOversizedToolOutput(
  text: string,
  options: ToolOutputSummaryOptions = {},
): SummarizedToolOutput {
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES;
  const maxInlineLines = options.maxInlineLines ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_LINES;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;

  if (totalBytes <= maxInlineBytes && totalLines <= maxInlineLines) {
    return {
      text,
      truncated: false,
      totalLines,
      totalBytes,
      errorLinesExtracted: 0,
    };
  }

  const headTarget = Math.min(options.headLines ?? DEFAULT_HEAD_LINES, totalLines);
  const tailTarget = Math.min(options.tailLines ?? DEFAULT_TAIL_LINES, totalLines);
  const maxErrorLines = options.maxErrorLines ?? DEFAULT_MAX_ERROR_LINES;

  const headBudget = Math.max(1_024, Math.floor(maxInlineBytes * 0.35));
  const tailBudget = Math.max(1_024, Math.floor(maxInlineBytes * 0.4));
  const errorBudget = Math.max(1_024, Math.floor(maxInlineBytes * 0.2));

  const head = fitBudget(lines.slice(0, headTarget), 1, headBudget);
  const headEndExclusive = head.count;
  const tailSliceStart = Math.max(headEndExclusive, totalLines - tailTarget);
  const tail = fitTailBudget(lines.slice(tailSliceStart), tailSliceStart + 1, tailBudget);
  const tailStartIndex = tailSliceStart + tail.startIndex;

  const errorEntries: Array<string> = [];
  const seenErrors = new Set<string>();
  let errorBytes = 0;
  for (let index = headEndExclusive; index < tailStartIndex; index += 1) {
    if (errorEntries.length >= maxErrorLines) break;
    const raw = lines[index]!;
    if (!KEY_ERROR_LINE_PATTERN.test(raw)) continue;
    const normalized = raw.trim().replace(/\s+/g, " ");
    if (normalized.length === 0 || seenErrors.has(normalized)) continue;
    seenErrors.add(normalized);
    const formatted = `L${index + 1}: ${clipLine(raw)}`;
    const nextBytes = Buffer.byteLength(formatted, "utf8") + (errorEntries.length > 0 ? 1 : 0);
    if (errorEntries.length > 0 && errorBytes + nextBytes > errorBudget) break;
    errorEntries.push(formatted);
    errorBytes += nextBytes;
  }

  const omittedMiddleCount = Math.max(0, tailStartIndex - headEndExclusive);
  const sections: Array<string> = [
    `[Output truncated to protect context budget: ${totalLines} lines, ${totalBytes} bytes${
      options.filePath === undefined ? "" : `, full output at ${options.filePath}`
    }]`,
  ];

  if (head.count > 0) {
    sections.push(`--- Head (L1-L${head.count}) ---\n${head.rendered}`);
  }
  if (errorEntries.length > 0) {
    sections.push(
      `--- Key errors/failures in omitted lines (L${headEndExclusive + 1}-L${tailStartIndex}) ---\n${errorEntries.join("\n")}`,
    );
  } else if (omittedMiddleCount > 0) {
    sections.push(
      `--- Omitted ${omittedMiddleCount} middle lines (L${headEndExclusive + 1}-L${tailStartIndex}) ---`,
    );
  }
  if (tailStartIndex < totalLines && tail.rendered.length > 0) {
    sections.push(`--- Tail (L${tailStartIndex + 1}-L${totalLines}) ---\n${tail.rendered}`);
  }
  if (options.readHint !== undefined) {
    sections.push(options.readHint);
  } else if (options.filePath !== undefined) {
    sections.push(
      `Read specific line ranges from ${options.filePath} on demand instead of loading the entire output.`,
    );
  }

  return {
    text: sections.join("\n\n"),
    truncated: true,
    totalLines,
    totalBytes,
    errorLinesExtracted: errorEntries.length,
  };
}

/** Formats a bounded explicit line slice when a caller requested a huge range in one shot. */
export function boundExplicitLineSlice(input: {
  readonly lines: ReadonlyArray<string>;
  readonly startLine: number;
  readonly totalFileLines: number;
  readonly filePath: string;
  readonly maxBytes: number;
}): { readonly content: string; readonly truncated: boolean } {
  const joined = input.lines.join("\n");
  if (Buffer.byteLength(joined, "utf8") <= input.maxBytes) {
    return { content: joined, truncated: false };
  }
  const kept: Array<string> = [];
  let bytes = 0;
  for (let index = 0; index < input.lines.length; index += 1) {
    const line = input.lines[index]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && bytes + lineBytes > input.maxBytes - 256) break;
    kept.push(line);
    bytes += lineBytes;
  }
  const nextLine = input.startLine + kept.length;
  const notice = `\n\n[Read slice truncated at ${kept.length} lines (${bytes} bytes) of ${input.totalFileLines} total lines in ${input.filePath}. Continue with line=${nextLine} and a smaller limit.]`;
  return { content: `${kept.join("\n")}${notice}`, truncated: true };
}

export const spillOversizedTextOutput = Effect.fn("ToolOutputGuard.spillOversizedTextOutput")(
  function* (input: {
    readonly text: string;
    readonly spillDir: string;
    readonly prefix?: string | undefined;
    readonly maxInlineBytes?: number | undefined;
    readonly maxInlineLines?: number | undefined;
  }): Effect.fn.Return<
    SummarizedToolOutput & { readonly spillPath?: string },
    never,
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  > {
    const maxInlineBytes = input.maxInlineBytes ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES;
    const maxInlineLines = input.maxInlineLines ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_LINES;
    const totalBytes = Buffer.byteLength(input.text, "utf8");
    const lineCount = input.text.split(/\r?\n/).length;
    if (totalBytes <= maxInlineBytes && lineCount <= maxInlineLines) {
      return {
        text: input.text,
        truncated: false,
        totalLines: lineCount,
        totalBytes,
        errorLinesExtracted: 0,
      };
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const id = yield* random.uuidV4();
    const safePrefix = (input.prefix ?? "tool-output").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    const spillPath = path.join(input.spillDir, `${safePrefix}-${id}.log`);

    const written = yield* fs.makeDirectory(input.spillDir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(spillPath, input.text)),
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );

    const summary = summarizeOversizedToolOutput(input.text, {
      maxInlineBytes,
      maxInlineLines,
      ...(written ? { filePath: spillPath } : {}),
    });
    return written ? { ...summary, spillPath } : summary;
  },
);
