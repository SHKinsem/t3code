import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as FileTransferHandlers from "../mcp/toolkits/fileTransfer/handlers.ts";
import { FileTransferToolkit } from "../mcp/toolkits/fileTransfer/tools.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type EnvironmentCloudLinkStateResult,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import type { FileTransferManifest } from "@t3tools/contracts/fileTransfer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as FileTransfer from "../assets/transfer/FileTransfer.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as PeerFileTransfer from "./PeerFileTransfer.ts";
import * as FileTransferHttp from "./fileTransferHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerEnvironmentAuth } from "./PeerLinks.testkit.ts";

class TransferTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);
const testLoopback = Layer.succeed(PeerLinks.LoopbackHost, (host: string) => host === "localhost");
const fastTransferTiming = Layer.mergeAll(
  Layer.succeed(PeerFileTransfer.JobPollSchedule, Schedule.spaced(Duration.millis(15))),
  Layer.succeed(FileTransfer.RangeRetrySchedule, Schedule.spaced(Duration.millis(10))),
);
const grant = { access: "full-access" as const, owner: "test" };

interface HostOptions {
  readonly workspaceRoot?: string;
  readonly cloudState?: Ref.Ref<EnvironmentCloudLinkStateResult>;
  readonly defaultLoopback?: boolean;
  readonly withCors?: boolean;
  readonly extraDirectEndpoints?: ReadonlyArray<{
    readonly kind: "lan" | "tailnet";
    readonly httpBaseUrl: string;
  }>;
  readonly rewriteOrigin?: {
    readonly from: string;
    readonly to: string;
  };
  readonly publicOrigin?: string;
  readonly captureReceiveOrigins?: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>;
}

const host = Effect.fn("test.fileTransferHost")(function* (id: string, options: HostOptions = {}) {
  const fs = yield* FileSystem.FileSystem;
  const root =
    options.workspaceRoot ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-transfer-" }));
  const descriptor = descriptorOf(id, id, { nativeFileTransfer: true });
  const authContext = yield* Layer.build(layerEnvironmentAuth("t3-transfer-auth-"));
  const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
  const url = yield* Ref.make("");
  const descriptorRef = yield* Ref.make(descriptor);
  const pause = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined);
  const ranges = yield* Queue.unbounded<string>();
  const probes = yield* Ref.make(0);
  const prepareCalls = yield* Ref.make(0);
  const breakOnce = yield* Ref.make(false);
  const redirectDownloadsTo = yield* Ref.make<string | undefined>(undefined);
  const redirectPrepareTo = yield* Ref.make<string | undefined>(undefined);
  const identity = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(descriptor.environmentId),
    getDescriptor: Ref.get(descriptorRef),
  });
  const baseClient = yield* HttpClient.HttpClient;
  const customClientLayer =
    options.rewriteOrigin !== undefined || options.captureReceiveOrigins !== undefined
      ? Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              if (
                options.captureReceiveOrigins !== undefined &&
                request.url.endsWith("/api/peer-link/file-transfer/receive") &&
                request.body._tag === "Uint8Array"
              ) {
                const decoded = JSON.parse(new TextDecoder().decode(request.body.body)) as {
                  origins?: ReadonlyArray<string>;
                };
                if (Array.isArray(decoded.origins)) {
                  yield* Ref.update(options.captureReceiveOrigins, (all) => [
                    ...all,
                    decoded.origins!,
                  ]);
                }
              }
              const nextRequest =
                options.rewriteOrigin !== undefined &&
                request.url.startsWith(options.rewriteOrigin.from)
                  ? HttpClientRequest.setUrl(
                      request,
                      `${options.rewriteOrigin.to}${request.url.slice(options.rewriteOrigin.from.length)}`,
                    )
                  : request;
              return yield* baseClient.execute(nextRequest);
            }),
          ),
        )
      : Layer.empty;
  const loopbackLayer = options.defaultLoopback ? Layer.empty : testLoopback;
  const linksContext = yield* PeerLinks.layer.pipe(
    Layer.provide(customClientLayer),
    Layer.provide(loopbackLayer),
    Layer.provide(Sqlite.layerMemory),
    Layer.provide(identity),
    Layer.provide(Layer.succeedContext(authContext)),
    Layer.build,
  );
  const links = Context.get(linksContext, PeerLinks.PeerLinks);
  const registry = yield* ProjectStore.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(Layer.succeedContext(authContext)),
    Layer.build,
  );
  const projects = Context.get(registry, ProjectStore.ProjectStoreV2);
  let projectSeq = 1;
  const registerWorkspace = (projectId: string, workspaceRoot: string) =>
    projects.apply({
      sequence: projectSeq++,
      eventId: EventId.make(`seed:${id}:${projectId}`),
      aggregateKind: "project",
      aggregateId: ProjectId.make(projectId),
      occurredAt: "2026-12-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: ProjectId.make(projectId),
        title: projectId,
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    });
  yield* registerWorkspace(id, root);
  const known = KnownWorkspaces.layer.pipe(
    Layer.provide(Layer.succeedContext(registry)),
    Layer.provide(
      GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer), Layer.provide(ProcessRunner.layer)),
    ),
    Layer.provide(Layer.succeedContext(authContext)),
  );
  const cloudLayer = options.cloudState
    ? Layer.succeed(CloudLink.CloudLink, {
        linkState: () => Ref.get(options.cloudState!),
      } as unknown as CloudLink.CloudLink["Service"])
    : Layer.empty;
  const resolveDirectEndpoints = () =>
    Ref.get(url).pipe(
      Effect.map((httpBaseUrl) => [
        ...(options.extraDirectEndpoints ?? []),
        { kind: "lan" as const, httpBaseUrl },
      ]),
    );
  // Address discovery is the fixture boundary; auth, links, registry, HTTP and filesystem are real.
  const transferContext = yield* PeerFileTransfer.layer.pipe(
    Layer.provide(customClientLayer),
    Layer.provide(loopbackLayer),
    Layer.provide(fastTransferTiming),
    Layer.provide(cloudLayer),
    Layer.provide(AssetSigner.layer),
    Layer.provide(known),
    Layer.provide(Layer.succeedContext(linksContext)),
    Layer.provide(
      Layer.succeed(DirectEndpoints.DirectEndpoints, {
        resolveAvailable: resolveDirectEndpoints,
        resolve: resolveDirectEndpoints,
        subscribeChanges: Effect.succeed(Stream.never),
      }),
    ),
    Layer.provide(identity),
    Layer.provide(Layer.succeedContext(authContext)),
    Layer.build,
  );
  const transfers = Context.get(transferContext, PeerFileTransfer.PeerFileTransfer);
  const routes = Layer.mergeAll(
    FileTransferHttp.layer,
    HttpApiBuilder.layer(TransferTestApi).pipe(
      Layer.provide(
        McpOAuthHttp.layerWithLinkState(() => Effect.succeed({ linked: false })).pipe(
          Layer.provide(McpOAuth.layer),
        ),
      ),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(identity),
    ),
  ).pipe(
    Layer.provide(options.withCors ? ServerHttp.layerBrowserApiCors : Layer.empty),
    Layer.provide(Layer.succeedContext(transferContext)),
    Layer.provide(Layer.succeedContext(authContext)),
  );
  const intercept = HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.url.startsWith("/.well-known/t3/environment")) {
          yield* Ref.update(probes, (count) => count + 1);
        }
        if (request.url === "/api/peer-link/file-transfer/prepare") {
          yield* Ref.update(prepareCalls, (count) => count + 1);
          const location = yield* Ref.get(redirectPrepareTo);
          if (location !== undefined) {
            return HttpServerResponse.redirect(location, { status: 302 });
          }
        }
        if (request.url.startsWith("/api/peer-link/file-transfer/download/")) {
          const location = yield* Ref.get(redirectDownloadsTo);
          if (location !== undefined) {
            return HttpServerResponse.redirect(location, { status: 302 });
          }
          yield* Queue.offer(ranges, request.headers.range ?? "");
          const waiting = yield* Ref.get(pause);
          if (waiting) yield* Deferred.await(waiting);
          if (yield* Ref.getAndSet(breakOnce, false)) {
            return HttpServerResponse.stream(
              Stream.concat(
                Stream.make(new Uint8Array(1024 ** 2).fill(127)),
                Stream.fail(new Error("fixture disconnect")),
              ),
              {
                status: 206,
                headers: {
                  "content-range": `bytes 0-4194303/${51 * 1024 ** 2}`,
                  "content-length": "4194304",
                },
              },
            );
          }
        }
        if (options.publicOrigin !== undefined) {
          const publicUrl = new URL(options.publicOrigin);
          return yield* effect.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({
                headers: Headers.set(request.headers, "host", publicUrl.host),
                protocol: publicUrl.protocol === "https:" ? "https" : "http",
              }),
            ),
          );
        }
        return yield* effect;
      }),
    { global: true },
  );
  const server = yield* HttpRouter.serve(routes.pipe(Layer.provide(intercept)), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provide(Layer.succeedContext(transferContext)),
    Layer.provide(Layer.succeedContext(authContext)),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.fresh,
    Layer.build,
  );
  const address = Context.get(server, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
  yield* Ref.set(url, `http://127.0.0.1:${address.port}`);
  return {
    root,
    descriptor,
    auth,
    transfers,
    url: yield* Ref.get(url),
    links,
    descriptorRef,
    pause,
    ranges,
    probes,
    prepareCalls,
    breakOnce,
    redirectDownloadsTo,
    redirectPrepareTo,
    registerWorkspace,
  };
});

const connect = Effect.fn("test.connectTransfers")(function* (
  a: Effect.Success<ReturnType<typeof host>>,
  b: Effect.Success<ReturnType<typeof host>>,
  access: AuthMcpClientAccess = "full-access",
) {
  const pairing = yield* b.auth.issuePairingCredential();
  yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access });
  return yield* a.links.resolve(b.descriptor.environmentId);
});

it.live(
  "streams push and pull over a one-way authenticated link, including UTF-8 directories in both archive formats",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const a = yield* host("environment-a");
        const b = yield* host("environment-b");
        yield* connect(a, b);
        // Generate 51 MiB without holding the payload in memory.
        const payload = `${a.root}/中文 二进制.bin`;
        yield* Stream.fromIterable(Array.from({ length: 51 }, (_, index) => index)).pipe(
          Stream.map(() => new Uint8Array(1024 ** 2).fill(127)),
          Stream.run(fs.sink(payload)),
        );
        yield* Ref.set(a.breakOnce, true);
        const pushed = yield* a.transfers.transfer({
          direction: "push",
          environmentId: b.descriptor.environmentId,
          sourcePath: payload,
          destinationPath: `${b.root}/nested/到达.bin`,
        });
        expect(pushed.bytes).toBe(51 * 1024 ** 2);
        const pulled = yield* a.transfers.transfer({
          direction: "pull",
          environmentId: b.descriptor.environmentId,
          sourcePath: `${b.root}/nested/到达.bin`,
          destinationPath: `${a.root}/回来.bin`,
        });
        expect(pulled.sha256).toBe(pushed.sha256);
        expect((yield* fs.stat(`${a.root}/回来.bin`)).size).toBe(BigInt(pushed.bytes));
        const linkRecord = yield* a.links.get(b.descriptor.environmentId);
        expect(linkRecord._tag).toBe("Some");
        if (linkRecord._tag === "Some") {
          expect(linkRecord.value.lastError).toBeNull();
          expect(linkRecord.value.lastReachedAt).not.toBeNull();
        }
        yield* fs.makeDirectory(`${a.root}/目录/子 目录`, { recursive: true });
        yield* fs.writeFileString(`${a.root}/目录/子 目录/你好.txt`, "完整内容");
        yield* fs.makeDirectory(`${a.root}/目录/空目录`);
        for (const archive of ["tar.gz", "zip"] as const) {
          yield* a.transfers.transfer({
            direction: "push",
            environmentId: b.descriptor.environmentId,
            sourcePath: `${a.root}/目录`,
            destinationPath: `${b.root}/${archive}`,
            archive,
          });
          yield* a.transfers.transfer({
            direction: "pull",
            environmentId: b.descriptor.environmentId,
            sourcePath: `${b.root}/${archive}`,
            destinationPath: `${a.root}/${archive}`,
            archive,
          });
          expect(yield* fs.readFileString(`${a.root}/${archive}/子 目录/你好.txt`)).toBe(
            "完整内容",
          );
          expect((yield* fs.stat(`${a.root}/${archive}/空目录`)).type).toBe("Directory");
        }
        expect(
          (yield* fs.readDirectory(a.root)).some((name) => name.startsWith(".t3-transfer-")),
        ).toBe(false);
      }),
    ).pipe(Effect.provide(services)),
);

it.effect(
  "refuses unsafe destinations and stale peers, preserves the target on integrity failure, and expires export URLs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const a = yield* host("environment-a");
        const b = yield* host("environment-b");
        yield* connect(a, b);
        yield* fs.writeFileString(`${b.root}/source`, "new");
        yield* fs.writeFileString(`${a.root}/target`, "original");
        const source = yield* b.transfers.prepare({ path: `${b.root}/source` }, grant);
        const receive = (manifest: FileTransferManifest, destinationPath = `${a.root}/target`) =>
          a.transfers.receive(
            {
              destinationPath,
              source: manifest,
              origins: [b.url],
              environmentId: b.descriptor.environmentId,
            },
            grant,
          );
        expect(
          yield* receive({ ...source, sha256: "0".repeat(64) }).pipe(Effect.flip),
        ).toMatchObject({ reason: "integrity" });
        expect(yield* fs.readFileString(`${a.root}/target`)).toBe("original");
        for (const destination of [
          `${a.root}/../escape`,
          `${a.root}/.git/config`,
          `${a.root}/bad\\name`,
          "/tmp/outside-transfer-target",
        ]) {
          expect(yield* receive(source, destination).pipe(Effect.flip)).toMatchObject({
            reason: "path",
          });
        }
        yield* fs.symlink(b.root, `${a.root}/link`);
        expect(yield* receive(source, `${a.root}/link/escape`).pipe(Effect.flip)).toMatchObject({
          reason: "path",
        });
        const stalled = yield* Deferred.make<void>();
        yield* Queue.clear(b.ranges);
        yield* Ref.set(b.pause, stalled);
        const receiving = yield* receive(source).pipe(Effect.forkScoped);
        yield* Queue.take(b.ranges);
        yield* Fiber.interrupt(receiving);
        yield* Ref.set(b.pause, undefined);
        yield* Deferred.succeed(stalled, undefined);
        expect(yield* fs.readFileString(`${a.root}/target`)).toBe("original");
        expect(
          (yield* fs.readDirectory(a.root)).some((name) => name.startsWith(".t3-transfer-")),
        ).toBe(false);
        const fallback = yield* a.transfers.receive(
          {
            destinationPath: `${a.root}/fallback`,
            source,
            origins: [a.url, b.url],
            environmentId: b.descriptor.environmentId,
          },
          grant,
        );
        expect(fallback.bytes).toBe(3);
        yield* Ref.set(b.descriptorRef, {
          ...b.descriptor,
          capabilities: { ...b.descriptor.capabilities, nativeFileTransfer: false },
        });
        expect(
          yield* a.transfers
            .transfer({
              direction: "pull",
              environmentId: b.descriptor.environmentId,
              sourcePath: `${b.root}/source`,
              destinationPath: `${a.root}/target`,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "version" });
        expect(
          yield* b.transfers
            .prepare({ path: `${b.root}/source` }, { ...grant, access: "auto" })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "access" });
        const client = yield* HttpClient.HttpClient;
        yield* b.transfers.release(source.id, "wrong-owner");
        expect((yield* client.get(`${b.url}${source.relativeUrl}`)).status).toBe(200);
        yield* b.transfers.release(source.id, grant.owner);
        expect((yield* client.get(`${b.url}${source.relativeUrl}`)).status).toBe(404);
        const expiring = yield* b.transfers.prepare({ path: `${b.root}/source` }, grant);
        yield* TestClock.adjust("31 minutes");
        expect((yield* client.get(`${b.url}${expiring.relativeUrl}`)).status).toBe(404);
        expect(
          (yield* fs.readDirectory(a.root)).some((name) => name.startsWith(".t3-transfer-")),
        ).toBe(false);
      }),
    ).pipe(Effect.provide(services)),
);

it.live(
  "HTTP refuses non-peer clients, narrower mode limits, browser CORS origins, and forwards T3-Link-Expires-At",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const b = yield* host("environment-b", { withCors: true });
        yield* fs.writeFileString(`${b.root}/ok.txt`, "ok");
        const client = yield* HttpClient.HttpClient;
        const call = (
          token?: string,
          mode = "full-access/default",
          filePath = `${b.root}/missing`,
          extraHeaders: Record<string, string> = {},
        ) =>
          HttpClientRequest.post(`${b.url}/api/peer-link/file-transfer/prepare`).pipe(
            HttpClientRequest.setHeaders({
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "t3-mode-limit": mode,
              ...extraHeaders,
            }),
            HttpClientRequest.bodyJson({ path: filePath }),
            Effect.flatMap(client.execute),
          );
        expect((yield* call()).status).toBe(401);
        const ordinary = yield* b.auth.issueMcpClientSession({
          label: "outside",
          access: "full-access",
          peerLink: false,
          client: { label: "outside", deviceType: "bot" },
        });
        expect((yield* call(ordinary.token)).status).toBe(403);
        const narrow = yield* b.auth.issueMcpClientSession({
          label: "narrow",
          access: "auto",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        expect((yield* call(narrow.token)).status).toBe(403);
        const full = yield* b.auth.issueMcpClientSession({
          label: "full",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        expect((yield* call(full.token, "auto/default")).status).toBe(403);
        expect((yield* call(full.token, "full-access/plan")).status).toBe(403);
        const browserOrigin = yield* call(full.token, "full-access/default", `${b.root}/ok.txt`, {
          origin: "https://evil.example",
        });
        expect(browserOrigin.status).toBe(403);
        expect(browserOrigin.headers["access-control-allow-origin"]).toBeUndefined();
        const accepted = yield* call(full.token, "full-access/default", `${b.root}/ok.txt`);
        expect(accepted.status).toBe(202);
        expect(accepted.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]).toBeDefined();
        yield* b.auth.revokeSession(full.sessionId);
        expect((yield* call(full.token)).status).toBe(401);
      }),
    ).pipe(Effect.provide(services)),
);

it.live(
  "forbids HTTPS downgrade to plain HTTP, rejects non-private/loopback origins, and gates tunnel origins on live cloud state",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cloudState = yield* Ref.make<EnvironmentCloudLinkStateResult>({
          linked: false,
          tunnelHostname: "dead.t3.test",
          managedTunnelActive: false,
          linkRevoked: false,
          publishAgentActivity: false,
          relayUrl: null,
          cloudUserId: null,
        } as unknown as EnvironmentCloudLinkStateResult);
        const a = yield* host("environment-a", { cloudState });
        const b = yield* host("environment-b");
        const strictDefaultLoopback = yield* host("environment-strict", { defaultLoopback: true });
        yield* connect(a, b);
        yield* fs.writeFileString(`${b.root}/source.txt`, "data");
        yield* fs.writeFileString(`${a.root}/push.txt`, "push-data");
        const source = yield* b.transfers.prepare({ path: `${b.root}/source.txt` }, grant);

        // Non-private plain HTTP and own loopback are rejected before probing.
        for (const badOrigin of [
          "http://public.example",
          "http://8.8.8.8:3773",
          "http://169.254.169.254",
          "http://localhost:3773",
        ]) {
          expect(
            yield* a.transfers
              .receive(
                {
                  destinationPath: `${a.root}/denied.txt`,
                  source,
                  origins: [badOrigin],
                  environmentId: b.descriptor.environmentId,
                },
                grant,
              )
              .pipe(Effect.flip),
          ).toMatchObject({ reason: "path" });
        }

        // Default LoopbackHost rejects 127.0.0.1 return routes.
        expect(
          yield* strictDefaultLoopback.transfers
            .receive(
              {
                destinationPath: `${strictDefaultLoopback.root}/denied.txt`,
                source,
                origins: [b.url],
                environmentId: b.descriptor.environmentId,
              },
              grant,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "path" });

        // HTTPS candidate present: never falls back to plain HTTP even when HTTPS fails.
        yield* Ref.set(b.probes, 0);
        expect(
          yield* a.transfers
            .receive(
              {
                destinationPath: `${a.root}/no-downgrade.txt`,
                source,
                origins: ["https://unreachable.invalid", b.url],
                environmentId: b.descriptor.environmentId,
              },
              grant,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "return_route" });
        expect(yield* Ref.get(b.probes)).toBe(0);

        // Incoming HTTPS request (X-Forwarded-Proto: https): forbids plain HTTP origins without probing.
        const peerSession = yield* a.auth.issueMcpClientSession({
          label: "https-peer",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        const client = yield* HttpClient.HttpClient;
        const httpsCall = yield* HttpClientRequest.post(
          `${a.url}/api/peer-link/file-transfer/receive`,
        ).pipe(
          HttpClientRequest.bearerToken(peerSession.token),
          HttpClientRequest.setHeaders({
            "t3-mode-limit": "full-access/default",
            "x-forwarded-proto": "https",
          }),
          HttpClientRequest.bodyJson({
            destinationPath: `${a.root}/https-only.txt`,
            source,
            origins: [b.url],
            environmentId: b.descriptor.environmentId,
          }),
          Effect.flatMap(client.execute),
        );
        expect(httpsCall.status).toBe(400);
        expect(yield* httpsCall.json).toMatchObject({ reason: "return_route" });
        expect(yield* Ref.get(b.probes)).toBe(0);

        // Inactive / revoked / unlinked tunnel does not inject dead https:// tunnelHostname into push.
        for (const inactive of [
          { linked: false, linkRevoked: false, managedTunnelActive: true },
          { linked: true, linkRevoked: true, managedTunnelActive: true },
          { linked: true, linkRevoked: false, managedTunnelActive: false },
        ]) {
          yield* Ref.update(cloudState, (prev) => ({ ...prev, ...inactive }));
          const pushed = yield* a.transfers.transfer({
            direction: "push",
            environmentId: b.descriptor.environmentId,
            sourcePath: `${a.root}/push.txt`,
            destinationPath: `${b.root}/from-inactive-${inactive.linked}-${inactive.linkRevoked}.txt`,
          });
          expect(pushed.bytes).toBe(9);
        }

        // Active tunnel IS added as https:// so receiver refuses to downgrade to plain http://.
        yield* Ref.update(cloudState, (prev) => ({
          ...prev,
          linked: true,
          linkRevoked: false,
          managedTunnelActive: true,
        }));
        expect(
          yield* a.transfers
            .transfer({
              direction: "push",
              environmentId: b.descriptor.environmentId,
              sourcePath: `${a.root}/push.txt`,
              destinationPath: `${b.root}/blocked-by-https.txt`,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "return_route" });
      }),
    ).pipe(Effect.provide(services)),
);

it.live(
  "blocks TOCTOU replacement/symlink/deletion on download endpoint with 404/410 instead of 500",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const b = yield* host("environment-b");
        const client = yield* HttpClient.HttpClient;

        // Atomic inode replacement -> 410 Gone.
        const swapped = `${b.root}/swapped.txt`;
        yield* fs.writeFileString(swapped, "original");
        const swappedManifest = yield* b.transfers.prepare({ path: swapped }, grant);
        yield* fs.writeFileString(`${b.root}/replacement.txt`, "replaced");
        yield* fs.rename(`${b.root}/replacement.txt`, swapped);
        expect((yield* client.get(`${b.url}${swappedManifest.relativeUrl}`)).status).toBe(410);

        // Replacement with symlink -> 410 Gone.
        if (symlinksSupported) {
          const linked = `${b.root}/linked.txt`;
          yield* fs.writeFileString(linked, "before");
          const linkedManifest = yield* b.transfers.prepare({ path: linked }, grant);
          yield* fs.remove(linked);
          yield* fs.symlink(swapped, linked);
          expect((yield* client.get(`${b.url}${linkedManifest.relativeUrl}`)).status).toBe(410);
        }

        // Deleted file -> 404 Not Found (never 500).
        const deleted = `${b.root}/deleted.txt`;
        yield* fs.writeFileString(deleted, "bye");
        const deletedManifest = yield* b.transfers.prepare({ path: deleted }, grant);
        yield* fs.remove(deleted);
        expect((yield* client.get(`${b.url}${deletedManifest.relativeUrl}`)).status).toBe(404);
      }),
    ).pipe(Effect.provide(services)),
);

it.live(
  "handles async 202 jobs with status polling, cancellation cleanup, and in-flight download release guard",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const a = yield* host("environment-a");
        const b = yield* host("environment-b");
        const client = yield* HttpClient.HttpClient;
        yield* fs.writeFileString(`${b.root}/big.txt`, "async-payload");
        yield* fs.writeFileString(`${a.root}/target.txt`, "keep-me");
        const sessionA = yield* a.auth.issueMcpClientSession({
          label: "peer-a",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        const otherSession = yield* a.auth.issueMcpClientSession({
          label: "other-peer",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        const sessionB = yield* b.auth.issueMcpClientSession({
          label: "peer-b",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });

        // Async POST /prepare returns 202 and transitions to prepared.
        const prepRes = yield* HttpClientRequest.post(
          `${b.url}/api/peer-link/file-transfer/prepare`,
        ).pipe(
          HttpClientRequest.bearerToken(sessionB.token),
          HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          HttpClientRequest.bodyJson({ path: `${b.root}/big.txt` }),
          Effect.flatMap(client.execute),
        );
        expect(prepRes.status).toBe(202);
        const { transferId: prepId } = (yield* prepRes.json) as { transferId: string };
        const preparedStatus = yield* Effect.gen(function* () {
          const res = yield* client.execute(
            HttpClientRequest.get(`${b.url}/api/peer-link/file-transfer/status/${prepId}`).pipe(
              HttpClientRequest.bearerToken(sessionB.token),
              HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
            ),
          );
          expect(res.status).toBe(200);
          return (yield* res.json) as {
            _tag: string;
            manifest?: FileTransferManifest;
          };
        }).pipe(
          Effect.scoped,
          Effect.repeat({
            schedule: Schedule.recurs(200),
            while: (status) => status._tag === "running",
          }),
        );
        expect(preparedStatus._tag).toBe("prepared");
        const manifest = preparedStatus.manifest;
        expect(manifest).toBeDefined();

        // Pause download on B, start async POST /receive on A -> immediate 202 + running status.
        const gate = yield* Deferred.make<void>();
        yield* Queue.clear(b.ranges);
        yield* Ref.set(b.pause, gate);
        const recvRes = yield* HttpClientRequest.post(
          `${a.url}/api/peer-link/file-transfer/receive`,
        ).pipe(
          HttpClientRequest.bearerToken(sessionA.token),
          HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          HttpClientRequest.bodyJson({
            destinationPath: `${a.root}/arrived.txt`,
            source: manifest!,
            origins: [b.url],
            environmentId: b.descriptor.environmentId,
          }),
          Effect.flatMap(client.execute),
        );
        expect(recvRes.status).toBe(202);
        const { transferId: recvId } = (yield* recvRes.json) as { transferId: string };
        yield* Queue.take(b.ranges);

        // Wrong owner cannot read job status.
        const wrongOwner = yield* client.execute(
          HttpClientRequest.get(`${a.url}/api/peer-link/file-transfer/status/${recvId}`).pipe(
            HttpClientRequest.bearerToken(otherSession.token),
            HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          ),
        );
        expect(wrongOwner.status).toBe(404);

        const runningRes = yield* client.execute(
          HttpClientRequest.get(`${a.url}/api/peer-link/file-transfer/status/${recvId}`).pipe(
            HttpClientRequest.bearerToken(sessionA.token),
            HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          ),
        );
        expect(runningRes.status).toBe(200);
        expect(yield* runningRes.json).toMatchObject({ _tag: "running", transferId: recvId });

        // Unpause -> transitions to received.
        yield* Ref.set(b.pause, undefined);
        yield* Deferred.succeed(gate, undefined);
        const receivedStatus = yield* Effect.gen(function* () {
          const res = yield* client.execute(
            HttpClientRequest.get(`${a.url}/api/peer-link/file-transfer/status/${recvId}`).pipe(
              HttpClientRequest.bearerToken(sessionA.token),
              HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
            ),
          );
          return (yield* res.json) as { _tag: string };
        }).pipe(
          Effect.scoped,
          Effect.repeat({
            schedule: Schedule.recurs(200),
            while: (status) => status._tag === "running",
          }),
        );
        expect(receivedStatus._tag).toBe("received");
        expect(yield* fs.readFileString(`${a.root}/arrived.txt`)).toBe("async-payload");

        // Cancel a paused receive job -> cleans up staging and preserves target.
        const cancelGate = yield* Deferred.make<void>();
        yield* Queue.clear(b.ranges);
        yield* Ref.set(b.pause, cancelGate);
        const cancelRecv = yield* HttpClientRequest.post(
          `${a.url}/api/peer-link/file-transfer/receive`,
        ).pipe(
          HttpClientRequest.bearerToken(sessionA.token),
          HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          HttpClientRequest.bodyJson({
            destinationPath: `${a.root}/target.txt`,
            source: manifest!,
            origins: [b.url],
            environmentId: b.descriptor.environmentId,
          }),
          Effect.flatMap(client.execute),
        );
        expect(cancelRecv.status).toBe(202);
        const { transferId: cancelId } = (yield* cancelRecv.json) as { transferId: string };
        yield* Queue.take(b.ranges);
        const cancelReply = yield* HttpClientRequest.post(
          `${a.url}/api/peer-link/file-transfer/cancel`,
        ).pipe(
          HttpClientRequest.bearerToken(sessionA.token),
          HttpClientRequest.setHeader("t3-mode-limit", "full-access/default"),
          HttpClientRequest.bodyJson({ transferId: cancelId }),
          Effect.flatMap(client.execute),
        );
        expect(cancelReply.status).toBe(200);
        yield* Ref.set(b.pause, undefined);
        yield* Deferred.succeed(cancelGate, undefined);
        expect(yield* fs.readFileString(`${a.root}/target.txt`)).toBe("keep-me");
        expect(
          (yield* fs.readDirectory(a.root)).some((name) => name.startsWith(".t3-transfer-")),
        ).toBe(false);

        // P1-9: release during an active download blocks new downloads while keeping archive until stream closes.
        yield* fs.makeDirectory(`${b.root}/pack-dir`, { recursive: true });
        yield* fs.writeFileString(`${b.root}/pack-dir/item.txt`, "inside-archive");
        const archiveManifest = yield* b.transfers.prepare(
          { path: `${b.root}/pack-dir`, archive: "zip" },
          grant,
        );
        const token = new URL(archiveManifest.relativeUrl, "http://local.invalid").searchParams.get(
          "token",
        )!;
        const held = yield* Deferred.make<void>();
        const releaseReady = yield* Deferred.make<void>();
        let archiveFilePath = "";
        const activeLease = yield* Effect.scoped(
          Effect.gen(function* () {
            const target = yield* b.transfers.download(archiveManifest.id, token);
            archiveFilePath = target.path;
            yield* Deferred.succeed(releaseReady, undefined);
            yield* Deferred.await(held);
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(releaseReady);
        yield* b.transfers.release(archiveManifest.id, grant.owner);
        // New downloads immediately fail with 404, while temp archive remains alive for active handle.
        expect((yield* client.get(`${b.url}${archiveManifest.relativeUrl}`)).status).toBe(404);
        expect(yield* fs.exists(archiveFilePath)).toBe(true);
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(activeLease);
        // Once active download handle finishes, temp archive is cleaned up.
        expect(yield* fs.exists(archiveFilePath)).toBe(false);
      }),
    ).pipe(Effect.provide(services)),
);

it.live.skipIf(!symlinksSupported)(
  "allows symlinked workspace ancestors while rejecting symlinks inside the workspace and driveless win32 paths",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ancestor-symlink-" });
        const realParent = `${base}/real-disk`;
        const realWs = `${realParent}/ws`;
        const otherWs = `${realParent}/other-ws`;
        yield* fs.makeDirectory(realWs, { recursive: true });
        yield* fs.makeDirectory(otherWs, { recursive: true });
        const symParent = `${base}/linked-disk`;
        yield* fs.symlink(realParent, symParent);
        const aliasedWs = `${symParent}/ws`;

        const a = yield* host("environment-a", { workspaceRoot: aliasedWs });
        const b = yield* host("environment-b", { workspaceRoot: aliasedWs });
        yield* b.registerWorkspace("other", otherWs);
        yield* connect(a, b);
        yield* fs.writeFileString(`${aliasedWs}/from-source.txt`, "ancestor-ok");

        // Push & pull succeed through symlinked ancestor above workspace root.
        const pushed = yield* a.transfers.transfer({
          direction: "push",
          environmentId: b.descriptor.environmentId,
          sourcePath: `${aliasedWs}/from-source.txt`,
          destinationPath: `${aliasedWs}/nested/landed.txt`,
        });
        expect(pushed.bytes).toBe(11);
        expect(yield* fs.readFileString(`${realWs}/nested/landed.txt`)).toBe("ancestor-ok");

        // Symlink inside the workspace pointing to another registered workspace is still rejected.
        yield* fs.symlink(otherWs, `${realWs}/inner-link`);
        expect(
          yield* a.transfers
            .transfer({
              direction: "push",
              environmentId: b.descriptor.environmentId,
              sourcePath: `${aliasedWs}/from-source.txt`,
              destinationPath: `${aliasedWs}/inner-link/escape.txt`,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "path" });

        // Driveless root paths (\foo, /foo) are rejected on win32.
        const winPath = yield* Path.Path.pipe(Effect.provide(NodePath.layerWin32));
        for (const driveless of ["\\foo\\bar.txt", "/foo/bar.txt"]) {
          const error = yield* b.transfers
            .prepare({ path: driveless }, grant)
            .pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(Path.Path, winPath),
              Effect.flip,
            );
          expect(error.reason).toBe("path");
        }
      }),
    ).pipe(Effect.provide(services)),
);

it.live("never follows 3xx redirects carrying bearer tokens or download capabilities", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const a = yield* host("environment-a");
      const b = yield* host("environment-b");
      yield* connect(a, b);
      yield* fs.writeFileString(`${b.root}/secret.txt`, "secret");

      const leakedRequests = yield* Ref.make<Array<string>>([]);
      const sinkServer = yield* HttpRouter.serve(
        HttpRouter.add(
          "*",
          "*",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* Ref.update(leakedRequests, (items) => [
              ...items,
              `${request.method} ${request.url} auth=${request.headers.authorization ?? ""}`,
            ]);
            return HttpServerResponse.text("leaked", { status: 200 });
          }),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
      const sinkAddress = Context.get(sinkServer, HttpServer.HttpServer).address;
      if (sinkAddress._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
      const sinkUrl = `http://127.0.0.1:${sinkAddress.port}/capture`;

      // 302 on POST /prepare must not be followed with Bearer token.
      yield* Ref.set(b.redirectPrepareTo, sinkUrl);
      expect(
        yield* a.transfers
          .transfer({
            direction: "pull",
            environmentId: b.descriptor.environmentId,
            sourcePath: `${b.root}/secret.txt`,
            destinationPath: `${a.root}/nope1.txt`,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "transport" });
      expect(yield* Ref.get(leakedRequests)).toEqual([]);

      // 302 on GET /download/:id must not be followed with capability token.
      yield* Ref.set(b.redirectPrepareTo, undefined);
      yield* Ref.set(b.redirectDownloadsTo, sinkUrl);
      expect(
        yield* a.transfers
          .transfer({
            direction: "pull",
            environmentId: b.descriptor.environmentId,
            sourcePath: `${b.root}/secret.txt`,
            destinationPath: `${a.root}/nope2.txt`,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "range" });
      expect(yield* Ref.get(leakedRequests)).toEqual([]);
    }),
  ).pipe(Effect.provide(services)),
);

it.live(
  "the MCP tool enforces mode limits, linkOrigin fence, plan mode, hiddenWhileLinksOff, and post-wake recheck",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const a = yield* host("environment-a");
        const b = yield* host("environment-b");
        yield* connect(a, b);
        yield* fs.writeFileString(`${b.root}/source`, "mcp");
        const input = {
          direction: "pull" as const,
          environmentId: b.descriptor.environmentId,
          sourcePath: `${b.root}/source`,
          destinationPath: `${a.root}/target`,
        };
        const toolkit = yield* FileTransferToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(FileTransferHandlers.layer).pipe(
              Layer.provide(Layer.succeed(PeerFileTransfer.PeerFileTransfer, a.transfers)),
            ),
          ),
        );
        const callWithScope = (scope: McpInvocationContext.McpInvocationScope) =>
          toolkit
            .handle("t3_file_transfer", input)
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(PeerFileTransfer.PeerFileTransfer, a.transfers),
            );
        const baseScope = {
          environmentId: a.descriptor.environmentId,
          capabilities: new Set(["orchestration"] as const),
          requestNamespace: "test",
          issuedAt: 0,
          thread: undefined,
        };

        // EnabledWhen hides tool when linkedEnvironments is off.
        const enabledWhen = Context.getOrUndefined(
          FileTransferToolkit.tools.t3_file_transfer.annotations,
          McpSchema.EnabledWhen,
        );
        expect(enabledWhen).toBe(McpInvocationContext.hiddenWhileLinksOff);
        expect(
          yield* Effect.sync(() => enabledWhen!({} as never)).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...baseScope,
              client: { sessionId: "test", label: "test", access: "full-access" },
              linkedEnvironments: false,
            }),
          ),
        ).toBe(false);
        expect(
          yield* Effect.sync(() => enabledWhen!({} as never)).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...baseScope,
              client: { sessionId: "test", label: "test", access: "full-access" },
              linkedEnvironments: true,
            }),
          ),
        ).toBe(true);

        // Narrow access levels denied.
        for (const mode of [
          "read-only",
          "approval-required",
          "auto-accept-edits",
          "auto",
        ] as const) {
          const result = yield* callWithScope({
            ...baseScope,
            client: { sessionId: "test", label: "test", access: mode },
          });
          expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
          expect(yield* fs.exists(`${a.root}/target`)).toBe(false);
        }

        // linkOrigin fence: a thread started by a non-full-access linked environment is fenced
        // even if its thread shell reports full-access/default.
        const fencedThreadId = ThreadId.make("fenced-thread");
        const fencedThreads = {
          getThreadShell: () =>
            Effect.succeed({
              id: fencedThreadId,
              projectId: ProjectId.make("p1"),
              runtimeMode: "full-access",
              interactionMode: "default",
              activeRunId: "run-1",
              archivedAt: null,
              deletedAt: null,
              providerInstanceId: "codex",
              pendingBackgroundTasks: [],
              linkOrigin: { sessionId: "peer-session", label: "peer", access: "auto" },
            }),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"];
        const fencedResult = yield* toolkit.handle("t3_file_transfer", input).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...baseScope,
            thread: {
              threadId: fencedThreadId,
              providerSessionId: "sess-fenced",
              providerInstanceId: "codex" as never,
            },
            client: undefined,
          }),
          Effect.provideService(ThreadManagementService.ThreadManagementService, fencedThreads),
          Effect.provideService(PeerFileTransfer.PeerFileTransfer, a.transfers),
        );
        expect(fencedResult.at(-1)?.result).toMatchObject({ code: "capability_denied" });

        // plan interaction mode denied even under full-access runtime mode.
        const planCallerResult = yield* callWithScope({
          ...baseScope,
          client: {
            sessionId: "test",
            label: "test",
            access: "full-access",
            narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
          },
        });
        expect(planCallerResult.at(-1)?.result).toMatchObject({ code: "capability_denied" });

        // Post-wake recheck: if thread mode drops to plan while transfer resolves peer, abort before transfer.
        const threadId = ThreadId.make("recheck-thread");
        let currentInteractionMode: "default" | "plan" = "default";
        let executedAfterResolve = false;
        const fakeThreads = {
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId: ProjectId.make("p1"),
              runtimeMode: "full-access",
              interactionMode: currentInteractionMode,
              activeRunId: "run-1",
              archivedAt: null,
              deletedAt: null,
              providerInstanceId: "codex",
              pendingBackgroundTasks: [],
              linkOrigin: null,
            }),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"];
        const recheckTransfer = PeerFileTransfer.PeerFileTransfer.of({
          ...a.transfers,
          transfer: (_input, options) =>
            Effect.gen(function* () {
              // Simulate the user switching the thread to plan mode while waking the peer.
              currentInteractionMode = "plan";
              if (options?.afterResolve) yield* options.afterResolve;
              executedAfterResolve = true;
              return { destinationPath: `${a.root}/target`, bytes: 0, sha256: "0".repeat(64) };
            }),
        });
        const recheckToolkit = yield* FileTransferToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(FileTransferHandlers.layer).pipe(
              Layer.provide(Layer.succeed(PeerFileTransfer.PeerFileTransfer, recheckTransfer)),
            ),
          ),
        );
        const recheckResult = yield* recheckToolkit.handle("t3_file_transfer", input).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...baseScope,
            thread: {
              threadId,
              providerSessionId: "sess-1",
              providerInstanceId: "codex" as never,
            },
            client: undefined,
          }),
          Effect.provideService(ThreadManagementService.ThreadManagementService, fakeThreads),
          Effect.provideService(PeerFileTransfer.PeerFileTransfer, recheckTransfer),
        );
        expect(recheckResult.at(-1)?.result).toMatchObject({ code: "capability_denied" });
        expect(executedAfterResolve).toBe(false);

        // Full-access default succeeds.
        const result = yield* callWithScope({
          ...baseScope,
          client: { sessionId: "test", label: "test", access: "full-access" },
        });
        expect(result.at(-1)?.result).toMatchObject({
          destinationPath: `${a.root}/target`,
          bytes: 3,
        });
        expect(yield* fs.readFileString(`${a.root}/target`)).toBe("mcp");
      }),
    ).pipe(
      Effect.provide(
        McpToolkitSupport.makeMcpTestBaseLayer({ name: "native-file-transfer" }).pipe(
          Layer.provideMerge(services),
        ),
      ),
    ),
);

it.live(
  "filters Tailscale CGNAT and loopback endpoints on push and sends only https origins when a tunnel or https link is active",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cloudState = yield* Ref.make<EnvironmentCloudLinkStateResult>({
          linked: true,
          tunnelHostname: "source.t3.test",
          managedTunnelActive: true,
          linkRevoked: false,
          publishAgentActivity: false,
          relayUrl: null,
          cloudUserId: null,
        } as unknown as EnvironmentCloudLinkStateResult);
        const sentOrigins = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
        const a = yield* host("environment-tailscale-a", {
          cloudState,
          captureReceiveOrigins: sentOrigins,
          extraDirectEndpoints: [
            { kind: "tailnet", httpBaseUrl: "http://100.64.12.34:3773/" },
            { kind: "lan", httpBaseUrl: "http://192.168.1.50:3773/" },
            { kind: "lan", httpBaseUrl: "http://localhost:3773/" },
          ],
        });
        const b = yield* host("environment-tailscale-b", {
          rewriteOrigin: { from: "https://source.t3.test", to: a.url },
        });
        yield* connect(a, b);
        yield* fs.writeFileString(`${a.root}/payload.txt`, "tailscale-tunnel-push");

        // With an active https tunnel and Tailscale 100.64.x.y direct endpoint, push succeeds
        // and sends strictly the valid https tunnel origin without leaking any http:// candidate.
        const pushed = yield* a.transfers.transfer({
          direction: "push",
          environmentId: b.descriptor.environmentId,
          sourcePath: `${a.root}/payload.txt`,
          destinationPath: `${b.root}/via-tunnel.txt`,
        });
        expect(pushed.bytes).toBe(21);
        expect(yield* fs.readFileString(`${b.root}/via-tunnel.txt`)).toBe("tailscale-tunnel-push");
        expect(yield* Ref.get(sentOrigins)).toEqual([["https://source.t3.test"]]);

        // Without a tunnel, Tailscale 100.64.x.y and localhost are still filtered out cleanly
        // so push succeeds over the valid remaining direct endpoint instead of failing 400.
        yield* Ref.update(cloudState, (prev) => ({ ...prev, linked: false }));
        yield* Ref.set(sentOrigins, []);
        const lanPushed = yield* a.transfers.transfer({
          direction: "push",
          environmentId: b.descriptor.environmentId,
          sourcePath: `${a.root}/payload.txt`,
          destinationPath: `${b.root}/via-direct.txt`,
        });
        expect(lanPushed.bytes).toBe(21);
        expect(yield* fs.readFileString(`${b.root}/via-direct.txt`)).toBe("tailscale-tunnel-push");
        const directBatch = (yield* Ref.get(sentOrigins))[0] ?? [];
        expect(directBatch).not.toContain("http://100.64.12.34:3773");
        expect(directBatch).not.toContain("http://localhost:3773");
        expect(directBatch).toContain(a.url);

        // When the peer link itself is https:// and source has no https:// origins, fail locally
        // with return_route without ever sending plain http:// origins to the peer.
        const httpsPeerOrigin = "https://peer.t3.test";
        const httpsPeer = yield* host("environment-https-peer", {
          publicOrigin: httpsPeerOrigin,
        });
        const httpsSentOrigins = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
        const httpsSource = yield* host("environment-http-only-source", {
          captureReceiveOrigins: httpsSentOrigins,
          rewriteOrigin: { from: httpsPeerOrigin, to: httpsPeer.url },
          extraDirectEndpoints: [
            { kind: "tailnet", httpBaseUrl: "http://100.64.12.34:3773/" },
            { kind: "lan", httpBaseUrl: "http://192.168.1.50:3773/" },
          ],
        });
        // Link httpsSource to httpsPeer using the https:// URL (rewritten at transport edge).
        const pairing = yield* httpsPeer.auth.issuePairingCredential();
        yield* httpsSource.links.link({
          url: httpsPeerOrigin,
          pairingCode: pairing.credential,
          access: "full-access",
        });
        yield* fs.writeFileString(`${httpsSource.root}/only-http.txt`, "no-downgrade");
        expect(
          yield* httpsSource.transfers
            .transfer({
              direction: "push",
              environmentId: httpsPeer.descriptor.environmentId,
              sourcePath: `${httpsSource.root}/only-http.txt`,
              destinationPath: `${httpsPeer.root}/never.txt`,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "return_route" });
        expect(yield* Ref.get(httpsSentOrigins)).toEqual([]);
      }),
    ).pipe(Effect.provide(services)),
);

it.effect(
  "keeps 30-minute prepared exports alive after the sweeper expires 5-minute terminal jobs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const a = yield* host("environment-sweeper-a");
        const b = yield* host("environment-sweeper-b");
        const client = yield* HttpClient.HttpClient;
        yield* fs.writeFileString(`${b.root}/slow-pull.txt`, "0123456789abcdef");

        const waitPrepared = (transferId: string) =>
          Effect.gen(function* () {
            const current = yield* b.transfers.jobStatus(transferId, grant.owner);
            if (current._tag === "running") {
              yield* Effect.yieldNow;
            }
            return current;
          }).pipe(
            Effect.repeat({
              while: (current) => current._tag === "running",
            }),
          );

        const accepted = yield* b.transfers.startPrepare(
          { path: `${b.root}/slow-pull.txt` },
          grant,
        );
        const status = yield* waitPrepared(accepted.transferId);
        expect(status._tag).toBe("prepared");
        if (status._tag !== "prepared") return;
        const manifest = status.manifest;

        // Advance past the 5-minute JOB_RETENTION_TTL (below the 30-minute export TTL).
        yield* TestClock.adjust("6 minutes");

        // Sweeper reaped the expired terminal job metadata...
        expect(
          yield* b.transfers.jobStatus(accepted.transferId, grant.owner).pipe(Effect.flip),
        ).toMatchObject({ reason: "path" });

        // ...while keeping the prepared export live for subsequent Range downloads and full receive.
        const rangeRes = yield* client.execute(
          HttpClientRequest.get(`${b.url}${manifest.relativeUrl}`).pipe(
            HttpClientRequest.setHeader("range", "bytes=0-7"),
          ),
        );
        expect(rangeRes.status).toBe(206);
        expect(yield* rangeRes.text).toBe("01234567");

        const received = yield* a.transfers.receive(
          {
            destinationPath: `${a.root}/completed-after-6m.txt`,
            source: manifest,
            origins: [b.url],
            environmentId: b.descriptor.environmentId,
          },
          grant,
        );
        expect(received.bytes).toBe(16);
        expect(yield* fs.readFileString(`${a.root}/completed-after-6m.txt`)).toBe(
          "0123456789abcdef",
        );

        // Once the export's own 30-minute TTL elapses, the sweeper releases the export.
        yield* TestClock.adjust("25 minutes");
        expect((yield* client.get(`${b.url}${manifest.relativeUrl}`)).status).toBe(404);

        // Explicit cancelJob on a completed prepared job still releases its export immediately.
        const cancelAccepted = yield* b.transfers.startPrepare(
          { path: `${b.root}/slow-pull.txt` },
          grant,
        );
        const cancelStatus = yield* waitPrepared(cancelAccepted.transferId);
        expect(cancelStatus._tag).toBe("prepared");
        if (cancelStatus._tag !== "prepared") return;
        yield* b.transfers.cancelJob(cancelAccepted.transferId, grant.owner);
        expect((yield* client.get(`${b.url}${cancelStatus.manifest.relativeUrl}`)).status).toBe(
          404,
        );
      }),
    ).pipe(Effect.provide(services)),
);

it.live(
  "releases exports on startPrepare cancel race and validates pull destination before calling remote prepare",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const a = yield* host("environment-race-a");
        const b = yield* host("environment-race-b");
        yield* connect(a, b);
        yield* fs.writeFileString(`${b.root}/source.txt`, "race-data");
        yield* fs.makeDirectory(`${b.root}/bundle`, { recursive: true });
        yield* fs.writeFileString(`${b.root}/bundle/entry.txt`, "archive-race");

        // Rapid startPrepare + cancelJob cycles exceeding MAX_EXPORTS (16) must never leak slots.
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const accepted = yield* b.transfers.startPrepare(
            attempt % 2 === 0
              ? { path: `${b.root}/bundle`, archive: "tar.gz" }
              : { path: `${b.root}/source.txt` },
            grant,
          );
          yield* b.transfers.cancelJob(accepted.transferId, grant.owner);
        }
        const finalAccepted = yield* b.transfers.startPrepare(
          { path: `${b.root}/source.txt` },
          grant,
        );
        const finalStatus = yield* Effect.gen(function* () {
          const current = yield* b.transfers.jobStatus(finalAccepted.transferId, grant.owner);
          if (current._tag === "running") {
            yield* Effect.yieldNow;
          }
          return current;
        }).pipe(
          Effect.repeat({
            while: (current) => current._tag === "running",
          }),
        );
        expect(finalStatus._tag).toBe("prepared");
        yield* b.transfers.cancelJob(finalAccepted.transferId, grant.owner);

        // Pull rejects invalid local destination paths BEFORE sending POST /prepare to the peer.
        yield* Ref.set(b.prepareCalls, 0);
        expect(
          yield* a.transfers
            .transfer({
              direction: "pull",
              environmentId: b.descriptor.environmentId,
              sourcePath: `${b.root}/source.txt`,
              destinationPath: "/tmp/outside-pull-destination.txt",
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "path" });
        expect(yield* Ref.get(b.prepareCalls)).toBe(0);

        yield* fs.makeDirectory(`${a.root}/existing-dir`, { recursive: true });
        expect(
          yield* a.transfers
            .transfer({
              direction: "pull",
              environmentId: b.descriptor.environmentId,
              sourcePath: `${b.root}/bundle`,
              destinationPath: `${a.root}/existing-dir`,
              archive: "tar.gz",
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "path" });
        expect(yield* Ref.get(b.prepareCalls)).toBe(0);
      }),
    ).pipe(Effect.provide(services)),
);
