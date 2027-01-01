import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  FileTransferInput,
  FileTransferManifest,
  FileTransferReceiveInput,
  FileTransferResult,
  FileTransferSourceInput,
} from "@t3tools/contracts/fileTransfer";
import { redactingEveryUrlParam } from "@t3tools/shared/httpObservability";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as FileTransfer from "../assets/transfer/FileTransfer.ts";
import { FileTransferError, safeRelativePath } from "../assets/transfer/TransferPath.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as PeerLinks from "./PeerLinks.ts";

const PREFIX = "/api/peer-link/file-transfer";
const TTL = Duration.minutes(30);
const decodeDescriptor = Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor);
const decodeManifest = Schema.decodeUnknownEffect(FileTransferManifest);
const decodeResult = Schema.decodeUnknownEffect(FileTransferResult);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ reason: FileTransferError.fields.reason }),
);
const decodeEmpty = Schema.decodeUnknownEffect(Schema.Struct({}));

type Grant = { readonly access: AuthMcpClientAccess; readonly owner: string };

export class PeerFileTransfer extends Context.Service<
  PeerFileTransfer,
  {
    readonly prepare: (
      input: FileTransferSourceInput,
      grant: Grant,
    ) => Effect.Effect<FileTransferManifest, FileTransferError>;
    readonly release: (id: string, owner: string) => Effect.Effect<void>;
    readonly download: (id: string, signature: string) => Effect.Effect<string, FileTransferError>;
    readonly receive: (
      input: FileTransferReceiveInput,
      grant: Grant,
    ) => Effect.Effect<FileTransferResult, FileTransferError>;
    readonly transfer: (
      input: FileTransferInput,
    ) => Effect.Effect<FileTransferResult, FileTransferError>;
  }
>()("t3/peer/PeerFileTransfer") {}

const make = Effect.gen(function* () {
  const core = yield* FileTransfer.FileTransfer;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const known = yield* KnownWorkspaces.KnownWorkspaces;
  const signer = yield* AssetSigner.AssetSigner;
  const isForbidden = yield* makeIsServerInternalPath;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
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
  const exports = new Map<
    string,
    { scope: Scope.Closeable; owner: string; expiresAt: number; path?: string }
  >();

  const authorize = (grant: Grant) =>
    grant.access !== "full-access" ||
    (settings.managedPolicy?.limits?.maxRuntimeMode !== undefined &&
      settings.managedPolicy.limits.maxRuntimeMode !== "full-access") ||
    links.disabled !== undefined
      ? Effect.fail(new FileTransferError({ reason: "access" }))
      : Effect.void;

  const location = Effect.fn("PeerFileTransfer.location")(
    function* (input: string, receiving: boolean) {
      // Reject traversal before normalization, including Windows separators on a Linux peer.
      if (!path.isAbsolute(input) || isNetworkPath(input) || input.split(/[\\/]/).includes("..")) {
        return yield* new FileTransferError({ reason: "path" });
      }
      const target = path.normalize(input);
      if (receiving && (yield* isForbidden(target)))
        return yield* new FileTransferError({ reason: "path" });
      let root = path.dirname(target);
      while (!(yield* fs.exists(root))) {
        const parent = path.dirname(root);
        if (parent === root) return yield* new FileTransferError({ reason: "path" });
        root = parent;
      }
      // Do not turn an ancestor symlink into a new authorized root.
      for (let ancestor = root; ; ancestor = path.dirname(ancestor)) {
        if ((yield* fs.lstat(ancestor)).type !== "Directory")
          return yield* new FileTransferError({ reason: "path" });
        if (ancestor === path.dirname(ancestor)) break;
      }
      if (receiving)
        yield* known.assertContains(root).pipe(Effect.mapError(FileTransferError.at("path")));
      const relativePath = path.relative(root, target).split(path.sep).join("/");
      if (!safeRelativePath(relativePath)) return yield* new FileTransferError({ reason: "path" });
      return { access: "full-access" as const, root, relativePath };
    },
    Effect.mapError(FileTransferError.at("path")),
  );

  const release = Effect.fn("PeerFileTransfer.release")(function* (id: string, owner: string) {
    const entry = exports.get(id);
    if (entry === undefined || entry.owner !== owner) return;
    exports.delete(id);
    yield* Scope.close(entry.scope, Exit.void);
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
        if (exports.size >= 16) {
          yield* Scope.close(scope, Exit.void);
          return yield* new FileTransferError({ reason: "limit" });
        }
        const entry: { scope: Scope.Closeable; owner: string; expiresAt: number; path?: string } = {
          scope,
          owner: grant.owner,
          expiresAt: Number.POSITIVE_INFINITY,
        };
        exports.set(id, entry);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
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
    if (!valid || entry?.path === undefined || entry.expiresAt <= (yield* Clock.currentTimeMillis))
      return yield* new FileTransferError({ reason: "access" });
    return entry.path;
  });

  const receive = Effect.fn("PeerFileTransfer.receive")(
    function* (input: FileTransferReceiveInput, grant: Grant) {
      yield* authorize(grant);
      const destination = yield* location(input.destinationPath, true);
      let verified: string | undefined;
      for (const candidate of input.origins) {
        const origin = yield* Effect.try({
          try: () => new URL(candidate),
          catch: FileTransferError.at("path"),
        });
        if (
          !/^https?:$/.test(origin.protocol) ||
          origin.username ||
          origin.password ||
          origin.search ||
          origin.hash ||
          origin.pathname !== "/"
        ) {
          return yield* new FileTransferError({ reason: "path" });
        }
        // Never send the download capability before the return route answers as the source.
        const checked = yield* Effect.gen(function* () {
          const probe = yield* http.get(`${origin.origin}/.well-known/t3/environment`);
          if (probe.status !== 200) return false;
          const descriptor = yield* decodeDescriptor(yield* probe.json);
          return (
            descriptor.environmentId === input.environmentId &&
            descriptor.capabilities.nativeFileTransfer === true
          );
        }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(10)), Effect.result);
        if (Result.isSuccess(checked) && checked.success) {
          verified = origin.origin;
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

  const transfer = Effect.fn("PeerFileTransfer.transfer")(
    function* (input: FileTransferInput) {
      const grant = { access: "full-access" as const, owner: "local" };
      yield* authorize(grant);
      const peer = yield* links.resolve(input.environmentId, { wakeIfUnreachable: true }).pipe(
        Effect.mapError(
          (cause) =>
            new FileTransferError({
              reason: cause.reason === "incompatible" ? "version" : "transport",
              cause,
            }),
        ),
      );
      if (peer.link.access !== "full-access")
        return yield* new FileTransferError({ reason: "access" });
      if (peer.capabilities.nativeFileTransfer !== true)
        return yield* new FileTransferError({ reason: "version" });
      const post = Effect.fn("PeerFileTransfer.post")(function* <A>(
        route: string,
        payload: unknown,
        decode: (value: unknown) => Effect.Effect<A, Schema.SchemaError>,
      ) {
        const request = yield* HttpClientRequest.post(
          new URL(`${PREFIX}/${route}`, peer.url).href,
        ).pipe(
          HttpClientRequest.bearerToken(peer.token),
          HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          HttpClientRequest.bodyJson(payload),
        );
        const response = yield* http.execute(request);
        if (response.status === 404) return yield* new FileTransferError({ reason: "version" });
        if (response.status === 401 || response.status === 403)
          return yield* new FileTransferError({ reason: "access" });
        if (response.status !== 200) {
          const refusal = decodeRefusal(yield* response.json);
          return yield* new FileTransferError({
            reason: refusal._tag === "Some" ? refusal.value.reason : "transport",
          });
        }
        return yield* decode(yield* response.json);
      });
      if (input.direction === "pull") {
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const source = yield* restore(
              post(
                "prepare",
                { path: input.sourcePath, ...(input.archive ? { archive: input.archive } : {}) },
                decodeManifest,
              ),
            );
            return yield* restore(
              receive(
                {
                  destinationPath: input.destinationPath,
                  source,
                  origins: [peer.url],
                  environmentId: input.environmentId,
                },
                grant,
              ),
            ).pipe(
              Effect.ensuring(
                post("release", { id: source.id }, decodeEmpty).pipe(
                  Effect.timeout(Duration.seconds(10)),
                  Effect.ignore,
                ),
              ),
            );
          }),
        );
      }
      const direct = endpoints._tag === "Some" ? yield* endpoints.value.resolveAvailable() : [];
      const state =
        cloud._tag === "Some" ? yield* cloud.value.linkState().pipe(Effect.option) : cloud;
      const origins = [
        ...(state._tag === "Some" && state.value.tunnelHostname
          ? [`https://${state.value.tunnelHostname}`]
          : []),
        ...direct.map((endpoint) => endpoint.httpBaseUrl),
      ];
      if (origins.length === 0) return yield* new FileTransferError({ reason: "return_route" });
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const source = yield* restore(
            prepare(
              { path: input.sourcePath, ...(input.archive ? { archive: input.archive } : {}) },
              grant,
            ),
          );
          // Retry only route discovery, never a receive whose outcome may already have committed.
          return yield* restore(
            post(
              "receive",
              {
                destinationPath: input.destinationPath,
                source,
                origins: origins.slice(0, 8),
                environmentId: yield* environment.getEnvironmentId,
              },
              decodeResult,
            ),
          ).pipe(Effect.ensuring(release(source.id, grant.owner)));
        }),
      );
    },
    Effect.scoped,
    Effect.timeout(TTL),
    Effect.mapError(FileTransferError.at("transport")),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  yield* Effect.gen(function* () {
    yield* Effect.sleep(Duration.minutes(1));
    const now = yield* Clock.currentTimeMillis;
    for (const [id, entry] of exports) {
      if (entry.expiresAt <= now) yield* release(id, entry.owner);
    }
  }).pipe(Effect.forever, Effect.forkIn(lifetime));
  return PeerFileTransfer.of({ prepare, release, download, receive, transfer });
});

export const layer = Layer.effect(PeerFileTransfer, make).pipe(Layer.provide(FileTransfer.layer));
