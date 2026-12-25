import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  boundExplicitLineSlice,
  parseReadContinuationPath,
  summarizeOversizedToolOutput,
} from "../../mcp/ToolOutputGuard.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const UNBOUNDED_READ_MAX_BYTES = 32 * 1024;
const UNBOUNDED_READ_MAX_LINES = 400;
const EXPLICIT_READ_MAX_BYTES = 128 * 1024;

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly requestPath: string;
  }) {
    const { path } = input;
    const outside = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.requestPath}' is outside the session workspace.`,
    );
    let resolved: string;
    if (path.isAbsolute(input.requestPath)) {
      resolved = path.resolve(input.requestPath);
    } else if (input.cwd !== null && input.cwd !== undefined) {
      resolved = path.resolve(input.cwd, input.requestPath);
    } else {
      return yield* outside;
    }
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* input.fileSystem.realPath(candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* input.fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => input.fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outside;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    const roots = yield* Effect.forEach(input.allowedRoots, (root) =>
      input.fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root)),
    );
    if (!roots.some((root) => isInsideRoot(path, root, real))) {
      return yield* outside;
    }
    return real;
  },
);

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    let byteOffset = 0;
    let filePath: string;
    let info: FileSystem.File.Info;
    const literalTarget = yield* resolveClientFilePath({
      ...input,
      requestPath: input.request.path,
    }).pipe(
      Effect.flatMap((resolvedPath) =>
        input.fileSystem
          .stat(resolvedPath)
          .pipe(Effect.map((stat) => ({ filePath: resolvedPath, info: stat }))),
      ),
      Effect.option,
    );
    if (Option.isSome(literalTarget)) {
      filePath = literalTarget.value.filePath;
      info = literalTarget.value.info;
    } else {
      const continuation = parseReadContinuationPath(input.request.path);
      if (continuation !== null) {
        filePath = yield* resolveClientFilePath({
          ...input,
          requestPath: continuation.filePath,
        });
        info = yield* input.fileSystem
          .stat(filePath)
          .pipe(
            Effect.mapError(() =>
              EffectAcpErrors.AcpRequestError.resourceNotFound(
                `File '${continuation.filePath}' not found.`,
              ),
            ),
          );
        byteOffset = continuation.byteOffset;
      } else {
        filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
        info = yield* input.fileSystem
          .stat(filePath)
          .pipe(
            Effect.mapError(() =>
              EffectAcpErrors.AcpRequestError.resourceNotFound(
                `File '${input.request.path}' not found.`,
              ),
            ),
          );
      }
    }
    if (info.type !== "File" || Number(info.size) > CLIENT_FILE_MAX_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = yield* input.fileSystem
      .readFile(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.request.path}'.`),
        ),
      );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (line === undefined && limit === undefined && byteOffset === 0) {
      const bounded = summarizeOversizedToolOutput(text, {
        maxInlineBytes: UNBOUNDED_READ_MAX_BYTES,
        maxInlineLines: UNBOUNDED_READ_MAX_LINES,
        filePath: filePath,
        readHint: `Pass line (1-indexed) and limit to read specific slices of ${filePath} instead of loading the entire file.`,
      });
      return { content: bounded.text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    const slice = lines.slice(start, end);
    const bounded = boundExplicitLineSlice({
      lines: slice,
      startLine: start + 1,
      totalFileLines: lines.length,
      filePath,
      maxBytes: EXPLICIT_READ_MAX_BYTES,
      byteOffset,
    });
    return { content: bounded.content };
  },
);
