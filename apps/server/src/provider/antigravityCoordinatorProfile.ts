import {
  ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME,
  buildAntigravityCoordinatorHooksJson,
  renderAntigravityCoordinatorHookScript,
} from "@t3tools/provider-core/server/coordinatorReadOnly";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { nodeRuntimeUnavailableMessage, resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import {
  prepareAntigravityProfile,
  type AntigravityAuthConfig,
  type AntigravityProfile,
} from "./antigravityAuthSupport.ts";

export const ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR = "coordinator-readonly";
export const ANTIGRAVITY_COORDINATOR_HOOK_FILENAME = "coordinator-readonly-hook.cjs";

const ANTIGRAVITY_OAUTH_TOKEN_FILES = [
  "antigravity-oauth-token",
  "antigravity-oauth-token-unified",
  "acp_token.json",
] as const;

const ANTIGRAVITY_OAUTH_MARKER_FILES = ["antigravity-oauth-token-unified-session"] as const;

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeJsonUnknownEffect = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodePrettyJsonUnknownEffect = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown, { space: 2 }),
);

function coordinatorProfileError(detail: string, cause?: unknown): AcpErrors.AcpTransportError {
  return new AcpErrors.AcpTransportError({ detail, cause });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTrimmedString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractOAuthRefreshToken(contents: string): string | undefined {
  const root = asRecord(Option.getOrUndefined(decodeJsonUnknown(contents)));
  if (root === undefined) return undefined;
  return (
    readTrimmedString(asRecord(root.token), "refresh_token") ??
    readTrimmedString(root, "refresh_token")
  );
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function resolveAntigravityCoordinatorProfileDirectory(
  profileDirectory: string,
  path: Pick<Path.Path, "join">,
): string {
  return path.join(profileDirectory, ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR);
}

/**
 * Formats the hooks.json command with explicit `ELECTRON_RUN_AS_NODE=1` injection so packaged
 * Electron runtimes execute as Node even when `agy` does not forward parent env vars.
 * On Windows, leading `set` also avoids `cmd /c` stripping an opening quote around paths with spaces.
 */
export function formatAntigravityCoordinatorHookCommand(input: {
  readonly nodeExecutable: string;
  readonly scriptPath: string;
  readonly platform: NodeJS.Platform;
}): string {
  if (input.platform === "win32") {
    const node = input.nodeExecutable.replaceAll("/", "\\");
    const script = input.scriptPath.replaceAll("/", "\\");
    return `set "ELECTRON_RUN_AS_NODE=1" && "${node}" "${script}"`;
  }
  return `ELECTRON_RUN_AS_NODE=1 ${quotePosixShellArg(input.nodeExecutable)} ${quotePosixShellArg(input.scriptPath)}`;
}

type ManagedEntry =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Symlink"; readonly target: string }
  | { readonly _tag: "Directory" }
  | { readonly _tag: "File" }
  | { readonly _tag: "Other"; readonly fileType: FileSystem.File.Type };

function isNotSymlinkReadLinkError(error: PlatformError.PlatformError): boolean {
  if (error.reason._tag === "BadArgument") return true;
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

function canonicalPathKey(
  filePath: string,
  path: Pick<Path.Path, "resolve">,
  platform: NodeJS.Platform,
): string {
  const resolved = path.resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

const inspectManagedEntry = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  targetPath: string,
): Effect.fn.Return<ManagedEntry, AcpErrors.AcpTransportError> {
  const info = yield* fs.lstat(targetPath).pipe(
    Effect.map((stat): FileSystem.File.Info | undefined => stat),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.mapError((cause) =>
      coordinatorProfileError(
        `Could not inspect Antigravity Coordinator path '${targetPath}'.`,
        cause,
      ),
    ),
  );
  if (info === undefined) return { _tag: "Missing" } as const;

  const linkTarget = yield* fs.readLink(targetPath).pipe(
    Effect.map((target): string | undefined => target),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound" || isNotSymlinkReadLinkError(cause)) {
          return Effect.undefined;
        }
        return Effect.fail(
          coordinatorProfileError(
            `Could not inspect link state for Antigravity Coordinator path '${targetPath}'.`,
            cause,
          ),
        );
      },
    }),
  );
  if (linkTarget !== undefined || info.type === "SymbolicLink") {
    return { _tag: "Symlink", target: linkTarget ?? "" } as const;
  }
  if (info.type === "Directory") return { _tag: "Directory" } as const;
  if (info.type === "File") return { _tag: "File" } as const;
  return { _tag: "Other", fileType: info.type } as const;
});

/**
 * Verifies every directory from the managed Coordinator root down to `segments` is a real
 * directory resolving strictly beneath the managed root, rejecting symlinks, junctions,
 * non-directories, and realPath escapes before any read or write touches children.
 */
const verifyManagedDirectoryPath = Effect.fn("verifyManagedDirectoryPath")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly mainProfileDirectory?: string;
  readonly coordinatorProfileDirectory: string;
  readonly segments: ReadonlyArray<string>;
  readonly createMissing: boolean;
  readonly mode?: number;
}): Effect.fn.Return<
  { readonly path: string; readonly realPath: string } | undefined,
  AcpErrors.AcpTransportError
> {
  const { fs, path, platform } = input;
  const resolvedCoord = path.resolve(input.coordinatorProfileDirectory);
  const resolvedParent =
    input.mainProfileDirectory !== undefined
      ? path.resolve(input.mainProfileDirectory)
      : path.dirname(resolvedCoord);

  if (
    canonicalPathKey(path.dirname(resolvedCoord), path, platform) !==
    canonicalPathKey(resolvedParent, path, platform)
  ) {
    return yield* coordinatorProfileError(
      "Antigravity Coordinator profile directory must live directly under its managed parent profile.",
    );
  }
  if (
    input.mainProfileDirectory !== undefined &&
    path.basename(resolvedCoord) !== ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR
  ) {
    return yield* coordinatorProfileError(
      `Antigravity Coordinator profile directory must be named '${ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR}'.`,
    );
  }

  let parentEntry = yield* inspectManagedEntry(fs, resolvedParent);
  if (parentEntry._tag === "Symlink") {
    return yield* coordinatorProfileError(
      "Antigravity profile parent directory must not be a symlink or junction.",
    );
  }
  if (parentEntry._tag === "File" || parentEntry._tag === "Other") {
    return yield* coordinatorProfileError("Antigravity profile parent path is not a directory.");
  }
  if (parentEntry._tag === "Missing") {
    if (!input.createMissing) return undefined;
    yield* fs
      .makeDirectory(resolvedParent, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError((cause) =>
          coordinatorProfileError(
            "Could not create the Antigravity parent profile directory.",
            cause,
          ),
        ),
      );
    parentEntry = yield* inspectManagedEntry(fs, resolvedParent);
    if (parentEntry._tag !== "Directory") {
      return yield* coordinatorProfileError(
        "Antigravity profile parent path is not a managed directory.",
      );
    }
  }
  const realParent = yield* fs
    .realPath(resolvedParent)
    .pipe(
      Effect.mapError((cause) =>
        coordinatorProfileError(
          "Could not resolve real path for Antigravity parent profile directory.",
          cause,
        ),
      ),
    );

  let coordEntry = yield* inspectManagedEntry(fs, resolvedCoord);
  if (coordEntry._tag === "Symlink") {
    return yield* coordinatorProfileError(
      "Antigravity Coordinator profile directory must not be a symlink or junction.",
    );
  }
  if (coordEntry._tag === "File" || coordEntry._tag === "Other") {
    return yield* coordinatorProfileError(
      "Antigravity Coordinator profile path is not a directory.",
    );
  }
  if (coordEntry._tag === "Missing") {
    if (!input.createMissing) return undefined;
    yield* fs
      .makeDirectory(resolvedCoord, { recursive: false, mode: 0o700 })
      .pipe(
        Effect.mapError((cause) =>
          coordinatorProfileError(
            "Could not create the Antigravity Coordinator profile directory.",
            cause,
          ),
        ),
      );
    coordEntry = yield* inspectManagedEntry(fs, resolvedCoord);
    if (coordEntry._tag !== "Directory") {
      return yield* coordinatorProfileError(
        "Antigravity Coordinator profile path is not a managed directory.",
      );
    }
  }
  const realCoord = yield* fs
    .realPath(resolvedCoord)
    .pipe(
      Effect.mapError((cause) =>
        coordinatorProfileError(
          "Could not resolve real path for Antigravity Coordinator profile directory.",
          cause,
        ),
      ),
    );
  const expectedRealCoord = path.join(realParent, path.basename(resolvedCoord));
  if (
    canonicalPathKey(realCoord, path, platform) !==
    canonicalPathKey(expectedRealCoord, path, platform)
  ) {
    return yield* coordinatorProfileError(
      "Antigravity Coordinator profile directory resolves outside its managed parent directory.",
    );
  }

  let current = resolvedCoord;
  let currentReal = realCoord;
  for (const segment of input.segments) {
    const next = path.join(current, segment);
    const expectedNextReal = path.join(currentReal, segment);
    let entry = yield* inspectManagedEntry(fs, next);
    if (entry._tag === "Symlink") {
      return yield* coordinatorProfileError(
        `Antigravity Coordinator directory '${segment}' must not be a symlink or junction.`,
      );
    }
    if (entry._tag === "File" || entry._tag === "Other") {
      return yield* coordinatorProfileError(
        `Antigravity Coordinator path '${segment}' is not a directory.`,
      );
    }
    if (entry._tag === "Missing") {
      if (!input.createMissing) return undefined;
      yield* fs
        .makeDirectory(next, {
          recursive: false,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
        })
        .pipe(
          Effect.mapError((cause) =>
            coordinatorProfileError(
              `Could not create Antigravity Coordinator directory '${segment}'.`,
              cause,
            ),
          ),
        );
      entry = yield* inspectManagedEntry(fs, next);
      if (entry._tag !== "Directory") {
        return yield* coordinatorProfileError(
          `Antigravity Coordinator path '${segment}' is not a managed directory.`,
        );
      }
    }
    const realNext = yield* fs
      .realPath(next)
      .pipe(
        Effect.mapError((cause) =>
          coordinatorProfileError(
            `Could not resolve real path for Antigravity Coordinator directory '${segment}'.`,
            cause,
          ),
        ),
      );
    if (
      canonicalPathKey(realNext, path, platform) !==
      canonicalPathKey(expectedNextReal, path, platform)
    ) {
      return yield* coordinatorProfileError(
        `Antigravity Coordinator directory '${segment}' resolves outside the managed profile root.`,
      );
    }
    current = next;
    currentReal = realNext;
  }

  return { path: current, realPath: currentReal };
});

/**
 * Validates a leaf file inside an already-verified managed directory. Only unlinks a confirmed
 * leaf file symlink (never a directory link/junction), and rejects directories or escaping files.
 */
const prepareManagedLeafFile = Effect.fnUntraced(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly filePath: string;
  readonly parentRealPath: string;
  readonly unlinkConfirmedFileSymlink: boolean;
}): Effect.fn.Return<"missing" | "file" | "unlinked-symlink", AcpErrors.AcpTransportError> {
  const { fs, path, platform, filePath, parentRealPath } = input;
  const entry = yield* inspectManagedEntry(fs, filePath);
  if (entry._tag === "Missing") return "missing" as const;
  if (entry._tag === "Directory" || entry._tag === "Other") {
    return yield* coordinatorProfileError(
      `Antigravity Coordinator managed file '${path.basename(filePath)}' is not a regular file.`,
    );
  }
  if (entry._tag === "File") {
    const realFile = yield* fs
      .realPath(filePath)
      .pipe(
        Effect.mapError((cause) =>
          coordinatorProfileError(
            `Could not resolve real path for Antigravity Coordinator file '${path.basename(filePath)}'.`,
            cause,
          ),
        ),
      );
    const expectedRealFile = path.join(parentRealPath, path.basename(filePath));
    if (
      canonicalPathKey(realFile, path, platform) !==
      canonicalPathKey(expectedRealFile, path, platform)
    ) {
      return yield* coordinatorProfileError(
        `Antigravity Coordinator file '${path.basename(filePath)}' resolves outside the managed profile.`,
      );
    }
    return "file" as const;
  }

  if (!input.unlinkConfirmedFileSymlink) {
    return yield* coordinatorProfileError(
      `Antigravity Coordinator managed file '${path.basename(filePath)}' must not be a symlink.`,
    );
  }
  // Confirm the link does not target a directory/junction before unlinking.
  const targetStat = yield* fs.stat(filePath).pipe(
    Effect.map((info): FileSystem.File.Info | undefined => info),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.mapError((cause) =>
      coordinatorProfileError(
        `Could not inspect symlink target for Antigravity Coordinator file '${path.basename(filePath)}'.`,
        cause,
      ),
    ),
  );
  if (targetStat !== undefined && targetStat.type !== "File") {
    return yield* coordinatorProfileError(
      `Antigravity Coordinator managed file '${path.basename(filePath)}' must not link to a non-file target.`,
    );
  }
  const currentParentReal = yield* fs
    .realPath(path.dirname(filePath))
    .pipe(
      Effect.mapError((cause) =>
        coordinatorProfileError(
          `Could not re-verify parent directory for '${path.basename(filePath)}'.`,
          cause,
        ),
      ),
    );
  if (
    canonicalPathKey(currentParentReal, path, platform) !==
    canonicalPathKey(parentRealPath, path, platform)
  ) {
    return yield* coordinatorProfileError(
      `Parent directory for '${path.basename(filePath)}' changed outside the managed profile.`,
    );
  }
  yield* fs
    .remove(filePath)
    .pipe(
      Effect.mapError((cause) =>
        coordinatorProfileError(
          `Could not unlink symlink for Antigravity Coordinator file '${path.basename(filePath)}'.`,
          cause,
        ),
      ),
    );
  const after = yield* inspectManagedEntry(fs, filePath);
  if (after._tag !== "Missing") {
    return yield* coordinatorProfileError(
      `Antigravity Coordinator file '${path.basename(filePath)}' could not be unlinked cleanly.`,
    );
  }
  return "unlinked-symlink" as const;
});

const readOptionalString = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readFileString(filePath).pipe(
    Effect.map((text): string | undefined => text),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );

const statOptionalMtimeMs = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.stat(filePath).pipe(
    Effect.map((info) => info.mtime.valueOrUndefined?.getTime()),
    Effect.orElseSucceed(() => undefined),
  );

const writeSecretFileAtomically = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  contents: string,
  platform: NodeJS.Platform,
) {
  yield* writeFileStringAtomically({ filePath, contents });
  if (platform !== "win32") {
    yield* fs.chmod(filePath, 0o600).pipe(Effect.ignore);
  }
});

/**
 * Mirrors OAuth credential files from the main Antigravity instance profile into the isolated
 * Coordinator sub-profile without modifying the main profile or creating shared file locks.
 */
export const syncAntigravityCoordinatorCredentials = Effect.fn(
  "syncAntigravityCoordinatorCredentials",
)(function* (input: {
  readonly mainProfileDirectory: string;
  readonly coordinatorProfileDirectory: string;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, AcpErrors.AcpTransportError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const mainAcpDir = path.join(input.mainProfileDirectory, "antigravity-acp");

  const verifiedAcpDir = yield* verifyManagedDirectoryPath({
    fs,
    path,
    platform,
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory: input.coordinatorProfileDirectory,
    segments: ["antigravity-acp"],
    createMissing: true,
    mode: 0o700,
  });
  if (verifiedAcpDir === undefined) {
    return yield* coordinatorProfileError(
      "Could not verify Antigravity Coordinator credential directory.",
    );
  }
  const coordAcpDir = verifiedAcpDir.path;

  for (const fileName of ANTIGRAVITY_OAUTH_TOKEN_FILES) {
    const sourcePath = path.join(mainAcpDir, fileName);
    const targetPath = path.join(coordAcpDir, fileName);
    const targetKind = yield* prepareManagedLeafFile({
      fs,
      path,
      platform,
      filePath: targetPath,
      parentRealPath: verifiedAcpDir.realPath,
      unlinkConfirmedFileSymlink: true,
    });
    yield* Effect.gen(function* () {
      const sourceText = yield* readOptionalString(fs, sourcePath);
      if (sourceText === undefined) {
        if (targetKind === "file") {
          yield* fs.remove(targetPath, { force: true }).pipe(Effect.ignore);
        }
        return;
      }
      const targetText =
        targetKind === "file" ? yield* readOptionalString(fs, targetPath) : undefined;
      if (targetText === sourceText) return;
      if (targetText !== undefined) {
        const sourceRefresh = extractOAuthRefreshToken(sourceText);
        const targetRefresh = extractOAuthRefreshToken(targetText);
        if (sourceRefresh !== undefined && sourceRefresh === targetRefresh) {
          const [sourceMtime, targetMtime] = yield* Effect.all([
            statOptionalMtimeMs(fs, sourcePath),
            statOptionalMtimeMs(fs, targetPath),
          ]);
          // Keep a fresher access-token rotation from the Coordinator for the same account.
          if (sourceMtime !== undefined && targetMtime !== undefined && targetMtime > sourceMtime) {
            return;
          }
        }
      }
      yield* writeSecretFileAtomically(fs, targetPath, sourceText, platform);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not sync Antigravity Coordinator credential file.", {
          fileName,
          error,
        }),
      ),
    );
  }

  for (const fileName of ANTIGRAVITY_OAUTH_MARKER_FILES) {
    const sourcePath = path.join(mainAcpDir, fileName);
    const targetPath = path.join(coordAcpDir, fileName);
    const targetKind = yield* prepareManagedLeafFile({
      fs,
      path,
      platform,
      filePath: targetPath,
      parentRealPath: verifiedAcpDir.realPath,
      unlinkConfirmedFileSymlink: true,
    });
    yield* Effect.gen(function* () {
      const sourceText = yield* readOptionalString(fs, sourcePath);
      if (sourceText === undefined) {
        if (targetKind === "file") {
          yield* fs.remove(targetPath, { force: true }).pipe(Effect.ignore);
        }
        return;
      }
      const targetText =
        targetKind === "file" ? yield* readOptionalString(fs, targetPath) : undefined;
      if (targetText === sourceText) return;
      yield* writeSecretFileAtomically(fs, targetPath, sourceText, platform);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not sync Antigravity Coordinator credential marker.", {
          fileName,
          error,
        }),
      ),
    );
  }
});

/** Removes synced OAuth token copies from the Coordinator sub-profile on instance sign-out. */
export const clearAntigravityCoordinatorCredentials = Effect.fn(
  "clearAntigravityCoordinatorCredentials",
)(function* (
  coordinatorProfileDirectory: string,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const verifiedAcpDir = yield* verifyManagedDirectoryPath({
    fs,
    path,
    platform,
    coordinatorProfileDirectory,
    segments: ["antigravity-acp"],
    createMissing: false,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (verifiedAcpDir === undefined) return;
  for (const fileName of [...ANTIGRAVITY_OAUTH_TOKEN_FILES, ...ANTIGRAVITY_OAUTH_MARKER_FILES]) {
    yield* fs.remove(path.join(verifiedAcpDir.path, fileName), { force: true }).pipe(Effect.ignore);
  }
});

const EMPTY_COORDINATOR_MCP_CONFIG = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;

/**
 * Keeps Coordinator sub-profiles free of external MCP servers (both `config/mcp_config.json` and
 * any profile plugins under `config/plugins/`) without ever traversing a directory symlink or
 * junction. Fails closed if isolation cannot be completed and verified.
 */
const isolateAntigravityCoordinatorMcpConfig = Effect.fn("isolateAntigravityCoordinatorMcpConfig")(
  function* (input: {
    readonly mainProfileDirectory: string;
    readonly coordinatorProfileDirectory: string;
    readonly platform: NodeJS.Platform;
  }): Effect.fn.Return<void, AcpErrors.AcpTransportError, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const verifiedConfigDir = yield* verifyManagedDirectoryPath({
      fs,
      path,
      platform: input.platform,
      mainProfileDirectory: input.mainProfileDirectory,
      coordinatorProfileDirectory: input.coordinatorProfileDirectory,
      segments: ["config"],
      createMissing: true,
    });
    if (verifiedConfigDir === undefined) {
      return yield* coordinatorProfileError(
        "Could not verify Antigravity Coordinator config directory.",
      );
    }

    const coordMcpPath = path.join(verifiedConfigDir.path, "mcp_config.json");
    const mcpKind = yield* prepareManagedLeafFile({
      fs,
      path,
      platform: input.platform,
      filePath: coordMcpPath,
      parentRealPath: verifiedConfigDir.realPath,
      unlinkConfirmedFileSymlink: true,
    });
    const currentMcp =
      mcpKind === "file"
        ? yield* readOptionalString(fs, coordMcpPath).pipe(
            Effect.mapError((cause) =>
              coordinatorProfileError(
                "Could not read Antigravity Coordinator MCP configuration.",
                cause,
              ),
            ),
          )
        : undefined;
    if (currentMcp !== EMPTY_COORDINATOR_MCP_CONFIG) {
      yield* writeFileStringAtomically({
        filePath: coordMcpPath,
        contents: EMPTY_COORDINATOR_MCP_CONFIG,
      }).pipe(
        Effect.mapError((cause) =>
          coordinatorProfileError(
            "Could not write isolated Antigravity Coordinator MCP configuration.",
            cause,
          ),
        ),
      );
    }
    const verifiedMcpKind = yield* prepareManagedLeafFile({
      fs,
      path,
      platform: input.platform,
      filePath: coordMcpPath,
      parentRealPath: verifiedConfigDir.realPath,
      unlinkConfirmedFileSymlink: false,
    });
    if (verifiedMcpKind !== "file") {
      return yield* coordinatorProfileError(
        "Antigravity Coordinator MCP configuration could not be verified after isolation.",
      );
    }
    const persistedMcp = yield* fs
      .readFileString(coordMcpPath)
      .pipe(
        Effect.mapError((cause) =>
          coordinatorProfileError(
            "Could not verify Antigravity Coordinator MCP configuration.",
            cause,
          ),
        ),
      );
    if (persistedMcp !== EMPTY_COORDINATOR_MCP_CONFIG) {
      return yield* coordinatorProfileError(
        "Antigravity Coordinator MCP configuration did not match the isolated empty config.",
      );
    }

    // Profile plugins under config/plugins can independently mount external MCP servers.
    const verifiedPluginsDir = yield* verifyManagedDirectoryPath({
      fs,
      path,
      platform: input.platform,
      mainProfileDirectory: input.mainProfileDirectory,
      coordinatorProfileDirectory: input.coordinatorProfileDirectory,
      segments: ["config", "plugins"],
      createMissing: false,
    });
    const pluginNames =
      verifiedPluginsDir === undefined
        ? []
        : yield* fs.readDirectoryEntries(verifiedPluginsDir.path).pipe(
            Effect.map((entries) => {
              const names = new Set(directoryCandidateNames(entries));
              for (const entry of entries) {
                if (entry.type === "Unknown") names.add(entry.name);
              }
              return [...names].toSorted();
            }),
            Effect.mapError((cause) =>
              coordinatorProfileError(
                "Could not inspect Antigravity Coordinator plugins directory to isolate plugin MCP servers.",
                cause,
              ),
            ),
          );

    const configJsonPath = path.join(verifiedConfigDir.path, "config.json");
    const configJsonKind = yield* prepareManagedLeafFile({
      fs,
      path,
      platform: input.platform,
      filePath: configJsonPath,
      parentRealPath: verifiedConfigDir.realPath,
      unlinkConfirmedFileSymlink: true,
    });

    let configObject: Record<string, unknown> = {};
    let existingPlugins: Record<string, unknown> = {};
    if (configJsonKind === "file") {
      const rawConfig = yield* fs
        .readFileString(configJsonPath)
        .pipe(
          Effect.mapError((cause) =>
            coordinatorProfileError(
              "Could not read Antigravity Coordinator config.json to isolate plugins.",
              cause,
            ),
          ),
        );
      if (rawConfig.trim().length > 0) {
        const parsed = yield* decodeJsonUnknownEffect(rawConfig.replace(/^\uFEFF/, "")).pipe(
          Effect.mapError((cause) =>
            coordinatorProfileError(
              "Antigravity Coordinator config.json is invalid JSON; refusing to start without confirming plugin MCP isolation.",
              cause,
            ),
          ),
        );
        const record = asRecord(parsed);
        if (record === undefined) {
          return yield* coordinatorProfileError(
            "Antigravity Coordinator config.json must be a JSON object.",
          );
        }
        configObject = { ...record };
        if (record.plugins !== undefined) {
          const pluginsRecord = asRecord(record.plugins);
          if (pluginsRecord === undefined) {
            return yield* coordinatorProfileError(
              "Antigravity Coordinator config.json has an invalid plugins section.",
            );
          }
          existingPlugins = pluginsRecord;
        }
      }
    }

    const allPluginNames = [
      ...new Set([...Object.keys(existingPlugins), ...pluginNames]),
    ].toSorted();
    if (allPluginNames.length === 0) return;

    const disabledPlugins: Record<string, Record<string, unknown>> = {};
    let needsUpdate = configJsonKind !== "file";
    for (const pluginName of allPluginNames) {
      const rawPreference = existingPlugins[pluginName];
      const preferenceRecord = asRecord(rawPreference);
      if (rawPreference !== undefined && preferenceRecord === undefined) {
        return yield* coordinatorProfileError(
          `Antigravity Coordinator config.json has an invalid plugin entry for '${pluginName}'.`,
        );
      }
      if (preferenceRecord?.enabled !== false) {
        needsUpdate = true;
      }
      disabledPlugins[pluginName] = { ...preferenceRecord, enabled: false };
    }
    if (!needsUpdate) return;

    const encodedConfigJson = yield* encodePrettyJsonUnknownEffect({
      ...configObject,
      plugins: disabledPlugins,
    }).pipe(
      Effect.mapError((cause) =>
        coordinatorProfileError(
          "Could not serialize Antigravity Coordinator config.json to disable profile plugins.",
          cause,
        ),
      ),
    );
    const nextConfigJson = `${encodedConfigJson}\n`;
    yield* writeFileStringAtomically({
      filePath: configJsonPath,
      contents: nextConfigJson,
    }).pipe(
      Effect.mapError((cause) =>
        coordinatorProfileError(
          "Could not write Antigravity Coordinator config.json to disable profile plugins.",
          cause,
        ),
      ),
    );
    const verifiedConfigKind = yield* prepareManagedLeafFile({
      fs,
      path,
      platform: input.platform,
      filePath: configJsonPath,
      parentRealPath: verifiedConfigDir.realPath,
      unlinkConfirmedFileSymlink: false,
    });
    if (verifiedConfigKind !== "file") {
      return yield* coordinatorProfileError(
        "Antigravity Coordinator config.json could not be verified after plugin isolation.",
      );
    }
  },
);

export const prepareAntigravityCoordinatorProfile = Effect.fn(
  "prepareAntigravityCoordinatorProfile",
)(function* (input: {
  readonly mainProfileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
}): Effect.fn.Return<
  AntigravityProfile,
  AcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const coordinatorProfileDirectory = resolveAntigravityCoordinatorProfileDirectory(
    input.mainProfileDirectory,
    path,
  );

  // Fail closed before preparing the profile if any managed directory is a symlink, junction,
  // redirected mount, or non-directory so host files under ~/.gemini are never modified.
  for (const segments of [[], ["antigravity-acp"], ["config"], ["config", "plugins"]] as const) {
    yield* verifyManagedDirectoryPath({
      fs,
      path,
      platform,
      mainProfileDirectory: input.mainProfileDirectory,
      coordinatorProfileDirectory,
      segments,
      createMissing: false,
    });
  }
  const existingAcpDir = yield* verifyManagedDirectoryPath({
    fs,
    path,
    platform,
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory,
    segments: ["antigravity-acp"],
    createMissing: false,
  });
  if (existingAcpDir !== undefined) {
    yield* prepareManagedLeafFile({
      fs,
      path,
      platform,
      filePath: path.join(existingAcpDir.path, "settings.json"),
      parentRealPath: existingAcpDir.realPath,
      unlinkConfirmedFileSymlink: true,
    });
    yield* prepareManagedLeafFile({
      fs,
      path,
      platform,
      filePath: path.join(existingAcpDir.path, ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME),
      parentRealPath: existingAcpDir.realPath,
      unlinkConfirmedFileSymlink: true,
    });
  }

  const nodeExecutable =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));

  const profile = yield* prepareAntigravityProfile({
    profileDirectory: coordinatorProfileDirectory,
    ...(input.baseEnv === undefined ? {} : { baseEnv: input.baseEnv }),
    runtimeExecutablePath: nodeExecutable,
    platform,
    ...(input.auth === undefined ? {} : { auth: input.auth }),
    ...(input.userHome === undefined ? {} : { userHome: input.userHome }),
    excludeUserMcpConfig: true,
  });

  yield* syncAntigravityCoordinatorCredentials({
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory: profile.geminiHome,
    platform,
  });

  yield* isolateAntigravityCoordinatorMcpConfig({
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory: profile.geminiHome,
    platform,
  });

  const verifiedConfigDir = yield* verifyManagedDirectoryPath({
    fs,
    path,
    platform,
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory: profile.geminiHome,
    segments: ["config"],
    createMissing: true,
  });
  if (verifiedConfigDir === undefined) {
    return yield* coordinatorProfileError(
      "Could not verify Antigravity Coordinator config directory before installing hooks.",
    );
  }
  const configDirectory = verifiedConfigDir.path;
  const scriptPath = path.join(configDirectory, ANTIGRAVITY_COORDINATOR_HOOK_FILENAME);
  const hooksPath = path.join(configDirectory, "hooks.json");
  const scriptContents = renderAntigravityCoordinatorHookScript();
  const hookCommand = formatAntigravityCoordinatorHookCommand({
    nodeExecutable,
    scriptPath,
    platform,
  });
  const hooksContents = buildAntigravityCoordinatorHooksJson(hookCommand);

  const scriptKind = yield* prepareManagedLeafFile({
    fs,
    path,
    platform,
    filePath: scriptPath,
    parentRealPath: verifiedConfigDir.realPath,
    unlinkConfirmedFileSymlink: true,
  });
  const hooksKind = yield* prepareManagedLeafFile({
    fs,
    path,
    platform,
    filePath: hooksPath,
    parentRealPath: verifiedConfigDir.realPath,
    unlinkConfirmedFileSymlink: true,
  });

  yield* Effect.gen(function* () {
    const existingScript =
      scriptKind === "file" ? yield* readOptionalString(fs, scriptPath) : undefined;
    if (existingScript !== scriptContents) {
      yield* writeFileStringAtomically({ filePath: scriptPath, contents: scriptContents });
    }
    const existingHooks =
      hooksKind === "file" ? yield* readOptionalString(fs, hooksPath) : undefined;
    if (existingHooks !== hooksContents) {
      yield* writeFileStringAtomically({ filePath: hooksPath, contents: hooksContents });
    }
  }).pipe(
    Effect.mapError(
      (cause) =>
        new AcpErrors.AcpTransportError({
          detail: "The Antigravity Coordinator read-only hook could not be installed.",
          cause,
        }),
    ),
  );

  return profile;
});
