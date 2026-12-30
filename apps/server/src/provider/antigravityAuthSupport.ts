import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import { ATOMIC_WRITE_TEMP_PREFIX, isWindowsRenameLock } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Antigravity in Settings before you continue.";

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxStdoutLineBytes = 16 * 1024 * 1024;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
}

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a Google Cloud project and region in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a Google Cloud project and region, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string, cause?: unknown) {
  return new AcpErrors.AcpTransportError({ detail, cause });
}

const AntigravityHelperResourceCode = Schema.Literals(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]);
const isHelperResourceFailure = Schema.is(Schema.Struct({ code: AntigravityHelperResourceCode }));

export const ANTIGRAVITY_HELPER_RESOURCE_MESSAGE =
  "Antigravity's helper process could not start because system resources are temporarily unavailable. Try again shortly.";

/** The OS had no process, file or memory capacity to launch the browser helper. */
export class AntigravityHelperResourceError extends Schema.TaggedError<AntigravityHelperResourceError>()(
  "AntigravityHelperResourceError",
  { code: AntigravityHelperResourceCode, cause: Schema.Defect() },
) {
  override get message(): string {
    return ANTIGRAVITY_HELPER_RESOURCE_MESSAGE;
  }
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Per-process temp folders from earlier releases; the driver only sweeps leftovers here. */
  readonly runtimeTemp: string;
  /** Shell shims of running shared processes. */
  readonly shells: string;
}

/** Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems. */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(instanceId)));
  return {
    profile: path.join(stateDir, "providers", "antigravity", key),
    runtimeTemp: path.join(stateDir, "antigravity-tmp", key.slice(0, 12)),
    shells: path.join(stateDir, "antigravity-shells"),
  } satisfies AntigravityInstanceDirectories;
});

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Windows treats environment keys as case-insensitive. Remove aliases too.
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
    // entry for every profile; 1.5.30+ also refuses `--login` while a terminal session is active.
    // Forced file storage keeps sign-in, chat and logout in the profile; older 1.5 needs SSH_CONNECTION.
    ...(auth.authMethod === "oauth-personal"
      ? {
          SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
}

/**
 * Separates what belongs to one thread, which a process that serves several must not carry. That is
 * every T3 Code variable the thread adds: one left in would also keep each thread from sharing.
 */
export const splitSessionEnvironment = (
  environment: NodeJS.ProcessEnv,
  instanceEnvironment: NodeJS.ProcessEnv,
) => {
  const session: Record<string, string> = {};
  const process: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(environment)) {
    if (/^T3(?:CODE)?_/.test(name) && value !== instanceEnvironment[name]) {
      if (value !== undefined) session[name] = value;
    } else process[name] = value;
  }
  return { session, process };
};

/** Bundled Python may look for certificates at paths absent on this Linux distribution. */
export const resolveAntigravityCaBundle = Effect.fn("resolveAntigravityCaBundle")(function* (
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
) {
  if (platform !== "linux") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Relative paths would resolve differently when the agent runs in the project directory.
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * A mise shim finds its config and installs under HOME, so a moved HOME makes it exit with
 * "not a valid shim" before agy runs. Keep them at the user's real home; Windows mise uses LOCALAPPDATA.
 */
function miseDirectories(platform: NodeJS.Platform, baseEnv: NodeJS.ProcessEnv) {
  const realHome = baseEnv.HOME;
  if (platform === "win32" || !realHome) return {};
  return {
    MISE_CONFIG_DIR:
      baseEnv.MISE_CONFIG_DIR || `${baseEnv.XDG_CONFIG_HOME || `${realHome}/.config`}/mise`,
    MISE_DATA_DIR:
      baseEnv.MISE_DATA_DIR || `${baseEnv.XDG_DATA_HOME || `${realHome}/.local/share`}/mise`,
  };
}

/**
 * `agy usage` ignores GEMINI_HOME and reads its sign-in under `$HOME/.gemini`, so `home` points it
 * at a private copy of the instance's token with file token storage forced.
 */
export function antigravityUsageEnvironment(
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
  home: string,
  caBundlePath: string | undefined,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  return {
    ...environment,
    ...(caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: caBundlePath }
      : {}),
    ...miseDirectories(platform, baseEnv),
    HOME: home,
    USERPROFILE: home,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    // Keep the older storage hint for runtimes that predate AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

class AntigravitySkillLinkError extends Schema.TaggedError<AntigravitySkillLinkError>()(
  "AntigravitySkillLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "mcp_config.json"],
] as const;

const RuleCopiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRuleCopies = Schema.decodeUnknownOption(RuleCopiesJson);
const encodeRuleCopies = Schema.encodeSync(RuleCopiesJson);

const isSymlink = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readLink(filePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const MANAGED_RENAME_RETRIES = 20;
const MANAGED_RENAME_RETRY_DELAY = "100 millis";

export type ManagedPathEntry =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Symlink"; readonly target: string }
  | { readonly _tag: "Directory" }
  | { readonly _tag: "File"; readonly nlink: bigint | undefined }
  | { readonly _tag: "Other"; readonly fileType: FileSystem.File.Type };

export interface VerifiedManagedDirectory {
  readonly path: string;
  readonly realPath: string;
}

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

function canonicalManagedPathKey(
  filePath: string,
  path: Pick<Path.Path, "resolve">,
  platform: NodeJS.Platform,
): string {
  const resolved = path.resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

const inspectManagedPathEntry = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  targetPath: string,
  label = "Antigravity profile",
): Effect.fn.Return<ManagedPathEntry, AcpErrors.AcpTransportError> {
  const info = yield* fs.lstat(targetPath).pipe(
    Effect.map((stat): FileSystem.File.Info | undefined => stat),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.mapError((cause) =>
      authSupportError(`Could not inspect ${label} path '${targetPath}'.`, cause),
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
          authSupportError(
            `Could not inspect link state for ${label} path '${targetPath}'.`,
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
  if (info.type === "File") {
    return { _tag: "File", nlink: Option.getOrUndefined(info.nlink) } as const;
  }
  return { _tag: "Other", fileType: info.type } as const;
});

/**
 * Verifies every directory from a managed profile root down to `segments` is a real directory
 * resolving strictly beneath the managed root, rejecting symlinks, junctions, non-directories,
 * and realPath redirections before any read or write touches children.
 */
export const verifyManagedDirectoryPath = Effect.fn("verifyManagedDirectoryPath")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly platform: NodeJS.Platform;
    readonly rootDirectory: string;
    readonly expectedParentDirectory?: string;
    readonly expectedBasename?: string;
    readonly segments: ReadonlyArray<string>;
    readonly createMissing: boolean;
    readonly mode?: number;
    readonly label?: string;
  }): Effect.fn.Return<VerifiedManagedDirectory | undefined, AcpErrors.AcpTransportError> {
    const { fs, path, platform } = input;
    const label = input.label ?? "Antigravity profile";
    const resolvedRoot = path.resolve(input.rootDirectory);
    const resolvedParent =
      input.expectedParentDirectory !== undefined
        ? path.resolve(input.expectedParentDirectory)
        : path.dirname(resolvedRoot);

    if (
      canonicalManagedPathKey(path.dirname(resolvedRoot), path, platform) !==
      canonicalManagedPathKey(resolvedParent, path, platform)
    ) {
      return yield* authSupportError(
        `${label} directory must live directly under its managed parent directory.`,
      );
    }
    if (
      input.expectedBasename !== undefined &&
      path.basename(resolvedRoot) !== input.expectedBasename
    ) {
      return yield* authSupportError(
        `${label} directory must be named '${input.expectedBasename}'.`,
      );
    }

    let parentEntry = yield* inspectManagedPathEntry(fs, resolvedParent, label);
    if (input.expectedParentDirectory !== undefined && parentEntry._tag === "Symlink") {
      return yield* authSupportError(
        `${label} parent directory must not be a symlink or junction.`,
      );
    }
    if (parentEntry._tag === "File" || parentEntry._tag === "Other") {
      return yield* authSupportError(`${label} parent path is not a directory.`);
    }
    if (parentEntry._tag === "Missing") {
      if (!input.createMissing) return undefined;
      yield* fs
        .makeDirectory(resolvedParent, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError((cause) =>
            authSupportError(`Could not create the ${label} parent directory.`, cause),
          ),
        );
      parentEntry = yield* inspectManagedPathEntry(fs, resolvedParent, label);
      if (
        parentEntry._tag !== "Directory" &&
        !(input.expectedParentDirectory === undefined && parentEntry._tag === "Symlink")
      ) {
        return yield* authSupportError(`${label} parent path is not a managed directory.`);
      }
    }
    const realParent = yield* fs
      .realPath(resolvedParent)
      .pipe(
        Effect.mapError((cause) =>
          authSupportError(`Could not resolve real path for ${label} parent directory.`, cause),
        ),
      );

    let rootEntry = yield* inspectManagedPathEntry(fs, resolvedRoot, label);
    if (rootEntry._tag === "Symlink") {
      return yield* authSupportError(`${label} directory must not be a symlink or junction.`);
    }
    if (rootEntry._tag === "File" || rootEntry._tag === "Other") {
      return yield* authSupportError(`${label} path is not a directory.`);
    }
    if (rootEntry._tag === "Missing") {
      if (!input.createMissing) return undefined;
      yield* fs
        .makeDirectory(resolvedRoot, {
          recursive: false,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
        })
        .pipe(
          Effect.mapError((cause) =>
            authSupportError(`Could not create the ${label} directory.`, cause),
          ),
        );
      rootEntry = yield* inspectManagedPathEntry(fs, resolvedRoot, label);
      if (rootEntry._tag !== "Directory") {
        return yield* authSupportError(`${label} path is not a managed directory.`);
      }
    }
    const realRoot = yield* fs
      .realPath(resolvedRoot)
      .pipe(
        Effect.mapError((cause) =>
          authSupportError(`Could not resolve real path for ${label} directory.`, cause),
        ),
      );
    const expectedRealRoot = path.join(realParent, path.basename(resolvedRoot));
    if (
      canonicalManagedPathKey(realRoot, path, platform) !==
      canonicalManagedPathKey(expectedRealRoot, path, platform)
    ) {
      return yield* authSupportError(
        `${label} directory resolves outside its managed parent directory.`,
      );
    }

    let current = resolvedRoot;
    let currentReal = realRoot;
    for (const segment of input.segments) {
      const next = path.join(current, segment);
      const expectedNextReal = path.join(currentReal, segment);
      let entry = yield* inspectManagedPathEntry(fs, next, label);
      if (entry._tag === "Symlink") {
        return yield* authSupportError(
          `${label} directory '${segment}' must not be a symlink or junction.`,
        );
      }
      if (entry._tag === "File" || entry._tag === "Other") {
        return yield* authSupportError(`${label} path '${segment}' is not a directory.`);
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
              authSupportError(`Could not create ${label} directory '${segment}'.`, cause),
            ),
          );
        entry = yield* inspectManagedPathEntry(fs, next, label);
        if (entry._tag !== "Directory") {
          return yield* authSupportError(`${label} path '${segment}' is not a managed directory.`);
        }
      }
      const realNext = yield* fs
        .realPath(next)
        .pipe(
          Effect.mapError((cause) =>
            authSupportError(
              `Could not resolve real path for ${label} directory '${segment}'.`,
              cause,
            ),
          ),
        );
      if (
        canonicalManagedPathKey(realNext, path, platform) !==
        canonicalManagedPathKey(expectedNextReal, path, platform)
      ) {
        return yield* authSupportError(
          `${label} directory '${segment}' resolves outside the managed profile root.`,
        );
      }
      current = next;
      currentReal = realNext;
    }

    return { path: current, realPath: currentReal };
  },
);

/**
 * Only regular files within the verified parent are accepted. Shared links are rejected
 * unless the caller will replace a user configuration mirror. Legacy symlink migration
 * must explicitly opt in to unlinking a confirmed file symlink.
 */
export const verifyManagedLeafFile = Effect.fnUntraced(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly filePath: string;
  readonly parentRealPath: string;
  readonly unlinkConfirmedFileSymlink: boolean;
  readonly replaceSharedMirror?: boolean;
  readonly label?: string;
}): Effect.fn.Return<
  "missing" | "file" | "shared-mirror" | "unlinked-symlink",
  AcpErrors.AcpTransportError
> {
  const { fs, path, platform, filePath, parentRealPath } = input;
  const label = input.label ?? "Antigravity profile";
  const fileName = path.basename(filePath);
  const currentParentReal = yield* fs
    .realPath(path.dirname(filePath))
    .pipe(
      Effect.mapError((cause) =>
        authSupportError(`Could not re-verify parent directory for '${fileName}'.`, cause),
      ),
    );
  if (
    canonicalManagedPathKey(currentParentReal, path, platform) !==
    canonicalManagedPathKey(parentRealPath, path, platform)
  ) {
    return yield* authSupportError(
      `Parent directory for ${label} file '${fileName}' resolves outside the managed profile.`,
    );
  }

  const entry = yield* inspectManagedPathEntry(fs, filePath, label);
  if (entry._tag === "Missing") return "missing" as const;
  if (entry._tag === "Directory" || entry._tag === "Other") {
    return yield* authSupportError(`${label} managed file '${fileName}' is not a regular file.`);
  }
  if (entry._tag === "File") {
    const realFile = yield* fs
      .realPath(filePath)
      .pipe(
        Effect.mapError((cause) =>
          authSupportError(`Could not resolve real path for ${label} file '${fileName}'.`, cause),
        ),
      );
    const expectedRealFile = path.join(parentRealPath, fileName);
    if (
      canonicalManagedPathKey(realFile, path, platform) !==
      canonicalManagedPathKey(expectedRealFile, path, platform)
    ) {
      return yield* authSupportError(
        `${label} file '${fileName}' resolves outside the managed profile.`,
      );
    }
    if (entry.nlink !== undefined && entry.nlink > 1n) {
      if (input.replaceSharedMirror) return "shared-mirror" as const;
      return yield* authSupportError(
        `${label} managed file '${fileName}' must not be a shared hard link.`,
      );
    }
    return "file" as const;
  }

  if (!input.unlinkConfirmedFileSymlink) {
    return yield* authSupportError(`${label} managed file '${fileName}' must not be a symlink.`);
  }
  // Confirm the link does not target a directory/junction before unlinking.
  const targetStat = yield* fs.stat(filePath).pipe(
    Effect.map((info): FileSystem.File.Info | undefined => info),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.mapError((cause) =>
      authSupportError(`Could not inspect symlink target for ${label} file '${fileName}'.`, cause),
    ),
  );
  if (targetStat !== undefined && targetStat.type !== "File") {
    return yield* authSupportError(
      `${label} managed file '${fileName}' must not link to a non-file target.`,
    );
  }
  yield* fs
    .remove(filePath)
    .pipe(
      Effect.mapError((cause) =>
        authSupportError(`Could not unlink symlink for ${label} file '${fileName}'.`, cause),
      ),
    );
  const after = yield* inspectManagedPathEntry(fs, filePath, label);
  if (after._tag !== "Missing") {
    return yield* authSupportError(`${label} file '${fileName}' could not be unlinked cleanly.`);
  }
  return "unlinked-symlink" as const;
});

/**
 * Atomically replaces a managed leaf file inside a verified directory without following symlinks
 * or writing in-place to shared hard links (`nlink > 1`).
 */
export const writeManagedFileAtomically = Effect.fn("writeManagedFileAtomically")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly platform: NodeJS.Platform;
    readonly filePath: string;
    readonly parentRealPath: string;
    readonly contents: string;
    readonly mode?: number;
    readonly replaceSharedMirror?: boolean;
    readonly label?: string;
  }): Effect.fn.Return<void, PlatformError.PlatformError | AcpErrors.AcpTransportError> {
    const { fs, path, platform, filePath, parentRealPath } = input;
    const label = input.label ?? "Antigravity profile";
    const targetDirectory = path.dirname(filePath);

    const initial = yield* verifyManagedLeafFile({
      fs,
      path,
      platform,
      filePath,
      parentRealPath,
      unlinkConfirmedFileSymlink: false,
      replaceSharedMirror: input.replaceSharedMirror === true,
      label,
    });

    const targetMode =
      platform === "win32"
        ? undefined
        : (input.mode ??
          (yield* fs.lstat(filePath).pipe(
            Effect.map((info) => info.mode & 0o777),
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.succeed(0o600),
            ),
          )));

    yield* Effect.scoped(
      Effect.gen(function* () {
        const tempDirectory = yield* Effect.acquireRelease(
          fs.makeTempDirectory({
            directory: targetDirectory,
            prefix: ATOMIC_WRITE_TEMP_PREFIX,
          }),
          (directory) =>
            fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
        );
        const tempPath = path.join(tempDirectory, "contents.tmp");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(tempPath, { flag: "wx" });
            yield* file.writeAll(new TextEncoder().encode(input.contents));
            if (targetMode !== undefined) {
              yield* fs.chmod(tempPath, targetMode);
            }
            yield* file.sync;
          }),
        );

        // Re-verify immediately before rename so symlinks, hard links, or parent swaps fail closed.
        const current = yield* verifyManagedLeafFile({
          fs,
          path,
          platform,
          filePath,
          parentRealPath,
          unlinkConfirmedFileSymlink: false,
          replaceSharedMirror: initial === "shared-mirror",
          label,
        });
        // Rename replaces just this directory entry. Never unlink first or chmod a shared inode.
        if (initial === "shared-mirror" && current !== "shared-mirror") {
          return yield* authSupportError(`${label} mirror changed during replacement.`);
        }

        if (platform !== "win32") {
          yield* fs.rename(tempPath, filePath);
          return yield* fs.open(targetDirectory, { flag: "r" }).pipe(
            Effect.flatMap((directory) => directory.sync),
            Effect.scoped,
            Effect.catch((error) => Effect.logWarning(error)),
          );
        }

        const targetVersion = fs.lstat(filePath).pipe(
          Effect.map((info) => ({
            id: `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`,
            readOnly: (info.mode & 0o200) === 0,
          })),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed({ id: "missing", readOnly: false }),
          ),
          Effect.option,
        );
        const before = yield* targetVersion;
        if (initial === "shared-mirror" && before.valueOrUndefined?.readOnly) {
          return yield* authSupportError(
            `${label} mirror '${path.basename(filePath)}' is a read-only Windows hard link. Remove only the profile link and retry. The shared file was left unchanged.`,
          );
        }
        const firstAttempt = yield* Effect.result(fs.rename(tempPath, filePath));
        if (Result.isSuccess(firstAttempt)) return;
        const lockError = firstAttempt.failure;
        if (!isWindowsRenameLock(lockError) || Option.isNone(before) || before.value.readOnly) {
          return yield* lockError;
        }
        for (let retry = 0; retry < MANAGED_RENAME_RETRIES; retry += 1) {
          yield* Effect.sleep(MANAGED_RENAME_RETRY_DELAY);
          const current = yield* targetVersion;
          if (Option.isNone(current) || current.value.id !== before.value.id) break;
          const attempt = yield* Effect.result(fs.rename(tempPath, filePath));
          if (Result.isSuccess(attempt)) return;
          if (!isWindowsRenameLock(attempt.failure)) return yield* attempt.failure;
        }
        return yield* lockError;
      }),
    );
    if (initial === "shared-mirror") {
      yield* Effect.logInfo(
        "Detached shared Antigravity profile hard link and installed an independent copy.",
        {
          fileName: path.basename(filePath),
        },
      );
    }
  },
);

const ProfileSkillsConfigPath = Schema.Struct({ path: Schema.String });
const ProfileSkillsConfigJson = Schema.fromJsonString(
  Schema.Struct({
    inherits: Schema.optional(Schema.Array(ProfileSkillsConfigPath)),
    entries: Schema.optional(Schema.Array(ProfileSkillsConfigPath)),
  }),
);
const decodeProfileSkillsConfig = Schema.decodeUnknownOption(ProfileSkillsConfigJson);
const encodeProfileSkillsConfig = Schema.encodeSync(ProfileSkillsConfigJson);

/**
 * agy counts each skill's configured path against its skill-list budget, so linking ~/.gemini's
 * skill folders under the long profile path evicts skills. agy also denies reads through links
 * that leave --gemini-dir. Referencing the global paths in skills.json avoids both problems.
 */
const syncAntigravityUserSkillsConfig = Effect.fn("syncAntigravityUserSkillsConfig")(
  function* (input: {
    readonly profileDirectory: string;
    readonly profileRealPath: string;
    readonly userHome: string;
    readonly platform: NodeJS.Platform;
    readonly strictManagedProfile?: boolean;
  }): Effect.fn.Return<
    "synced" | "profile-owned" | "failed",
    AcpErrors.AcpTransportError,
    FileSystem.FileSystem | Path.Path
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userGemini = path.join(input.userHome, ".gemini");
    const userSkillDirectories = antigravityUserSkillDirectories(path, userGemini);
    const userSkillsJson = path.join(userGemini, "config", "skills.json");
    const profileConfigDir = path.join(input.profileDirectory, "config");
    const profileSkillsJson = path.join(profileConfigDir, "skills.json");
    const isType = (target: string, type: FileSystem.File.Type) =>
      fs.stat(target).pipe(
        Effect.map((info) => info.type === type),
        Effect.orElseSucceed(() => false),
      );

    return yield* Effect.gen(function* () {
      const configDirEntry = yield* inspectManagedPathEntry(fs, profileConfigDir);
      if (configDirEntry._tag === "Symlink") {
        if (input.strictManagedProfile === true) {
          return yield* authSupportError(
            "Antigravity profile directory 'config' must not be a symlink or junction.",
          );
        }
        return "profile-owned" as const;
      }
      if (configDirEntry._tag === "File" || configDirEntry._tag === "Other") {
        if (input.strictManagedProfile === true) {
          return yield* authSupportError("Antigravity profile path 'config' is not a directory.");
        }
        return "profile-owned" as const;
      }
      let verifiedConfigDir: VerifiedManagedDirectory | undefined;
      if (configDirEntry._tag === "Directory") {
        verifiedConfigDir = yield* verifyManagedDirectoryPath({
          fs,
          path,
          platform: input.platform,
          rootDirectory: input.profileDirectory,
          segments: ["config"],
          createMissing: false,
        });
      }

      const entries: Array<{ readonly path: string }> = [];
      for (const directory of userSkillDirectories) {
        if (yield* isType(directory, "Directory")) entries.push({ path: directory });
      }
      const inherits = (yield* isType(userSkillsJson, "File")) ? [{ path: userSkillsJson }] : [];
      const desired =
        entries.length === 0 && inherits.length === 0
          ? undefined
          : `${encodeProfileSkillsConfig({
              ...(inherits.length > 0 ? { inherits } : {}),
              ...(entries.length > 0 ? { entries } : {}),
            })}\n`;

      // Earlier versions linked (POSIX) or copied (Windows) ~/.gemini/config/skills.json here.
      const skillsEntry =
        verifiedConfigDir === undefined
          ? ({ _tag: "Missing" } as const)
          : yield* inspectManagedPathEntry(fs, profileSkillsJson);
      const linkTarget = skillsEntry._tag === "Symlink" ? skillsEntry.target : undefined;
      const isLegacyLink =
        linkTarget !== undefined &&
        path.resolve(path.dirname(profileSkillsJson), linkTarget) === path.resolve(userSkillsJson);
      if (skillsEntry._tag === "Symlink" && !isLegacyLink) {
        if (input.strictManagedProfile === true) {
          return yield* authSupportError(
            "Antigravity profile managed file 'skills.json' must not be a symlink.",
          );
        }
        return "profile-owned" as const;
      }
      if (skillsEntry._tag === "Directory" || skillsEntry._tag === "Other") {
        if (input.strictManagedProfile === true) {
          return yield* authSupportError(
            "Antigravity profile managed file 'skills.json' is not a regular file.",
          );
        }
        return "profile-owned" as const;
      }
      if (skillsEntry._tag === "File" && verifiedConfigDir !== undefined) {
        yield* verifyManagedLeafFile({
          fs,
          path,
          platform: input.platform,
          filePath: profileSkillsJson,
          parentRealPath: verifiedConfigDir.realPath,
          unlinkConfirmedFileSymlink: false,
        });
      }
      const current =
        skillsEntry._tag !== "File"
          ? undefined
          : yield* fs.readFileString(profileSkillsJson).pipe(
              Effect.map((text): string | undefined => text),
              Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
            );
      if (current !== undefined && current !== "" && current !== desired) {
        const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
        const manifestKind = yield* verifyManagedLeafFile({
          fs,
          path,
          platform: input.platform,
          filePath: manifestPath,
          parentRealPath: input.profileRealPath,
          unlinkConfirmedFileSymlink: false,
        });
        const legacyCopy =
          manifestKind !== "file"
            ? undefined
            : yield* fs.readFileString(manifestPath).pipe(
                Effect.map(
                  (text) => Option.getOrUndefined(decodeRuleCopies(text))?.["config/skills.json"],
                ),
                Effect.orElseSucceed(() => undefined),
              );
        const references = Option.getOrUndefined(decodeProfileSkillsConfig(current));
        const hasInherits =
          references?.inherits !== undefined &&
          references.inherits.length === 1 &&
          references.inherits[0]?.path === userSkillsJson;
        const entryPaths = references?.entries?.map((entry) => entry.path);
        // Entries must be our global roots in our order, with no extras or duplicates.
        const hasEntries =
          entryPaths !== undefined &&
          entryPaths.length > 0 &&
          entryPaths.join("\0") ===
            userSkillDirectories.filter((directory) => entryPaths.includes(directory)).join("\0");
        // Decoding drops unknown keys such as include_only, so only an exact re-encode is ours.
        const isGenerated =
          references !== undefined &&
          `${encodeProfileSkillsConfig(references)}\n` === current &&
          (references.inherits === undefined || hasInherits) &&
          (references.entries === undefined || hasEntries) &&
          (hasInherits || hasEntries);
        if (!isGenerated && current !== legacyCopy) return "profile-owned" as const;
      }

      if (desired === undefined) {
        if (isLegacyLink || current !== undefined) {
          yield* fs
            .remove(profileSkillsJson)
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void));
        }
      } else if (isLegacyLink) {
        // Rename directly onto the legacy symlink so the user's ~/.gemini/config/skills.json is never modified.
        const ensuredConfigDir =
          verifiedConfigDir ??
          (yield* verifyManagedDirectoryPath({
            fs,
            path,
            platform: input.platform,
            rootDirectory: input.profileDirectory,
            segments: ["config"],
            createMissing: true,
          }));
        if (ensuredConfigDir === undefined) {
          return yield* authSupportError("Could not verify Antigravity profile config directory.");
        }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const tempPath = yield* fs.makeTempFileScoped({
              directory: ensuredConfigDir.path,
              prefix: "t3-skills-",
            });
            yield* fs.writeFileString(tempPath, desired);
            yield* fs.rename(tempPath, profileSkillsJson);
          }),
        );
      } else if (current !== desired) {
        const ensuredConfigDir =
          verifiedConfigDir ??
          (yield* verifyManagedDirectoryPath({
            fs,
            path,
            platform: input.platform,
            rootDirectory: input.profileDirectory,
            segments: ["config"],
            createMissing: true,
          }));
        if (ensuredConfigDir === undefined) {
          return yield* authSupportError("Could not verify Antigravity profile config directory.");
        }
        yield* writeManagedFileAtomically({
          fs,
          path,
          platform: input.platform,
          filePath: profileSkillsJson,
          parentRealPath: ensuredConfigDir.realPath,
          contents: desired,
        });
      }
      return "synced" as const;
    }).pipe(
      Effect.catchIf(
        (error): error is PlatformError.PlatformError => error._tag !== "AcpTransportError",
        (error) =>
          Effect.logWarning("Antigravity user skills are not referenced from the profile.", {
            profileSkillsJson,
            error,
          }).pipe(Effect.as("failed" as const)),
      ),
    );
  },
);

// A missing global rule can leave the managed hard link as the only local copy.
// Preserve it as a profile edit, without recording it in the global copy manifest.
const detachSharedMirror = Effect.fnUntraced(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly platform: NodeJS.Platform;
    readonly filePath: string;
    readonly parentRealPath: string;
    readonly sourcePath: string;
  }) {
    const { fs, filePath, sourcePath } = input;
    const mirror = { ...input, replaceSharedMirror: true };
    const kind = yield* verifyManagedLeafFile({ ...mirror, unlinkConfirmedFileSymlink: false });
    if (kind !== "shared-mirror")
      return yield* authSupportError("Antigravity mirror changed during replacement.");
    if (input.platform !== "win32" && (yield* fs.exists(sourcePath))) {
      // Restore the same live rule link as a fresh POSIX profile, without an unlink window.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({
            directory: input.path.dirname(filePath),
            prefix: ATOMIC_WRITE_TEMP_PREFIX,
          });
          const temporary = input.path.join(dir, "rule");
          yield* fs.symlink(sourcePath, temporary);
          const current = yield* verifyManagedLeafFile({
            ...mirror,
            unlinkConfirmedFileSymlink: false,
          });
          if (current !== "shared-mirror")
            return yield* authSupportError("Antigravity mirror changed during replacement.");
          yield* fs.rename(temporary, filePath);
          yield* Effect.logInfo(
            "Replaced shared Antigravity profile hard link with a live user configuration link.",
            { fileName: input.path.basename(filePath) },
          );
        }),
      );
      return;
    }
    const source = yield* fs
      .readFileString(sourcePath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    const contents = source ?? (yield* fs.readFileString(filePath));
    yield* writeManagedFileAtomically({ ...mirror, contents, mode: 0o600 });
    return source;
  },
  Effect.catchTags({
    PlatformError: (cause) =>
      authSupportError("Could not replace shared Antigravity profile mirror.", cause),
  }),
);

/** Private GEMINI_HOME isolates credentials and hooks; link global rules, MCP servers and, as a fallback, skills from the real ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly profileRealPath: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  readonly linkSkillDirectories: boolean;
  readonly excludeUserMcpConfig?: boolean;
  readonly strictManagedProfile?: boolean;
}): Effect.fn.Return<void, AcpErrors.AcpTransportError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  const links = antigravityUserSkillDirectories(path, input.profileDirectory);
  const targets = antigravityUserSkillDirectories(path, userGemini);
  const directoryType = input.platform === "win32" ? "junction" : "dir";
  for (const [link, target, type] of [
    [links[0], targets[0], directoryType],
    [links[1], targets[1], directoryType],
    [
      path.join(input.profileDirectory, "config", "rules"),
      path.join(userGemini, "config", "rules"),
      directoryType,
    ],
    // File symlinks need elevation or Developer Mode on Windows, so config files are copied there.
    ...(input.platform === "win32"
      ? []
      : antigravityUserConfigFiles.map(
          (segments) =>
            [
              path.join(input.profileDirectory, ...segments),
              path.join(userGemini, ...segments),
              "file",
            ] as const,
        )),
  ] as const) {
    yield* Effect.gen(function* () {
      const parentDir = path.dirname(link);
      if (parentDir !== input.profileDirectory) {
        if (yield* isSymlink(fs, parentDir)) {
          if (input.strictManagedProfile === true) {
            return yield* authSupportError(
              `Antigravity profile directory '${path.basename(parentDir)}' must not be a symlink or junction.`,
            );
          }
          return;
        }
        const parentEntry = yield* inspectManagedPathEntry(fs, parentDir);
        if (parentEntry._tag === "Directory") {
          const parentSegment = path.relative(input.profileDirectory, parentDir);
          const realParentDir = yield* fs
            .realPath(parentDir)
            .pipe(
              Effect.mapError((cause) =>
                authSupportError(
                  `Could not resolve real path for Antigravity profile directory '${parentSegment}'.`,
                  cause,
                ),
              ),
            );
          if (
            canonicalManagedPathKey(realParentDir, path, input.platform) !==
            canonicalManagedPathKey(
              path.join(input.profileRealPath, parentSegment),
              path,
              input.platform,
            )
          ) {
            return yield* authSupportError(
              `Antigravity profile directory '${parentSegment}' resolves outside the managed profile root.`,
            );
          }
        }
      }
      const retireSkillLink =
        !input.linkSkillDirectories && (link === links[0] || link === links[1]);
      const retireMcpLink =
        input.excludeUserMcpConfig === true &&
        link === path.join(input.profileDirectory, "config", "mcp_config.json");
      if (type === "file" && !retireMcpLink) {
        const entry = yield* inspectManagedPathEntry(fs, link);
        if (entry._tag === "File" && (entry.nlink ?? 1n) > 1n) {
          yield* detachSharedMirror({
            fs,
            path,
            platform: input.platform,
            filePath: link,
            sourcePath: target,
            parentRealPath: path.join(
              input.profileRealPath,
              path.relative(input.profileDirectory, parentDir),
            ),
          });
          return;
        }
      }
      if (retireSkillLink || retireMcpLink || !(yield* fs.exists(target))) {
        // We create absolute links. Normalizing a custom link can collapse ".." across a symlink.
        const previous = yield* fs.readLink(link).pipe(Effect.option);
        if (Option.isSome(previous) && previous.value === target) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder or file is the harness's placeholder from a launch without the link
        // (the CLI writes a 0-byte mcp_config.json). rmdir refuses a non-empty folder.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: async () => {
              const info = await NodeFSP.lstat(link);
              if (info.isFile() && info.size === 0 && info.nlink <= 1) return NodeFSP.unlink(link);
              return NodeFSP.rmdir(link);
            },
            catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
          }).pipe(
            Effect.as(undefined),
            Effect.mapError(() => error),
          ),
        ),
      );
      if (existing !== undefined) return;
      yield* fs.makeDirectory(parentDir, { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link, type),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catchIf(
        (error) => error._tag !== "AcpTransportError",
        (error) =>
          Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
            link,
            target,
            error,
          }),
      ),
    );
  }
});

/** Copies refresh each launch; the recorded copy keeps edited files untouched, and clears the retired skills.json record once handled. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly profileRealPath: string;
    readonly userHome: string;
    readonly platform: NodeJS.Platform;
    readonly clearLegacySkillsCopy: boolean;
    readonly excludeUserMcpConfig?: boolean;
    readonly strictManagedProfile?: boolean;
  }): Effect.fn.Return<void, AcpErrors.AcpTransportError, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const manifestKind = yield* verifyManagedLeafFile({
      fs,
      path,
      platform: input.platform,
      filePath: manifestPath,
      parentRealPath: input.profileRealPath,
      unlinkConfirmedFileSymlink: false,
    });
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = manifestKind === "file" ? yield* readOptional(manifestPath) : undefined;
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    if (input.clearLegacySkillsCopy) delete copies["config/skills.json"];
    if (input.excludeUserMcpConfig === true) delete copies["config/mcp_config.json"];
    for (const segments of antigravityUserConfigFiles) {
      const key = segments.join("/");
      if (input.excludeUserMcpConfig === true && key === "config/mcp_config.json") continue;
      const link = path.join(input.profileDirectory, ...segments);
      const target = path.join(input.userHome, ".gemini", ...segments);
      const parentSegments = segments.slice(0, -1);
      yield* Effect.gen(function* () {
        let verifiedParent: VerifiedManagedDirectory | undefined =
          parentSegments.length === 0
            ? { path: input.profileDirectory, realPath: input.profileRealPath }
            : undefined;
        if (parentSegments.length > 0) {
          const parentDir = path.dirname(link);
          const parentEntry = yield* inspectManagedPathEntry(fs, parentDir);
          if (parentEntry._tag === "Symlink") {
            if (input.strictManagedProfile === true) {
              return yield* authSupportError(
                `Antigravity profile directory '${parentSegments.join("/")}' must not be a symlink or junction.`,
              );
            }
            delete copies[key];
            return;
          }
          if (parentEntry._tag === "File" || parentEntry._tag === "Other") {
            return yield* authSupportError(
              `Antigravity profile path '${parentSegments.join("/")}' is not a directory.`,
            );
          }
          if (parentEntry._tag === "Directory") {
            verifiedParent = yield* verifyManagedDirectoryPath({
              fs,
              path,
              platform: input.platform,
              rootDirectory: input.profileDirectory,
              segments: parentSegments,
              createMissing: false,
            });
          }
        }

        const linkEntry =
          verifiedParent === undefined
            ? ({ _tag: "Missing" } as const)
            : yield* inspectManagedPathEntry(fs, link);
        if (linkEntry._tag === "Symlink") {
          if (input.strictManagedProfile === true) {
            return yield* authSupportError(
              `Antigravity profile managed file '${key}' must not be a symlink.`,
            );
          }
          delete copies[key];
          return;
        }
        if (linkEntry._tag === "Directory" || linkEntry._tag === "Other") {
          if (input.strictManagedProfile === true) {
            return yield* authSupportError(
              `Antigravity profile managed file '${key}' is not a regular file.`,
            );
          }
          delete copies[key];
          return;
        }
        if (linkEntry._tag === "File" && verifiedParent !== undefined) {
          if ((linkEntry.nlink ?? 1n) > 1n) {
            const source = yield* detachSharedMirror({
              fs,
              path,
              platform: input.platform,
              filePath: link,
              sourcePath: target,
              parentRealPath: verifiedParent.realPath,
            });
            if (source === undefined) delete copies[key];
            else copies[key] = source;
            return;
          }
          yield* verifyManagedLeafFile({
            fs,
            path,
            platform: input.platform,
            filePath: link,
            parentRealPath: verifiedParent.realPath,
            unlinkConfirmedFileSymlink: false,
          });
        }

        const current = linkEntry._tag === "File" ? yield* readOptional(link) : undefined;
        if (current !== undefined && current !== "" && current !== copies[key]) {
          delete copies[key];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined) yield* fs.remove(link);
          delete copies[key];
          return;
        }
        const ensuredParent =
          verifiedParent ??
          (yield* verifyManagedDirectoryPath({
            fs,
            path,
            platform: input.platform,
            rootDirectory: input.profileDirectory,
            segments: parentSegments,
            createMissing: true,
          }));
        if (ensuredParent === undefined) {
          return yield* authSupportError(
            `Could not verify Antigravity profile parent directory for '${key}'.`,
          );
        }
        yield* writeManagedFileAtomically({
          fs,
          path,
          platform: input.platform,
          filePath: link,
          parentRealPath: ensuredParent.realPath,
          contents: source,
        });
        copies[key] = source;
      }).pipe(
        Effect.catchIf(
          (error): error is PlatformError.PlatformError =>
            error._tag !== "AcpTransportError" && input.strictManagedProfile !== true,
          (error) =>
            Effect.logWarning("Antigravity user configuration is not copied into the profile.", {
              link,
              target,
              error,
            }),
        ),
        Effect.mapError((error) =>
          error._tag === "AcpTransportError"
            ? error
            : authSupportError(
                `Antigravity user configuration '${key}' could not be written safely.`,
                error,
              ),
        ),
      );
    }
    yield* writeManagedFileAtomically({
      fs,
      path,
      platform: input.platform,
      filePath: manifestPath,
      parentRealPath: input.profileRealPath,
      contents: encodeRuleCopies(copies),
    }).pipe(
      Effect.catchIf(
        (error): error is PlatformError.PlatformError =>
          error._tag !== "AcpTransportError" && input.strictManagedProfile !== true,
        (error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
      ),
      Effect.mapError((error) =>
        error._tag === "AcpTransportError"
          ? error
          : authSupportError("Antigravity rule copy record could not be written safely.", error),
      ),
    );
  },
);

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
  readonly excludeUserMcpConfig?: boolean;
  readonly strictManagedProfile?: boolean;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(
      platform,
      input.baseEnv ?? process.env,
      yield* HostProcess.HomeDirectory,
    );
  const runtimeExecutablePath =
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
  const helperExecutable =
    platform === "win32" ? runtimeExecutablePath.replaceAll("\\", "/") : runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(platform === "win32" ? ";" : ":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The T3 runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.baseEnv ?? process.env);
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
  };
  const environment = antigravityEnvironment(profile, input.baseEnv ?? process.env, auth);
  yield* Effect.gen(function* () {
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          helperExecutable,
          ["-e", browserHelperSource, "--", browserPreflightUrl],
          { env: environment, extendEnv: false, shell: false },
        ),
      )
      .pipe(
        Effect.mapError((cause) => {
          if (!isHelperResourceFailure(cause.cause)) return cause;
          return authSupportError(
            ANTIGRAVITY_HELPER_RESOURCE_MESSAGE,
            new AntigravityHelperResourceError({ code: cause.cause.code, cause }),
          );
        }),
      );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (
      Number(exitCode) !== 0 ||
      stdout.bytes !== 0 ||
      stdout.truncated ||
      stderr.truncated ||
      stderr.text !== `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"\n`
    ) {
      return yield* authSupportError("Antigravity browser suppression could not be verified.");
    }
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
    }),
    Effect.mapError((error) =>
      error._tag === "AcpTransportError"
        ? error
        : authSupportError("Antigravity browser suppression could not be verified.", error),
    ),
  );

  const verifiedProfileRoot = yield* verifyManagedDirectoryPath({
    fs,
    path,
    platform,
    rootDirectory: geminiHome,
    segments: [],
    createMissing: true,
    mode: 0o700,
  });
  if (verifiedProfileRoot === undefined) {
    return yield* authSupportError("The Antigravity profile directory could not be verified.");
  }
  const verifiedAcpDir = yield* verifyManagedDirectoryPath({
    fs,
    path,
    platform,
    rootDirectory: geminiHome,
    segments: ["antigravity-acp"],
    createMissing: true,
    mode: 0o700,
  });
  if (verifiedAcpDir === undefined) {
    return yield* authSupportError("The Antigravity ACP directory could not be verified.");
  }
  if (platform !== "win32") {
    for (const directory of [verifiedProfileRoot.path, verifiedAcpDir.path]) {
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("The Antigravity profile directory permissions could not be set."),
          ),
        );
    }
  }
  yield* writeManagedFileAtomically({
    fs,
    path,
    platform,
    filePath: path.join(verifiedAcpDir.path, "settings.json"),
    parentRealPath: verifiedAcpDir.realPath,
    contents: antigravityProfileSettings(auth),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "AcpTransportError"
        ? error
        : authSupportError("The Antigravity profile settings could not be written.", error),
    ),
  );
  const skillsSync = yield* syncAntigravityUserSkillsConfig({
    profileDirectory: verifiedProfileRoot.path,
    profileRealPath: verifiedProfileRoot.realPath,
    userHome,
    platform,
    ...(input.strictManagedProfile === true ? { strictManagedProfile: true } : {}),
  });
  yield* linkAntigravityUserConfig({
    profileDirectory: verifiedProfileRoot.path,
    profileRealPath: verifiedProfileRoot.realPath,
    userHome,
    platform,
    linkSkillDirectories: skillsSync !== "synced",
    ...(input.excludeUserMcpConfig === true ? { excludeUserMcpConfig: true } : {}),
    ...(input.strictManagedProfile === true ? { strictManagedProfile: true } : {}),
  });
  if (platform === "win32") {
    yield* copyAntigravityUserConfigFiles({
      profileDirectory: verifiedProfileRoot.path,
      profileRealPath: verifiedProfileRoot.realPath,
      userHome,
      platform,
      clearLegacySkillsCopy: skillsSync !== "failed",
      ...(input.excludeUserMcpConfig === true ? { excludeUserMcpConfig: true } : {}),
      ...(input.strictManagedProfile === true ? { strictManagedProfile: true } : {}),
    });
  }
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly logFile?: string | undefined;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
      ...(input.logFile === undefined ? [] : ["--log-file", input.logFile]),
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv ?? process.env,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
    ),
    extendEnv: false,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleLine = Effect.fn("antigravityAuthSupport.handleStdoutLine")(function* (
    line: Uint8Array,
  ) {
    if (!authPrefixBytes.every((byte, index) => line[index] === byte)) return [line];
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    const request = yield* parseAntigravityAuthorizationUrl(
      message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length),
    );
    if (!input.onAuthorizationUrl) {
      return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
    }
    yield* input.onAuthorizationUrl(request.authorizationUrl);
    return [];
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const finishLine = () => {
        const line = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          Effect.fn("antigravityAuthSupport.splitStdoutLines")(function* (chunk: Uint8Array) {
            const lines: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.subarray(offset, end);
              if (pendingBytes + part.byteLength > maxStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              if (newline !== -1) lines.push(finishLine());
              offset = end;
            }
            return lines;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => (pendingBytes > 0 ? Stream.succeed(finishLine()) : Stream.empty)),
        ),
        Stream.mapEffect(handleLine),
        Stream.flatMap(Stream.fromIterable),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}
