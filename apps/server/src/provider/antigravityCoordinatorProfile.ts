import {
  ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME,
  buildAntigravityCoordinatorHooksJson,
  renderAntigravityCoordinatorHookScript,
} from "@t3tools/provider-core/server/coordinatorReadOnly";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { nodeRuntimeUnavailableMessage, resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import {
  prepareAntigravityProfile,
  verifyManagedDirectoryPath,
  verifyManagedLeafFile,
  writeManagedFileAtomically,
  type AntigravityAuthConfig,
  type AntigravityProfile,
} from "./antigravityAuthSupport.ts";

export const ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR = "coordinator-readonly";
const WORKER_PROFILE_SUBDIR = "coordinator-worker";
export const workerProfileDirectory = (profileDirectory: string, path: Pick<Path.Path, "join">) =>
  path.join(profileDirectory, WORKER_PROFILE_SUBDIR);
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

const COORDINATOR_PROFILE_LABEL = "Antigravity Coordinator";

const verifyCoordinatorDirectoryPath = (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly mainProfileDirectory?: string;
  readonly coordinatorProfileDirectory: string;
  readonly segments: ReadonlyArray<string>;
  readonly createMissing: boolean;
  readonly mode?: number;
}) =>
  verifyManagedDirectoryPath({
    fs: input.fs,
    path: input.path,
    platform: input.platform,
    rootDirectory: input.coordinatorProfileDirectory,
    ...(input.mainProfileDirectory === undefined
      ? {}
      : {
          expectedParentDirectory: input.mainProfileDirectory,
          expectedBasename:
            input.coordinatorProfileDirectory ===
            workerProfileDirectory(input.mainProfileDirectory, input.path)
              ? WORKER_PROFILE_SUBDIR
              : ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR,
        }),
    segments: input.segments,
    createMissing: input.createMissing,
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    label: COORDINATOR_PROFILE_LABEL,
  });

const prepareManagedLeafFile = (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly filePath: string;
  readonly parentRealPath: string;
  readonly unlinkConfirmedFileSymlink: boolean;
  readonly replaceSharedMirror?: boolean;
}) =>
  verifyManagedLeafFile({
    ...input,
    label: COORDINATOR_PROFILE_LABEL,
  });

const readOptionalString = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readFileString(filePath).pipe(
    Effect.map((text): string | undefined => text),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );

const statOptionalMtimeMs = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.stat(filePath).pipe(
    Effect.map((info) => info.mtime.valueOrUndefined?.getTime()),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );

const removeOptionalFile = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.remove(filePath).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void));

const writeSecretFileAtomically = Effect.fnUntraced(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly filePath: string;
  readonly parentRealPath: string;
  readonly contents: string;
  readonly platform: NodeJS.Platform;
}) {
  yield* writeManagedFileAtomically({
    fs: input.fs,
    path: input.path,
    platform: input.platform,
    filePath: input.filePath,
    parentRealPath: input.parentRealPath,
    contents: input.contents,
    mode: 0o600,
    label: COORDINATOR_PROFILE_LABEL,
  });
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

  const verifiedAcpDir = yield* verifyCoordinatorDirectoryPath({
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
      unlinkConfirmedFileSymlink: false,
    });
    yield* Effect.gen(function* () {
      const sourceText = yield* readOptionalString(fs, sourcePath);
      if (sourceText === undefined) {
        if (targetKind === "file") {
          yield* removeOptionalFile(fs, targetPath);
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
      yield* writeSecretFileAtomically({
        fs,
        path,
        filePath: targetPath,
        parentRealPath: verifiedAcpDir.realPath,
        contents: sourceText,
        platform,
      });
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "AcpTransportError"
          ? cause
          : coordinatorProfileError(
              `Could not sync Antigravity Coordinator credential file '${fileName}'.`,
              cause,
            ),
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
      unlinkConfirmedFileSymlink: false,
    });
    yield* Effect.gen(function* () {
      const sourceText = yield* readOptionalString(fs, sourcePath);
      if (sourceText === undefined) {
        if (targetKind === "file") {
          yield* removeOptionalFile(fs, targetPath);
        }
        return;
      }
      const targetText =
        targetKind === "file" ? yield* readOptionalString(fs, targetPath) : undefined;
      if (targetText === sourceText) return;
      yield* writeSecretFileAtomically({
        fs,
        path,
        filePath: targetPath,
        parentRealPath: verifiedAcpDir.realPath,
        contents: sourceText,
        platform,
      });
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "AcpTransportError"
          ? cause
          : coordinatorProfileError(
              `Could not sync Antigravity Coordinator credential marker '${fileName}'.`,
              cause,
            ),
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
  const verifiedAcpDir = yield* verifyCoordinatorDirectoryPath({
    fs,
    path,
    platform,
    coordinatorProfileDirectory,
    segments: ["antigravity-acp"],
    createMissing: false,
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        "Could not verify Antigravity Coordinator credential directory during sign-out.",
        { error },
      ).pipe(Effect.as(undefined)),
    ),
  );
  if (verifiedAcpDir === undefined) return;
  for (const fileName of [...ANTIGRAVITY_OAUTH_TOKEN_FILES, ...ANTIGRAVITY_OAUTH_MARKER_FILES]) {
    yield* removeOptionalFile(fs, path.join(verifiedAcpDir.path, fileName)).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "Could not remove Antigravity Coordinator credential file during sign-out.",
          { fileName, error },
        ),
      ),
    );
  }
});

export const clearAntigravitySubprofileCredentials = Effect.fn(
  "clearAntigravitySubprofileCredentials",
)(function* (profileDirectory: string) {
  const path = yield* Path.Path;
  yield* clearAntigravityCoordinatorCredentials(
    resolveAntigravityCoordinatorProfileDirectory(profileDirectory, path),
  );
  yield* clearAntigravityCoordinatorCredentials(workerProfileDirectory(profileDirectory, path));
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
    const verifiedConfigDir = yield* verifyCoordinatorDirectoryPath({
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
      yield* writeManagedFileAtomically({
        fs,
        path,
        platform: input.platform,
        filePath: coordMcpPath,
        parentRealPath: verifiedConfigDir.realPath,
        contents: EMPTY_COORDINATOR_MCP_CONFIG,
        label: COORDINATOR_PROFILE_LABEL,
      }).pipe(
        Effect.mapError((cause) =>
          cause._tag === "AcpTransportError"
            ? cause
            : coordinatorProfileError(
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
    const verifiedPluginsDir = yield* verifyCoordinatorDirectoryPath({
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
      unlinkConfirmedFileSymlink: false,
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
    yield* writeManagedFileAtomically({
      fs,
      path,
      platform: input.platform,
      filePath: configJsonPath,
      parentRealPath: verifiedConfigDir.realPath,
      contents: nextConfigJson,
      label: COORDINATOR_PROFILE_LABEL,
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "AcpTransportError"
          ? cause
          : coordinatorProfileError(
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

interface ManagedProfileInput {
  readonly mainProfileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
}

export const prepareAntigravityCoordinatorProfile = (input: ManagedProfileInput) =>
  prepareIsolatedProfile(input, false);
export const prepareAntigravityWorkerProfile = (input: ManagedProfileInput) =>
  prepareIsolatedProfile(input, true);
const prepareIsolatedProfile = Effect.fn("prepareIsolatedProfile")(function* (
  input: ManagedProfileInput,
  worker: boolean,
): Effect.fn.Return<
  AntigravityProfile,
  AcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const coordinatorProfileDirectory = worker
    ? workerProfileDirectory(input.mainProfileDirectory, path)
    : resolveAntigravityCoordinatorProfileDirectory(input.mainProfileDirectory, path);

  // Fail closed before preparing the profile if any managed directory is a symlink, junction,
  // redirected mount, or non-directory so host files under ~/.gemini are never modified.
  for (const segments of [
    [],
    ["antigravity-acp"],
    ["antigravity-acp", "log"],
    ["antigravity-cli"],
    ["config"],
    ["config", "plugins"],
  ] as const) {
    yield* verifyCoordinatorDirectoryPath({
      fs,
      path,
      platform,
      mainProfileDirectory: input.mainProfileDirectory,
      coordinatorProfileDirectory,
      segments,
      createMissing: false,
    });
  }
  const existingCoordDir = yield* verifyCoordinatorDirectoryPath({
    fs,
    path,
    platform,
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory,
    segments: [],
    createMissing: false,
  });
  if (existingCoordDir !== undefined) {
    yield* prepareManagedLeafFile({
      fs,
      path,
      platform,
      filePath: path.join(existingCoordDir.path, ".t3-rule-copies.json"),
      parentRealPath: existingCoordDir.realPath,
      unlinkConfirmedFileSymlink: false,
    });
    if (platform === "win32") {
      for (const fileName of ["AGENTS.md", "GEMINI.md"] as const) {
        yield* prepareManagedLeafFile({
          fs,
          path,
          platform,
          filePath: path.join(existingCoordDir.path, fileName),
          replaceSharedMirror: true,
          parentRealPath: existingCoordDir.realPath,
          unlinkConfirmedFileSymlink: false,
        });
      }
    }
  }
  const existingAcpDir = yield* verifyCoordinatorDirectoryPath({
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
      unlinkConfirmedFileSymlink: false,
    });
    yield* prepareManagedLeafFile({
      fs,
      path,
      platform,
      filePath: path.join(existingAcpDir.path, ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME),
      parentRealPath: existingAcpDir.realPath,
      unlinkConfirmedFileSymlink: false,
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
    strictManagedProfile: true,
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

  // Workers have separate storage so they neither inherit nor change the Coordinator's hooks.
  if (worker) return profile;
  const verifiedConfigDir = yield* verifyCoordinatorDirectoryPath({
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
    unlinkConfirmedFileSymlink: false,
  });
  const hooksKind = yield* prepareManagedLeafFile({
    fs,
    path,
    platform,
    filePath: hooksPath,
    parentRealPath: verifiedConfigDir.realPath,
    unlinkConfirmedFileSymlink: false,
  });

  yield* Effect.gen(function* () {
    const existingScript =
      scriptKind === "file" ? yield* readOptionalString(fs, scriptPath) : undefined;
    if (existingScript !== scriptContents) {
      yield* writeManagedFileAtomically({
        fs,
        path,
        platform,
        filePath: scriptPath,
        parentRealPath: verifiedConfigDir.realPath,
        contents: scriptContents,
        label: COORDINATOR_PROFILE_LABEL,
      });
    }
    const existingHooks =
      hooksKind === "file" ? yield* readOptionalString(fs, hooksPath) : undefined;
    if (existingHooks !== hooksContents) {
      yield* writeManagedFileAtomically({
        fs,
        path,
        platform,
        filePath: hooksPath,
        parentRealPath: verifiedConfigDir.realPath,
        contents: hooksContents,
        label: COORDINATOR_PROFILE_LABEL,
      });
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "AcpTransportError"
        ? cause
        : new AcpErrors.AcpTransportError({
            detail: "The Antigravity Coordinator read-only hook could not be installed.",
            cause,
          }),
    ),
  );

  return profile;
});
