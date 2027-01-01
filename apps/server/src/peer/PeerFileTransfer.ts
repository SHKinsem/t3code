import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  FileTransferInput,
  FileTransferJobAccepted,
  FileTransferJobStatus,
  FileTransferManifest,
  FileTransferReceiveInput,
  FileTransferResult,
  FileTransferSourceInput,
} from "@t3tools/contracts/fileTransfer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { redactingEveryUrlParam } from "@t3tools/shared/httpObservability";
import { isNetworkPath, isWindowsDrivePath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as FileTransfer from "../assets/transfer/FileTransfer.ts";
import {
  FileTransferError,
  makeResolver,
  safeRelativePath,
} from "../assets/transfer/TransferPath.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PEER_FILE_TRANSFER_HTTP_PREFIX } from "../httpCors.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as PeerLinks from "./PeerLinks.ts";

const PREFIX = PEER_FILE_TRANSFER_HTTP_PREFIX;
const TTL = Duration.minutes(30);
const JOB_RETENTION_TTL = Duration.minutes(5);
const MAX_EXPORTS = 16;
const MAX_JOBS = 16;
const CONTROL_REQUEST_TIMEOUT = Duration.seconds(30);
const POLL_REQUEST_TIMEOUT = Duration.seconds(15);
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

const decodeDescriptor = Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor);
const decodeManifest = Schema.decodeUnknownEffect(FileTransferManifest);
const decodeResult = Schema.decodeUnknownEffect(FileTransferResult);
const decodeAccepted = Schema.decodeUnknownEffect(FileTransferJobAccepted);
const decodeJobStatus = Schema.decodeUnknownEffect(FileTransferJobStatus);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ reason: FileTransferError.fields.reason }),
);

/** Interval between async transfer job status polls; tests may override it. */
export const JobPollSchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/PeerFileTransfer/JobPollSchedule",
  { defaultValue: () => Schedule.spaced(Duration.seconds(2)) },
);

export type Grant = {
  readonly access: AuthMcpClientAccess;
  readonly owner: string;
  /** True when the incoming request arrived over HTTPS; forbids falling back to plain HTTP. */
  readonly requireHttps?: boolean | undefined;
};

export interface DownloadTarget {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
}

interface ExportEntry {
  readonly scope: Scope.Closeable;
  readonly owner: string;
  expiresAt: number;
  path?: string;
  device?: string;
  inode?: string;
  activeDownloads: number;
  releasing: boolean;
  closed: boolean;
}

interface TransferJob {
  readonly id: string;
  readonly kind: "prepare" | "receive";
  readonly owner: string;
  readonly scope: Scope.Closeable;
  fiber?: Fiber.Fiber<void>;
  status: FileTransferJobStatus;
  expiresAt: number;
}

export class PeerFileTransfer extends Context.Service<
  PeerFileTransfer,
  {
    readonly prepare: (
      input: FileTransferSourceInput,
      grant: Grant,
    ) => Effect.Effect<FileTransferManifest, FileTransferError>;
    readonly startPrepare: (
      input: FileTransferSourceInput,
      grant: Grant,
    ) => Effect.Effect<FileTransferJobAccepted, FileTransferError>;
    readonly release: (id: string, owner: string) => Effect.Effect<void>;
    readonly download: (
      id: string,
      signature: string,
    ) => Effect.Effect<DownloadTarget, FileTransferError, Scope.Scope>;
    readonly receive: (
      input: FileTransferReceiveInput,
      grant: Grant,
    ) => Effect.Effect<FileTransferResult, FileTransferError>;
    readonly startReceive: (
      input: FileTransferReceiveInput,
      grant: Grant,
    ) => Effect.Effect<FileTransferJobAccepted, FileTransferError>;
    readonly jobStatus: (
      transferId: string,
      owner: string,
    ) => Effect.Effect<FileTransferJobStatus, FileTransferError>;
    readonly cancelJob: (transferId: string, owner: string) => Effect.Effect<void>;
    readonly transfer: <E = never, R = never>(
      input: FileTransferInput,
      options?: {
        readonly afterResolve?: Effect.Effect<unknown, E, R>;
      },
    ) => Effect.Effect<FileTransferResult, FileTransferError | E, R>;
  }
>()("t3/peer/PeerFileTransfer") {}

const make = Effect.gen(function* () {
  const core = yield* FileTransfer.FileTransfer;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvePath = yield* makeResolver;
  const known = yield* KnownWorkspaces.KnownWorkspaces;
  const signer = yield* AssetSigner.AssetSigner;
  const isForbidden = yield* makeIsServerInternalPath;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
  const isOwnLoopback = yield* PeerLinks.LoopbackHost;
  const defaultPollSchedule = yield* JobPollSchedule;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const endpoints = yield* Effect.serviceOption(DirectEndpoints.DirectEndpoints);
  const cloud = yield* Effect.serviceOption(CloudLink.CloudLink);
  const lifetime = yield* Effect.scope;
  const client = yield* HttpClient.HttpClient;
  // A transfer URL is a short-lived capability. Never follow a redirect carrying it or a link token.
  const http = HttpClient.mapRequest(
    client,
    HttpClientRequest.setHeader("accept-encoding", "identity"),
  );
  const exports = new Map<string, ExportEntry>();
  const jobs = new Map<string, TransferJob>();

  const authorize = (grant: Grant) =>
    grant.access !== "full-access" ||
    (settings.managedPolicy?.limits?.maxRuntimeMode !== undefined &&
      settings.managedPolicy.limits.maxRuntimeMode !== "full-access") ||
    links.disabled !== undefined
      ? Effect.fail(new FileTransferError({ reason: "access" }))
      : Effect.void;

  const location = Effect.fn("PeerFileTransfer.location")(
    function* (input: string, receiving: boolean) {
      const platform = yield* HostProcess.Platform;
      // Reject traversal before normalization, including Windows separators on a Linux peer,
      // and require a drive letter on Windows (rejecting driveless `\foo`).
      if (
        !path.isAbsolute(input) ||
        (platform === "win32" && !isWindowsDrivePath(input)) ||
        isNetworkPath(input) ||
        input.split(/[\\/]/).includes("..")
      ) {
        return yield* new FileTransferError({ reason: "path" });
      }
      const normalized = path.normalize(input);
      const parsedRoot = path.parse(normalized).root;
      const target =
        normalized.length > parsedRoot.length ? normalized.replace(/[\\/]+$/, "") : normalized;
      if (receiving && (yield* isForbidden(target))) {
        return yield* new FileTransferError({ reason: "path" });
      }
      if (!receiving) {
        const parent = path.dirname(target);
        if (parent === target) return yield* new FileTransferError({ reason: "path" });
        // Source resolves symlinked ancestors above target (macOS /tmp /var, Windows Junctions,
        // linked data disks) and checks only target itself and the archived subtree for symlinks.
        const realParent = yield* fs.realPath(parent);
        const relativePath = path.basename(target);
        if (!safeRelativePath(relativePath)) {
          return yield* new FileTransferError({ reason: "path" });
        }
        return { access: "full-access" as const, root: realParent, relativePath };
      }
      let existing = path.dirname(target);
      while (!(yield* fs.exists(existing))) {
        const parent = path.dirname(existing);
        if (parent === existing) return yield* new FileTransferError({ reason: "path" });
        existing = parent;
      }
      const realExisting = yield* fs.realPath(existing);
      if (Option.isNone(yield* known.findRoot(realExisting))) {
        return yield* new FileTransferError({ reason: "path" });
      }
      // Walk up to the outermost ancestor inside a registered workspace so symlinks anywhere
      // *below* that workspace root remain inside relativePath and are rejected by makeResolver.
      let anchor = existing;
      let realAnchor = realExisting;
      for (let parent = path.dirname(anchor); parent !== anchor; parent = path.dirname(parent)) {
        const realParent = yield* fs.realPath(parent).pipe(Effect.option);
        if (Option.isNone(realParent)) break;
        if (Option.isNone(yield* known.findRoot(realParent.value))) break;
        anchor = parent;
        realAnchor = realParent.value;
      }
      const relativePath = path.relative(anchor, target).split(path.sep).join("/");
      if (!safeRelativePath(relativePath)) {
        return yield* new FileTransferError({ reason: "path" });
      }
      const canonicalTarget = path.join(realAnchor, ...relativePath.split("/"));
      if (yield* isForbidden(canonicalTarget)) {
        return yield* new FileTransferError({ reason: "path" });
      }
      return { access: "full-access" as const, root: realAnchor, relativePath };
    },
    Effect.mapError(FileTransferError.at("path")),
  );

  const parseValidOrigin = Effect.fn("PeerFileTransfer.parseValidOrigin")(function* (
    candidate: string,
    allowOwnLoopback: boolean,
  ) {
    const parsed = URL.parse(candidate);
    if (
      parsed === null ||
      !/^https?:$/.test(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== "/"
    ) {
      return yield* new FileTransferError({ reason: "path" });
    }
    const origin = yield* PeerLinks.peerOrigin(candidate).pipe(
      Effect.mapError(FileTransferError.at("path")),
    );
    if (!allowOwnLoopback && isOwnLoopback(parsed.hostname)) {
      return yield* new FileTransferError({ reason: "path" });
    }
    return origin;
  });

  const validateOrigins = Effect.fn("PeerFileTransfer.validateOrigins")(function* (
    origins: ReadonlyArray<string>,
    requireHttps: boolean,
    allowOwnLoopback = false,
  ) {
    const valid = yield* Effect.forEach(origins, (candidate) =>
      parseValidOrigin(candidate, allowOwnLoopback),
    );
    const unique = [...new Set(valid)];
    // Never downgrade to plain http when the calling link is HTTPS or any HTTPS origin is offered.
    if (requireHttps || unique.some((origin) => origin.startsWith("https://"))) {
      const httpsOnly = unique.filter((origin) => origin.startsWith("https://"));
      if (httpsOnly.length === 0) {
        return yield* new FileTransferError({ reason: "return_route" });
      }
      return httpsOnly;
    }
    const preferred = PeerLinks.preferEncrypted(unique);
    if (preferred.length === 0) {
      return yield* new FileTransferError({ reason: "return_route" });
    }
    return preferred;
  });

  const selectPushOrigins = Effect.fn("PeerFileTransfer.selectPushOrigins")(function* (
    rawOrigins: ReadonlyArray<string>,
    requireHttps: boolean,
  ) {
    const filtered: string[] = [];
    for (const candidate of rawOrigins) {
      // Skip non-peer-linkable addresses (e.g. Tailscale 100.64.0.0/10 CGNAT or own loopback)
      // instead of sending them to the receiver to reject the entire push batch.
      const origin = yield* parseValidOrigin(candidate, false).pipe(Effect.option);
      if (Option.isSome(origin)) {
        filtered.push(origin.value);
      }
    }
    const unique = [
      ...new Set([
        ...filtered.filter((origin) => origin.startsWith("https://")),
        ...filtered.filter((origin) => !origin.startsWith("https://")),
      ]),
    ];
    // When calling over HTTPS or any HTTPS return origin exists, never send plain http:// on the wire.
    const selected =
      requireHttps || unique.some((origin) => origin.startsWith("https://"))
        ? unique.filter((origin) => origin.startsWith("https://"))
        : PeerLinks.preferEncrypted(unique);
    if (selected.length === 0) {
      return yield* new FileTransferError({ reason: "return_route" });
    }
    return selected;
  });

  const closeExportScope = (id: string, entry: ExportEntry) =>
    Effect.suspend(() => {
      if (entry.closed) return Effect.void;
      entry.closed = true;
      exports.delete(id);
      return Scope.close(entry.scope, Exit.void);
    });

  const release = Effect.fn("PeerFileTransfer.release")(function* (id: string, owner: string) {
    const entry = exports.get(id);
    if (entry === undefined || entry.owner !== owner) return;
    entry.releasing = true;
    // Wait until in-flight download handles close before deleting temp archives (Windows lock safety).
    if (entry.activeDownloads === 0) {
      yield* closeExportScope(id, entry);
    }
  });

  const prepare = Effect.fn("PeerFileTransfer.prepare")(function* (
    input: FileTransferSourceInput,
    grant: Grant,
  ) {
    yield* authorize(grant);
    const source = yield* location(input.path, false);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const id = yield* random.uuidV4();
        const scope = yield* Scope.fork(lifetime, "sequential");
        if (exports.size >= MAX_EXPORTS) {
          yield* Scope.close(scope, Exit.void);
          return yield* new FileTransferError({ reason: "limit" });
        }
        const entry: ExportEntry = {
          scope,
          owner: grant.owner,
          expiresAt: Number.POSITIVE_INFINITY,
          activeDownloads: 0,
          releasing: false,
          closed: false,
        };
        exports.set(id, entry);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            entry.closed = true;
            exports.delete(id);
          }),
        ).pipe(Scope.provide(scope));
        return yield* restore(
          Effect.gen(function* () {
            const prepared = yield* core
              .prepare({
                ...source,
                isForbidden,
                ...(input.archive ? { archive: input.archive } : {}),
              })
              .pipe(Scope.provide(scope));
            entry.path = prepared.path;
            entry.device = prepared.device;
            entry.inode = prepared.inode;
            const signature = yield* signer
              .sign(`file-transfer:${id}`)
              .pipe(Effect.mapError(FileTransferError.at("read")));
            entry.expiresAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(TTL);
            return {
              id,
              relativeUrl: `${PREFIX}/download/${id}?token=${signature}`,
              bytes: prepared.bytes,
              sha256: prepared.sha256,
              ...(prepared.archive ? { archive: prepared.archive } : {}),
            };
          }),
        ).pipe(Effect.onError(() => release(id, grant.owner)));
      }),
    );
  });

  const download = Effect.fn("PeerFileTransfer.download")(function* (
    id: string,
    signature: string,
  ) {
    const valid = yield* signer
      .verify(`file-transfer:${id}`, signature)
      .pipe(Effect.mapError(FileTransferError.at("access")));
    const entry = exports.get(id);
    if (
      !valid ||
      entry === undefined ||
      entry.releasing ||
      entry.closed ||
      entry.path === undefined ||
      entry.device === undefined ||
      entry.inode === undefined ||
      entry.expiresAt <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* new FileTransferError({ reason: "access" });
    }
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        entry.activeDownloads += 1;
        return {
          path: entry.path!,
          device: entry.device!,
          inode: entry.inode!,
        } satisfies DownloadTarget;
      }),
      () =>
        Effect.suspend(() => {
          entry.activeDownloads -= 1;
          return entry.releasing && entry.activeDownloads === 0
            ? closeExportScope(id, entry)
            : Effect.void;
        }),
    );
  });

  const receiveValidated = Effect.fn("PeerFileTransfer.receiveValidated")(
    function* (
      input: FileTransferReceiveInput,
      destination: {
        readonly access: "full-access";
        readonly root: string;
        readonly relativePath: string;
      },
      candidates: ReadonlyArray<string>,
    ) {
      let verified: string | undefined;
      for (const candidate of candidates) {
        // Never send the download capability before the return route answers as the source.
        const checked = yield* Effect.gen(function* () {
          const probe = yield* http.get(`${candidate}/.well-known/t3/environment`);
          if (probe.status !== 200) return false;
          const descriptor = yield* decodeDescriptor(yield* probe.json);
          return (
            descriptor.environmentId === input.environmentId &&
            descriptor.capabilities.nativeFileTransfer === true
          );
        }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(10)), Effect.result);
        if (Result.isSuccess(checked) && checked.success) {
          verified = candidate;
          break;
        }
      }
      if (verified === undefined) return yield* new FileTransferError({ reason: "return_route" });
      const url = new URL(input.source.relativeUrl, verified).href;
      yield* core.receive({
        ...destination,
        source: input.source,
        readRange: (range) =>
          http
            .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("range", range)))
            .pipe(
              Effect.map((response) => ({
                status: response.status,
                headers: response.headers,
                stream: response.stream.pipe(Stream.timeout(Duration.seconds(60))),
              })),
              Effect.timeout(Duration.seconds(60)),
              redactingEveryUrlParam,
            ),
      });
      return {
        destinationPath: input.destinationPath,
        bytes: input.source.bytes,
        sha256: input.source.sha256,
      };
    },
    Effect.scoped,
    Effect.mapError(FileTransferError.at("transport")),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  const receive = Effect.fn("PeerFileTransfer.receive")(function* (
    input: FileTransferReceiveInput,
    grant: Grant,
  ) {
    yield* authorize(grant);
    const destination = yield* location(input.destinationPath, true);
    const candidates = yield* validateOrigins(input.origins, grant.requireHttps === true);
    return yield* receiveValidated(input, destination, candidates);
  });

  const runningJobCount = () => {
    let count = 0;
    for (const job of jobs.values()) {
      if (job.status._tag === "running") count += 1;
    }
    return count;
  };

  const spawnJob = Effect.fn("PeerFileTransfer.spawnJob")(function* <A>(
    kind: "prepare" | "receive",
    owner: string,
    run: Effect.Effect<A, FileTransferError>,
    onSuccess: (transferId: string, value: A) => FileTransferJobStatus,
    onAbandoned?: (value: A) => Effect.Effect<void>,
  ) {
    if (runningJobCount() >= MAX_JOBS) {
      return yield* new FileTransferError({ reason: "limit" });
    }
    return yield* Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        const transferId = yield* random.uuidV4();
        const scope = yield* Scope.fork(lifetime, "sequential");
        const now = yield* Clock.currentTimeMillis;
        const job: TransferJob = {
          id: transferId,
          kind,
          owner,
          scope,
          status: { _tag: "running", transferId },
          expiresAt: now + Duration.toMillis(TTL),
        };
        jobs.set(transferId, job);
        const fiber = yield* Effect.uninterruptibleMask((restore) =>
          restore(run).pipe(
            Effect.result,
            Effect.flatMap((outcome) =>
              Effect.gen(function* () {
                const finishedAt = yield* Clock.currentTimeMillis;
                if (jobs.get(transferId) !== job) {
                  // Job was cancelled/removed while finishing; release any prepared export immediately.
                  if (Result.isSuccess(outcome) && onAbandoned !== undefined) {
                    yield* onAbandoned(outcome.success);
                  }
                  return;
                }
                job.status = Result.isSuccess(outcome)
                  ? onSuccess(transferId, outcome.success)
                  : {
                      _tag: "failed",
                      transferId,
                      reason: outcome.failure.reason,
                      message: outcome.failure.message,
                    };
                job.expiresAt = finishedAt + Duration.toMillis(JOB_RETENTION_TTL);
              }),
            ),
          ),
        ).pipe(Effect.forkIn(scope));
        job.fiber = fiber;
        return { transferId } satisfies FileTransferJobAccepted;
      }),
    );
  });

  const startPrepare = Effect.fn("PeerFileTransfer.startPrepare")(function* (
    input: FileTransferSourceInput,
    grant: Grant,
  ) {
    yield* authorize(grant);
    const source = yield* location(input.path, false);
    // Validate target existence/type/forbidden synchronously before accepting 202.
    const { target } = yield* resolvePath(source, input.archive ? "directory" : "file");
    if (yield* isForbidden(target)) {
      return yield* new FileTransferError({ reason: "path" });
    }
    if (exports.size >= MAX_EXPORTS) {
      return yield* new FileTransferError({ reason: "limit" });
    }
    return yield* spawnJob(
      "prepare",
      grant.owner,
      prepare(input, grant),
      (transferId, manifest) => ({ _tag: "prepared", transferId, manifest }),
      (manifest) => release(manifest.id, grant.owner),
    );
  });

  const startReceive = Effect.fn("PeerFileTransfer.startReceive")(function* (
    input: FileTransferReceiveInput,
    grant: Grant,
  ) {
    yield* authorize(grant);
    const destination = yield* location(input.destinationPath, true);
    // Validate destination path and return origins synchronously before accepting 202.
    yield* resolvePath(destination, input.source.archive ? "receiveDirectory" : "receiveFile");
    const candidates = yield* validateOrigins(input.origins, grant.requireHttps === true);
    return yield* spawnJob(
      "receive",
      grant.owner,
      receiveValidated(input, destination, candidates),
      (transferId, result) => ({ _tag: "received", transferId, result }),
    );
  });

  const jobStatus = Effect.fn("PeerFileTransfer.jobStatus")(function* (
    transferId: string,
    owner: string,
  ) {
    const job = jobs.get(transferId);
    if (
      job === undefined ||
      job.owner !== owner ||
      job.expiresAt <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* new FileTransferError({ reason: "path" });
    }
    return job.status;
  });

  const cancelJob = Effect.fn("PeerFileTransfer.cancelJob")(function* (
    transferId: string,
    owner: string,
  ) {
    const job = jobs.get(transferId);
    if (job === undefined || job.owner !== owner) return;
    jobs.delete(transferId);
    if (job.fiber !== undefined) {
      yield* Fiber.interrupt(job.fiber);
    }
    if (job.status._tag === "prepared") {
      yield* release(job.status.manifest.id, owner);
    }
    yield* Scope.close(job.scope, Exit.void);
  });

  const expireJob = Effect.fn("PeerFileTransfer.expireJob")(function* (job: TransferJob) {
    if (jobs.get(job.id) !== job) return;
    const wasRunning = job.status._tag === "running";
    jobs.delete(job.id);
    if (wasRunning) {
      // Only a timed-out running job is interrupted; terminal jobs never release exports here
      // because prepared exports manage their own 30-minute TTL independently in `exports`.
      if (job.fiber !== undefined) {
        yield* Fiber.interrupt(job.fiber);
      }
    }
    yield* Scope.close(job.scope, Exit.void);
  });

  const recordPeerExpiry = (
    peer: PeerLinks.ResolvedPeerLink,
    headers: Readonly<Record<string, string | undefined>>,
  ) =>
    Option.match(
      Option.filter(
        Option.flatMap(
          Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        ),
        (expiresAt) => !DateTime.Equivalence(expiresAt, peer.link.expiresAt),
      ),
      {
        onNone: () => Effect.void,
        onSome: (expiresAt) => links.recordExpiry(peer.link.environmentId, expiresAt),
      },
    );

  const executeTransfer = Effect.fn("PeerFileTransfer.executeTransfer")(
    function* (input: FileTransferInput, grant: Grant, peer: PeerLinks.ResolvedPeerLink) {
      if (peer.link.access !== "full-access") {
        return yield* new FileTransferError({ reason: "access" });
      }
      if (peer.capabilities.nativeFileTransfer !== true) {
        return yield* new FileTransferError({ reason: "version" });
      }
      const postRaw = Effect.fn("PeerFileTransfer.postRaw")(function* (
        route: string,
        payload: unknown,
        timeout = CONTROL_REQUEST_TIMEOUT,
      ) {
        const request = yield* HttpClientRequest.post(
          new URL(`${PREFIX}/${route}`, peer.url).href,
        ).pipe(
          HttpClientRequest.bearerToken(peer.token),
          HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          HttpClientRequest.bodyJson(payload),
        );
        const response = yield* http.execute(request).pipe(Effect.timeout(timeout));
        yield* recordPeerExpiry(peer, response.headers);
        if (response.status === 404) return yield* new FileTransferError({ reason: "version" });
        if (response.status === 401 || response.status === 403) {
          return yield* new FileTransferError({ reason: "access" });
        }
        if (response.status !== 200 && response.status !== 202) {
          const refusal = decodeRefusal(
            yield* response.json.pipe(Effect.orElseSucceed(() => undefined)),
          );
          return yield* new FileTransferError({
            reason: refusal._tag === "Some" ? refusal.value.reason : "transport",
          });
        }
        return { status: response.status, body: yield* response.json };
      });

      const cancelRemote = (transferId: string) =>
        postRaw("cancel", { transferId }, Duration.seconds(5)).pipe(Effect.ignore);

      const pollJob = Effect.fn("PeerFileTransfer.pollJob")(function* (transferId: string) {
        let transientFailures = 0;
        const pollOnce = Effect.gen(function* () {
          const request = HttpClientRequest.get(
            new URL(`${PREFIX}/status/${transferId}`, peer.url).href,
          ).pipe(
            HttpClientRequest.bearerToken(peer.token),
            HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          );
          const response = yield* http
            .execute(request)
            .pipe(
              Effect.timeout(POLL_REQUEST_TIMEOUT),
              Effect.mapError(FileTransferError.at("transport")),
            );
          yield* recordPeerExpiry(peer, response.headers);
          if (response.status === 401 || response.status === 403) {
            return yield* new FileTransferError({ reason: "access" });
          }
          if (response.status === 404 || response.status >= 500) {
            return yield* new FileTransferError({ reason: "transport" });
          }
          if (response.status !== 200) {
            const refusal = decodeRefusal(
              yield* response.json.pipe(Effect.orElseSucceed(() => undefined)),
            );
            return yield* new FileTransferError({
              reason: refusal._tag === "Some" ? refusal.value.reason : "transport",
            });
          }
          const status = yield* decodeJobStatus(yield* response.json).pipe(
            Effect.mapError(FileTransferError.at("version")),
          );
          transientFailures = 0;
          return status;
        }).pipe(
          Effect.scoped,
          Effect.catchIf(
            (error) =>
              error.reason === "transport" && ++transientFailures < MAX_CONSECUTIVE_POLL_FAILURES,
            () => Effect.succeed<FileTransferJobStatus>({ _tag: "running", transferId }),
          ),
        );
        return yield* pollOnce.pipe(
          Effect.repeat({
            schedule: defaultPollSchedule,
            while: (status) => status._tag === "running",
          }),
        );
      });

      if (input.direction === "pull") {
        // Validate local destination and verified peer origin before asking the peer to prepare.
        const destination = yield* location(input.destinationPath, true);
        yield* resolvePath(destination, input.archive ? "receiveDirectory" : "receiveFile");
        const candidates = yield* validateOrigins(
          [peer.url],
          peer.url.startsWith("https://"),
          true,
        );
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            let prepareTransferId: string | undefined;
            let prepareTerminal = false;
            const source = yield* restore(
              Effect.gen(function* () {
                const reply = yield* postRaw("prepare", {
                  path: input.sourcePath,
                  ...(input.archive ? { archive: input.archive } : {}),
                });
                if (reply.status === 200) {
                  prepareTerminal = true;
                  return yield* decodeManifest(reply.body);
                }
                const accepted = yield* decodeAccepted(reply.body);
                prepareTransferId = accepted.transferId;
                const finalStatus = yield* pollJob(accepted.transferId);
                prepareTerminal = true;
                if (finalStatus._tag === "prepared") return finalStatus.manifest;
                if (finalStatus._tag === "failed") {
                  return yield* new FileTransferError({ reason: finalStatus.reason });
                }
                return yield* new FileTransferError({ reason: "version" });
              }),
            ).pipe(
              Effect.onInterrupt(() =>
                prepareTransferId === undefined || prepareTerminal
                  ? Effect.void
                  : cancelRemote(prepareTransferId),
              ),
            );
            return yield* restore(
              receiveValidated(
                {
                  destinationPath: input.destinationPath,
                  source,
                  origins: [peer.url],
                  environmentId: input.environmentId,
                },
                destination,
                candidates,
              ),
            ).pipe(
              Effect.ensuring(
                postRaw("release", { id: source.id }, Duration.seconds(10)).pipe(Effect.ignore),
              ),
            );
          }),
        );
      }

      const direct = endpoints._tag === "Some" ? yield* endpoints.value.resolveAvailable() : [];
      const state =
        cloud._tag === "Some" ? yield* cloud.value.linkState().pipe(Effect.option) : cloud;
      const tunnelOrigins =
        state._tag === "Some" &&
        state.value.linked &&
        state.value.linkRevoked !== true &&
        state.value.managedTunnelActive !== false &&
        state.value.tunnelHostname
          ? [`https://${state.value.tunnelHostname}`]
          : [];
      const origins = yield* selectPushOrigins(
        [...tunnelOrigins, ...direct.map((endpoint) => endpoint.httpBaseUrl)],
        peer.url.startsWith("https://"),
      );

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const source = yield* restore(
            prepare(
              { path: input.sourcePath, ...(input.archive ? { archive: input.archive } : {}) },
              grant,
            ),
          );
          let receiveTransferId: string | undefined;
          let receiveAccepted = false;
          let receiveTerminal = false;
          let interrupted = false;
          // Retry only route discovery, never a receive whose outcome may already have committed.
          return yield* restore(
            Effect.gen(function* () {
              const reply = yield* postRaw("receive", {
                destinationPath: input.destinationPath,
                source,
                origins: origins.slice(0, 8),
                environmentId: yield* environment.getEnvironmentId,
              });
              if (reply.status === 200) {
                receiveTerminal = true;
                return yield* decodeResult(reply.body);
              }
              const accepted = yield* decodeAccepted(reply.body);
              receiveTransferId = accepted.transferId;
              receiveAccepted = true;
              const finalStatus = yield* pollJob(accepted.transferId);
              receiveTerminal = true;
              if (finalStatus._tag === "received") return finalStatus.result;
              if (finalStatus._tag === "failed") {
                return yield* new FileTransferError({ reason: finalStatus.reason });
              }
              return yield* new FileTransferError({ reason: "version" });
            }),
          ).pipe(
            Effect.onInterrupt(() => {
              interrupted = true;
              return receiveTransferId === undefined || receiveTerminal
                ? Effect.void
                : cancelRemote(receiveTransferId);
            }),
            Effect.ensuring(
              Effect.suspend(() =>
                receiveTerminal || !receiveAccepted || interrupted
                  ? release(source.id, grant.owner)
                  : Effect.void,
              ),
            ),
          );
        }),
      );
    },
    Effect.scoped,
    Effect.timeout(TTL),
    Effect.mapError(FileTransferError.at("transport")),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  const transfer: PeerFileTransfer["Service"]["transfer"] = Effect.fn("PeerFileTransfer.transfer")(
    function* <E = never, R = never>(
      input: FileTransferInput,
      options?: { readonly afterResolve?: Effect.Effect<unknown, E, R> },
    ) {
      const grant: Grant = { access: "full-access", owner: "local" };
      yield* authorize(grant);
      const peer = yield* links.resolve(input.environmentId, { wakeIfUnreachable: true }).pipe(
        Effect.tapError((cause) =>
          cause.reason === "unreachable"
            ? Effect.void
            : links.recordOutcome(input.environmentId, { error: cause.message }),
        ),
        Effect.mapError(
          (cause) =>
            new FileTransferError({
              reason: cause.reason === "incompatible" ? "version" : "transport",
              cause,
            }),
        ),
      );
      if (options?.afterResolve !== undefined) {
        yield* options.afterResolve;
      }
      return yield* executeTransfer(input, grant, peer).pipe(
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        Effect.tapError((error) =>
          error.reason === "transport"
            ? Effect.void
            : error.reason === "access" || error.reason === "version"
              ? links.recordOutcome(input.environmentId, { error: error.message })
              : links.recordOutcome(input.environmentId, { error: null }),
        ),
      );
    },
  );

  yield* Effect.gen(function* () {
    yield* Effect.sleep(Duration.minutes(1));
    const now = yield* Clock.currentTimeMillis;
    for (const [id, entry] of exports) {
      if (entry.expiresAt <= now) yield* release(id, entry.owner);
    }
    for (const job of jobs.values()) {
      if (job.expiresAt <= now) yield* expireJob(job);
    }
  }).pipe(Effect.forever, Effect.forkIn(lifetime));

  return PeerFileTransfer.of({
    prepare,
    startPrepare,
    release,
    download,
    receive,
    startReceive,
    jobStatus,
    cancelJob,
    transfer,
  });
});

export const layer = Layer.effect(PeerFileTransfer, make).pipe(
  Layer.provideMerge(FileTransfer.layer),
);
