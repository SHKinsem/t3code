import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as FileTransferHandlers from "../mcp/toolkits/fileTransfer/handlers.ts";
import { FileTransferToolkit } from "../mcp/toolkits/fileTransfer/tools.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { FileTransferManifest } from "@t3tools/contracts/fileTransfer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerHttp from "../http.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as PeerFileTransfer from "./PeerFileTransfer.ts";
import * as FileTransferHttp from "./fileTransferHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerEnvironmentAuth } from "./PeerLinks.testkit.ts";

class TransferTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);
const grant = { access: "full-access" as const, owner: "test" };

const host = Effect.fn("test.fileTransferHost")(function* (id: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-transfer-" });
  const descriptor = descriptorOf(id, id, { nativeFileTransfer: true });
  const authContext = yield* Layer.build(layerEnvironmentAuth("t3-transfer-auth-"));
  const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
  const url = yield* Ref.make("");
  const descriptorRef = yield* Ref.make(descriptor);
  const pause = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined);
  const ranges = yield* Queue.unbounded<string>();
  const breakOnce = yield* Ref.make(false);
  const identity = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(descriptor.environmentId),
    getDescriptor: Ref.get(descriptorRef),
  });
  const linksContext = yield* PeerLinks.layer.pipe(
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
  yield* Context.get(registry, ProjectStore.ProjectStoreV2).apply({
    sequence: 1,
    eventId: EventId.make(`seed:${id}`),
    aggregateKind: "project",
    aggregateId: ProjectId.make(id),
    occurredAt: "2026-12-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: ProjectId.make(id),
      title: id,
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  });
  const known = KnownWorkspaces.layer.pipe(
    Layer.provide(Layer.succeedContext(registry)),
    Layer.provide(
      GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer), Layer.provide(ProcessRunner.layer)),
    ),
    Layer.provide(Layer.succeedContext(authContext)),
  );
  // Address discovery is the fixture boundary; auth, links, registry, HTTP and filesystem are real.
  const transferContext = yield* PeerFileTransfer.layer.pipe(
    Layer.provide(AssetSigner.layer),
    Layer.provide(known),
    Layer.provide(Layer.succeedContext(linksContext)),
    Layer.provide(
      Layer.succeed(DirectEndpoints.DirectEndpoints, {
        resolveAvailable: () =>
          Ref.get(url).pipe(Effect.map((httpBaseUrl) => [{ kind: "lan" as const, httpBaseUrl }])),
        resolve: () =>
          Ref.get(url).pipe(Effect.map((httpBaseUrl) => [{ kind: "lan" as const, httpBaseUrl }])),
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
    Layer.provide(Layer.succeedContext(transferContext)),
    Layer.provide(Layer.succeedContext(authContext)),
  );
  const intercept = HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.url.startsWith("/api/peer-link/file-transfer/download/")) {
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
    breakOnce,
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

it.effect(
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

it.effect(
  "HTTP refuses non-peer clients, narrower mode limits and revoked sessions before reading files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* host("environment-b");
        const client = yield* HttpClient.HttpClient;
        const call = (token?: string, mode = "full-access/default") =>
          HttpClientRequest.post(`${b.url}/api/peer-link/file-transfer/prepare`).pipe(
            HttpClientRequest.setHeaders({
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "t3-mode-limit": mode,
            }),
            HttpClientRequest.bodyJson({ path: `${b.root}/missing` }),
            Effect.flatMap(client.execute),
            Effect.map((response) => response.status),
          );
        expect(yield* call()).toBe(401);
        const ordinary = yield* b.auth.issueMcpClientSession({
          label: "outside",
          access: "full-access",
          peerLink: false,
          client: { label: "outside", deviceType: "bot" },
        });
        expect(yield* call(ordinary.token)).toBe(403);
        const narrow = yield* b.auth.issueMcpClientSession({
          label: "narrow",
          access: "auto",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        expect(yield* call(narrow.token)).toBe(403);
        const full = yield* b.auth.issueMcpClientSession({
          label: "full",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        expect(yield* call(full.token, "auto/default")).toBe(403);
        expect(yield* call(full.token, "full-access/plan")).toBe(403);
        yield* b.auth.revokeSession(full.sessionId);
        expect(yield* call(full.token)).toBe(401);
      }),
    ).pipe(Effect.provide(services)),
);

it.effect("the MCP tool retains both environment roles and enforces caller mode limits", () =>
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
      const call = (access: AuthMcpClientAccess) =>
        toolkit.handle("t3_file_transfer", input).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: a.descriptor.environmentId,
            capabilities: new Set(["orchestration"] as const),
            requestNamespace: "test",
            issuedAt: 0,
            thread: undefined,
            client: { sessionId: "test", label: "test", access },
          }),
          Effect.provideService(PeerFileTransfer.PeerFileTransfer, a.transfers),
        );
      for (const mode of ["read-only", "approval-required", "auto-accept-edits", "auto"] as const) {
        const result = yield* call(mode);
        expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
        expect(yield* fs.exists(`${a.root}/target`)).toBe(false);
      }
      const result = yield* call("full-access");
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
