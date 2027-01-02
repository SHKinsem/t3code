import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { managedPolicyDeniedMessage } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListItem,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_CONTEXT_READ_MAX_IDS,
  ProjectLibraryItemId,
  ProjectMemoryId,
} from "@t3tools/contracts/projectContext";
import { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Schema from "effect/Schema";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ProjectContextHandlers from "../mcp/toolkits/projectContext/handlers.ts";
import { ProjectContextToolkit } from "../mcp/toolkits/projectContext/tools.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const foreignProject = ProjectId.make("project:foreign");
const foreignThread = ThreadId.make("mcp:foreign-review");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
interface StallGate {
  readonly started: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

interface BoxStalls {
  readonly wait?: StallGate;
  readonly read?: StallGate;
}

const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>, stalls?: BoxStalls) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        readShellSnapshot: () =>
          real
            .readShellSnapshot()
            .pipe(
              Effect.map(
                Effect.flatMap((snapshot) =>
                  Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                    Effect.map((threads) => ({ ...snapshot, threads })),
                  ),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(
              stalls?.read === undefined
                ? Effect.void
                : Deferred.succeed(stalls.read.started, undefined).pipe(
                    Effect.andThen(Deferred.await(stalls.read.release)),
                  ),
            ),
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.andThen(
              stalls?.wait === undefined
                ? Effect.void
                : Deferred.succeed(stalls.wait.started, undefined).pipe(
                    Effect.andThen(Deferred.await(stalls.wait.release)),
                  ),
            ),
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: {
                ...idleThreadProjection({
                  ...liveThreadShell(input.threadId!, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection ?? {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                }),
                runs:
                  input.initialMessage === undefined
                    ? []
                    : [
                        {
                          ...makeRun(input.threadId!, "running"),
                          userMessageId: input.initialMessage.messageId!,
                        },
                      ],
              },
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:foreign:box"),
        type: "thread.created",
        threadId: foreignThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection({
          ...boxShell,
          id: foreignThread,
          projectId: foreignProject,
          title: "private review",
        }).thread,
      },
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>, stalls?: BoxStalls) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerProjectContextRegistration.pipe(
        Layer.provide(ProjectContextService.layer),
      ),
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession, stalls)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      { ...liveThreadShell(foreignThread), projectId: foreignProject, title: "private review" },
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  // These fixture projects have no repository identity. Configure the explicit pairing.
  yield* Context.get(linking, ServerSettings.ServerSettingsService).updateSettings({
    projectSettingsOverrides: {
      [ProjectId.make("project:mcp-test")]: {
        defaultDelegateEnvironment: { environmentId: box.environmentId, projectId: boxProject },
      },
    },
  });
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerProjectContextRegistration.pipe(Layer.provide(ProjectContextService.layer)),
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provideMerge(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(layerLaptopCore),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (
    name: string,
    args: Record<string, unknown>,
    access: AuthMcpClientAccess = "read-only",
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    forwarding: Context.get(here, PeerForwarding.PeerForwarding),
    scopeOf,
    peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
    call,
    callAsClient,
  };
});

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

const setupLinked = (access: AuthMcpClientAccess = "auto", stalls?: BoxStalls) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession, stalls);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("the links list says the machine it runs on is left out, not unlinked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [{ environmentId: box.environmentId }],
        notListed: expect.stringMatching(/\b(this|current|own) (machine|environment)\b/i),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          {
            environmentId: box.environmentId,
            label: "Box",
            status: "reachable",
            access: "auto",
            hasWakeCommand: false,
          },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [
          {
            threadId: boxThread,
            runtimeMode: "auto",
            link: `t3-thread://v2/${box.environmentId}/${boxThread}`,
            settledAt: null,
            snoozedUntil: null,
          },
        ],
      });
      const projects = yield* a.call("thread:laptop-full", "t3_project_list", {
        environmentId: box.environmentId,
      });
      expect(projects.structuredContent).toEqual({
        projects: [{ id: boxProject, title: "t3code", workspaceRoot: "/box/t3code" }],
        nextCursor: null,
      });
      expect(JSON.stringify(threads.structuredContent)).not.toMatch(
        /"(latestRunId|settled|snoozed|pinned)"/,
      );

      // An older version there or here refuses a row without every field, so the link carries them.
      const overLink = <S extends Schema.Decoder<unknown>>(tool: string, success: S) =>
        a.peers.call({
          environmentId: box.environmentId,
          tool,
          arguments: tool === "t3_thread_list" ? { projectId: boxProject } : {},
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success,
        });
      const full = yield* overLink(
        "t3_thread_list",
        Schema.Struct({ threads: Schema.Array(OrchestratorMcpThreadListItem) }),
      );
      expect(full.threads).toMatchObject([{ threadId: boxThread, snoozed: false, pinned: false }]);
      yield* overLink("t3_project_list", Schema.Struct({ projects: Schema.Array(Project) }));

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
        receiverLabel: "Box",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);
      expect(first.structuredContent).not.toHaveProperty("next");

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);

      // An outside client here has no thread to wake, so it is told how to follow the run there.
      const outside = yield* a.callAsClient(
        "t3_thread_launch",
        {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
        },
        "full-access",
      );
      const { threadId, runId, next } = outside.structuredContent as Record<string, string>;
      expect(next).toContain(
        JSON.stringify({
          environmentId: box.environmentId,
          threadId,
          runId,
          untilDelegatedWorkSettled: true,
        }),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("registers a local artifact thread in the mapped peer project only", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("full-access");
      const artifact = {
        environmentId: box.environmentId,
        projectId: boxProject,
        artifactEnvironmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        kind: "report",
        title: "Laptop report",
        filePath: "/tmp/report.md",
      };
      const result = yield* a.call(artifact.threadId, "t3_project_library_register", artifact);
      expect(result.structuredContent).toMatchObject({
        projectId: boxProject,
        environmentId: laptop.environmentId,
        threadId: artifact.threadId,
      });
      const denied = yield* a.call(artifact.threadId, "t3_project_library_register", {
        ...artifact,
        projectId: foreignProject,
      });
      expect(failureOf(denied)).toMatchObject({ code: "capability_denied" });
      expect((yield* Ref.get(seen)).reads).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps thread reads, searches and writes in the caller's local or mapped project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("full-access");
      const call = (name: string, args: Record<string, unknown>) =>
        a.call("thread:laptop-full", name, args);
      for (const env of [{}, { environmentId: box.environmentId }]) {
        for (const [name, args] of [
          ["t3_coordinator_context_status", {}],
          ["t3_queue", { action: "list" }],
          ["t3_pending_request", { action: "list" }],
          ["t3_thread_transfer", { action: "status" }],
          ["t3_thread_configure", {}],
          ["t3_thread_organize", { action: "archive" }],
          ["t3_thread_read", {}],
          ["t3_thread_update", { action: "rename", title: "renamed" }],
          ["t3_thread_interrupt", {}],
          ["t3_workflow_stop", { subagentId: "node:test" }],
        ] as const) {
          const result = yield* call(name, { ...env, threadId: foreignThread, ...args });
          expect(failureOf(result), name).toMatchObject({ code: "capability_denied" });
        }
        const search = yield* call("t3_thread_search", { ...env, query: "private review" });
        expect(search.structuredContent).toMatchObject({ matches: [] });
        const denied = yield* call("t3_thread_search", {
          ...env,
          query: "private review",
          projectId: foreignProject,
        });
        expect(failureOf(denied)).toMatchObject({ code: "capability_denied" });
      }
      const merge = yield* call("t3_thread_transfer", {
        environmentId: box.environmentId,
        threadId: boxThread,
        targetThreadId: foreignThread,
        action: "merge_back",
      });
      expect(failureOf(merge)).toMatchObject({ code: "capability_denied" });
      const miss = yield* call("t3_queue", { threadId: "foreign-review", action: "list" });
      expect(failureOf(miss)).toMatchObject({ code: "thread_not_found" });
      expect(failureOf(miss).message).not.toContain(foreignThread);
      const recorded = yield* Ref.get(seen);
      expect(recorded.stops).toEqual([]);
      expect(recorded.reads.every((read) => read.limit === 1)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        ...Array.from({ length: 3 }, () => ({
          beforePosition: Infinity,
          limit: 1,
          view: "messages",
        })),
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // The link carries the full result, which an older version needs; the agent here gets it short.
      const item = {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "turn-item:box",
      };
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", item);
      expect(itemRead.structuredContent).toMatchObject({
        thread: { threadId: boxThread, title: expect.any(String), link: expect.any(String) },
      });
      expect(JSON.stringify(itemRead.structuredContent)).not.toContain('"runtimeMode"');
      const clientItemRead = yield* a.callAsClient("t3_thread_read", item);
      expect(clientItemRead.structuredContent).toMatchObject({ thread: { runtimeMode: "auto" } });

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("bounds a stalled t3_thread_wait response with a client-side timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { a } = yield* setupLinked("auto", { wait: { started, release } });

      const waiting = yield* a
        .call("thread:laptop-full", "t3_thread_wait", {
          environmentId: box.environmentId,
          threadId: boxThread,
          timeoutMs: 1_000,
        })
        .pipe(Effect.forkScoped);

      // Wait until the peer has received the request and is hanging before advancing the clock.
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.millis(31_000));
      const result = yield* Fiber.join(waiting);
      yield* Deferred.succeed(release, undefined);

      expect(failureOf(result)).toMatchObject({
        code: PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }).code,
        message: PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }).message,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("bounds a stalled t3_thread_read response with a client-side timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { a } = yield* setupLinked("auto", { read: { started, release } });

      const reading = yield* a
        .call("thread:laptop-full", "t3_thread_read", {
          environmentId: box.environmentId,
          threadId: boxThread,
        })
        .pipe(Effect.forkScoped);

      // Wait until the peer has received the read request and is hanging before advancing the clock.
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(60));
      const result = yield* Fiber.join(reading);
      yield* Deferred.succeed(release, undefined);

      expect(failureOf(result)).toMatchObject({
        code: PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }).code,
        message: PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }).message,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "auto-wakes a sleeping linked environment on explicit t3_thread_send while passive probes stay asleep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, b, seen } = yield* setupLinked("auto");
        const wakeCount = yield* Ref.make(0);
        const wakeUrl = yield* serveRaw(() =>
          Effect.gen(function* () {
            yield* Ref.update(wakeCount, (count) => count + 1);
            yield* Ref.set(b.asleep, false);
            return HttpServerResponse.empty({ status: 200 });
          }),
        );
        const secretCommandToken = "SUPER_SECRET_WAKE_TOKEN";
        const wakeScript = `/* ${secretCommandToken} */ fetch(${JSON.stringify(wakeUrl)}).then(r => process.exit(r.ok ? 0 : 1))`;
        yield* a.settings.updateSettings({
          peerLinkWakeCommands: {
            [box.environmentId]: {
              command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(wakeScript)}`,
              timeoutSeconds: 15,
            },
          },
        });
        yield* Ref.set(b.asleep, true);

        // 1) t3_environment_links reports hasWakeCommand: true without leaking the command or waking.
        const linksFiber = yield* a
          .call("thread:laptop-full", "t3_environment_links", {})
          .pipe(Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const listed = yield* Fiber.join(linksFiber);
        expect(listed.isError).toBe(false);
        expect(listed.structuredContent).toMatchObject({
          links: [
            {
              environmentId: box.environmentId,
              status: "unreachable",
              hasWakeCommand: true,
            },
          ],
        });
        expect(JSON.stringify(listed)).not.toContain(secretCommandToken);
        expect(yield* Ref.get(wakeCount)).toBe(0);

        // 2) orchestrator_capabilities targeting the sleeping peer must NOT trigger wakeCommand.
        const capsFiber = yield* a
          .call("thread:laptop-full", "orchestrator_capabilities", {
            environmentId: box.environmentId,
          })
          .pipe(Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const caps = yield* Fiber.join(capsFiber);
        expect(failureOf(caps)).toMatchObject({ code: "orchestration_error" });
        expect(yield* Ref.get(wakeCount)).toBe(0);

        // 3) Internal follower reads (PeerForwarding.readThread) and direct forwarding.call
        // without opt-in wakeIfUnreachable must NOT trigger wakeCommand.
        const followerReadFiber = yield* a.forwarding
          .readThread(a.scopeOf("thread:laptop-full"), box.environmentId, { threadId: boxThread })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        expect((yield* Fiber.join(followerReadFiber)).code).toBe("orchestration_error");
        expect(yield* Ref.get(wakeCount)).toBe(0);

        const defaultCallFiber = yield* a.forwarding
          .call(
            a.scopeOf("thread:laptop-full"),
            OrchestratorToolkit.tools.t3_thread_send,
            box.environmentId,
            {
              environmentId: box.environmentId,
              threadId: boxThread,
              message: "Background retry without opt-in wake.",
              clientRequestId: "wake-default-off-1",
            },
          )
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        expect((yield* Fiber.join(defaultCallFiber)).code).toBe("orchestration_error");
        expect(yield* Ref.get(wakeCount)).toBe(0);

        // A caller without a local project mapping may probe but cannot wake the box.
        const unmapped = yield* a
          .call(foreignThread, "t3_thread_read", {
            environmentId: box.environmentId,
            threadId: boxThread,
          })
          .pipe(Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        expect(failureOf(yield* Fiber.join(unmapped))).toMatchObject({
          code: "orchestration_error",
        });
        expect(yield* Ref.get(wakeCount)).toBe(0);

        // 4) Explicit MCP t3_thread_send opts in and wakes the sleeping peer.
        const sendFiber = yield* a
          .call("thread:laptop-full", "t3_thread_send", {
            environmentId: box.environmentId,
            threadId: boxThread,
            message: "Wake up and continue.",
            clientRequestId: "wake-send-1",
          })
          .pipe(Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const sent = yield* Fiber.join(sendFiber);
        expect(sent.isError).toBe(false);
        expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
        expect((yield* Ref.get(seen)).sends).toHaveLength(1);
        expect(yield* Ref.get(wakeCount)).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "deduplicates wakeCommand across concurrent t3_thread_send, t3_thread_read, and ensureReachable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, b, seen } = yield* setupLinked("auto");
        const wakeCount = yield* Ref.make(0);
        const wakeEntered = yield* Deferred.make<void>();
        const releaseWake = yield* Deferred.make<void>();
        const wakeUrl = yield* serveRaw(() =>
          Effect.gen(function* () {
            yield* Ref.update(wakeCount, (count) => count + 1);
            yield* Deferred.succeed(wakeEntered, undefined);
            yield* Deferred.await(releaseWake);
            yield* Ref.set(b.asleep, false);
            return HttpServerResponse.empty({ status: 200 });
          }),
        );
        const wakeScript = `fetch(${JSON.stringify(wakeUrl)}).then(r => process.exit(r.ok ? 0 : 1))`;
        yield* a.settings.updateSettings({
          peerLinkWakeCommands: {
            [box.environmentId]: {
              command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(wakeScript)}`,
              timeoutSeconds: 15,
            },
          },
        });
        yield* Ref.set(b.asleep, true);

        const sendFiber = yield* a
          .call("thread:laptop-full", "t3_thread_send", {
            environmentId: box.environmentId,
            threadId: boxThread,
            message: "Concurrent send while waking.",
            clientRequestId: "wake-concurrent-send-1",
          })
          .pipe(Effect.forkScoped);
        const readFiber = yield* a
          .call("thread:laptop-full", "t3_thread_read", {
            environmentId: box.environmentId,
            threadId: boxThread,
          })
          .pipe(Effect.forkScoped);
        const ensureFiber = yield* a.links
          .ensureReachable(box.environmentId)
          .pipe(Effect.forkScoped);

        // Wait for all three initial probes to hit the sleeping peer, then expire them together.
        yield* Queue.take(b.unanswered);
        yield* Queue.take(b.unanswered);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        yield* Deferred.await(wakeEntered);
        yield* Deferred.succeed(releaseWake, undefined);

        const [sent, read, ensured] = yield* Effect.all([
          Fiber.join(sendFiber),
          Fiber.join(readFiber),
          Fiber.join(ensureFiber),
        ]);
        expect(sent.isError).toBe(false);
        expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
        expect(read.isError).toBe(false);
        expect(read.structuredContent).toMatchObject({ thread: { threadId: boxThread } });
        expect(ensured).toMatchObject({ woke: true, link: { environmentId: box.environmentId } });
        expect((yield* Ref.get(seen)).sends).toHaveLength(1);
        // Both tools verify the target project before forwarding.
        const reads = (yield* Ref.get(seen)).reads;
        expect(reads.filter((r) => r.limit === 1)).toHaveLength(2);
        expect(reads.filter((r) => r.limit === 10)).toHaveLength(1);
        expect(yield* Ref.get(wakeCount)).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("forwards questionCursor and approvalCursor via PeerForwardingWaitOptions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const waitOptions: PeerForwarding.PeerForwardingWaitOptions = {
        questionCursor: "question-cursor-hash",
        approvalCursor: "approval-cursor-hash",
      };
      yield* Effect.gen(function* () {
        const forwarding = yield* PeerForwarding.PeerForwarding;
        return yield* forwarding.waitForThread(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "client:test",
            thread: undefined,
            client: { sessionId: "test", label: "Test", access: "full-access" },
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          box.environmentId,
          { threadId: boxThread, timeoutMs: 1_000 },
          waitOptions,
        );
      }).pipe(
        Effect.provide(
          PeerForwarding.layer.pipe(
            Layer.provide(
              layerOrchestrationCore("peer-forwarding-wait-options").pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          ),
        ),
        Effect.provideContext(linking),
      );

      expect((yield* Ref.get(seen)).waits).toEqual([
        expect.objectContaining({
          threadId: boxThread,
          questionCursor: "question-cursor-hash",
          approvalCursor: "approval-cursor-hash",
        }),
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "forwards t3_project_history_search to the paired peer project and enforces project isolation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupLinked("auto");

        // Seed a remote project memory on Box under the paired project.
        const upserted = yield* a.call("thread:laptop-full", "t3_project_memory_upsert", {
          environmentId: box.environmentId,
          projectId: boxProject,
          category: "decision",
          title: "跨机历史检索约定",
          content: "在云端环境也支持按项目检索历史会话与项目记忆。",
        });
        expect(upserted.isError, JSON.stringify(upserted.content)).toBe(false);

        // Omitting projectId resolves the paired remote project automatically.
        const searched = yield* a.call("thread:laptop-full", "t3_project_history_search", {
          environmentId: box.environmentId,
          query: "跨机历史检索",
        });
        expect(searched.isError, JSON.stringify(searched.content)).toBe(false);
        expect(searched.structuredContent).toMatchObject({
          environmentId: box.environmentId,
          projectId: boxProject,
        });
        const hits = (
          searched.structuredContent as { hits: Array<{ source: string; title: string }> }
        ).hits;
        expect(
          hits.some((hit) => hit.source === "memory" && hit.title === "跨机历史检索约定"),
        ).toBe(true);

        // Passing an unrelated remote projectId is denied by peerProject isolation.
        const denied = yield* a.call("thread:laptop-full", "t3_project_history_search", {
          environmentId: box.environmentId,
          projectId: foreignProject,
          query: "private",
        });
        expect(denied.isError).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const decodeLegacyThreadReadResult = Schema.decodeEffect(OrchestratorMcpThreadReadResult);
const decodeLegacyProjectContextReadResult = Schema.decodeEffect(
  ProjectContextToolkit.tools.t3_project_context_read.successSchema,
);

it.effect("retries t3_thread_read without verbose when a pre-#84 peer rejects it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      expect(
        PeerForwarding.refusesVerbose({
          code: "invalid_request",
          message:
            "Invalid parameters for tool 't3_thread_read': Unknown argument \"verbose\". Accepted arguments: threadId, limit.",
        }),
      ).toBe(true);
      expect(
        PeerForwarding.refusesVerbose({
          code: "invalid_request",
          message:
            'Invalid parameters for tool \'t3_thread_read\': Unknown arguments "beforePosition", "verbose". Accepted arguments: threadId, limit.',
        }),
      ).toBe(true);
      expect(
        PeerForwarding.refusesVerbose({
          code: "invalid_request",
          message:
            "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"verbose\"]",
        }),
      ).toBe(true);

      const fullReadResult = {
        thread: {
          threadId: boxThread,
          projectId: boxProject,
          title: "Legacy peer thread",
          createdBy: "user",
          creationSource: "web",
          status: "idle",
          latestRunId: null,
          lastErrorClass: null,
          lastErrorCode: null,
          usageLimitResetAt: null,
          activeRunId: null,
          providerInstanceId: "codex",
          model: "gpt-5.4",
          runtimeMode: "auto",
          interactionMode: "default",
          linkedPullRequest: null,
          titleRegeneration: null,
          branch: null,
          worktreePath: null,
          parentThreadId: null,
          relationshipToParent: null,
          runCount: 0,
          itemCount: 1,
          pendingRequestCount: 0,
          archived: false,
          settled: false,
          settledAt: null,
          snoozed: false,
          snoozedUntil: null,
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
        recentRuns: [],
        items: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: boxThread,
            itemId: "item-0",
            runId: null,
            messageId: null,
            createdBy: "user",
            creationSource: "web",
            type: "user_message",
            status: "completed",
            title: null,
            text: "Hello from legacy peer",
            textTruncated: false,
            updatedAt: "2026-10-18T00:00:00.000Z",
          },
        ],
        nextPosition: null,
        hasMore: false,
      } as const;

      const runWithLegacyPeer = (rejectBeforePosition: boolean) =>
        Effect.gen(function* () {
          const sentArgs: Array<Record<string, unknown>> = [];
          const mockPeerClient = Layer.succeed(
            PeerMcpClient.PeerMcpClient,
            PeerMcpClient.PeerMcpClient.of({
              call: (input) => {
                sentArgs.push(input.arguments);
                const unknown = [
                  ...(rejectBeforePosition && "beforePosition" in input.arguments
                    ? ['"beforePosition"']
                    : []),
                  ...("verbose" in input.arguments ? ['"verbose"'] : []),
                ];
                if (unknown.length > 0) {
                  return Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: `Invalid parameters for tool 't3_thread_read': Unknown argument${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}. Accepted arguments: threadId, limit.`,
                    }),
                  );
                }
                return decodeLegacyThreadReadResult(fullReadResult).pipe(
                  Effect.map((result) => result as never),
                  Effect.orDie,
                );
              },
            }),
          );
          const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: laptop.environmentId,
            requestNamespace: "client:legacy-test",
            thread: undefined,
            client: { sessionId: "test", label: "Test", access: "full-access" },
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const result = yield* Effect.gen(function* () {
            const forwarding = yield* PeerForwarding.PeerForwarding;
            // 1. verbose: true is stripped before hitting the peer (single round-trip on pre-#84 peer).
            const verboseTrueRes = yield* forwarding.call(
              scope,
              OrchestratorToolkit.tools.t3_thread_read,
              box.environmentId,
              { environmentId: box.environmentId, threadId: boxThread, verbose: true },
            );
            // 2. verbose: false hits pre-#84 rejection and retries without verbose.
            const verboseFalseRes = yield* forwarding.call(
              scope,
              OrchestratorToolkit.tools.t3_thread_read,
              box.environmentId,
              { environmentId: box.environmentId, threadId: boxThread, verbose: false },
            );
            return { verboseTrueRes, verboseFalseRes };
          }).pipe(
            Effect.provide(
              PeerForwarding.layer.pipe(
                Layer.provide(mockPeerClient),
                Layer.provide(
                  layerOrchestrationCore("peer-forwarding-legacy-verbose").pipe(
                    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                  ),
                ),
              ),
            ),
            Effect.provideContext(linking),
          );
          return { sentArgs, ...result };
        });

      // Pre-#84 peer that supports beforePosition but rejects verbose:
      const pre84 = yield* runWithLegacyPeer(false);
      expect(pre84.verboseTrueRes.thread.createdBy).toBe("user");
      expect(pre84.verboseFalseRes.thread.threadId).toBe(boxThread);
      expect(pre84.sentArgs).toEqual([
        { threadId: boxThread, beforePosition: Number.MAX_SAFE_INTEGER },
        { threadId: boxThread, beforePosition: Number.MAX_SAFE_INTEGER, verbose: false },
        { threadId: boxThread, beforePosition: Number.MAX_SAFE_INTEGER },
      ]);

      // Even older peer that rejects both beforePosition and verbose:
      const older = yield* runWithLegacyPeer(true);
      expect(older.verboseTrueRes.thread.createdBy).toBe("user");
      expect(older.verboseFalseRes.thread.threadId).toBe(boxThread);
      expect(older.sentArgs).toEqual([
        { threadId: boxThread, beforePosition: Number.MAX_SAFE_INTEGER },
        { threadId: boxThread },
        { threadId: boxThread, beforePosition: Number.MAX_SAFE_INTEGER, verbose: false },
        { threadId: boxThread },
      ]);
    }),
  ),
);

it.effect(
  "partitions t3_project_context_read ids before forwarding for pre-#84 peers, enforces max IDs, and short-circuits unknown-only reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sentCalls: Array<{
          readonly tool: string;
          readonly arguments: Record<string, unknown>;
        }> = [];
        const mockPeerClient = Layer.succeed(
          PeerMcpClient.PeerMcpClient,
          PeerMcpClient.PeerMcpClient.of({
            call: (input) => {
              sentCalls.push({ tool: input.tool, arguments: input.arguments });
              if ("ids" in input.arguments) {
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message:
                      "Invalid parameters for tool 't3_project_context_read': Unknown argument \"ids\". Accepted arguments: environmentId, projectId, memoryIds, libraryItemIds, includeInstructions.",
                  }),
                );
              }
              return decodeLegacyProjectContextReadResult({
                projectId: (input.arguments.projectId as ProjectId | undefined) ?? boxProject,
                ...(input.arguments.includeInstructions === true
                  ? { instructions: "Remote instructions." }
                  : {}),
                memories: [],
                libraryItems: [],
                missingIds: ["pmem_remote_missing"],
              }).pipe(
                Effect.map((result) => result as never),
                Effect.orDie,
              );
            },
          }),
        );

        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        const core = layerOrchestrationCore("peer-forwarding-legacy-context-read").pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const projectContext = ProjectContextService.layer.pipe(
          Layer.provide(core),
          Layer.provide(NodeCrypto.layer),
        );
        const forwardingLayer = PeerForwarding.layer.pipe(
          Layer.provide(mockPeerClient),
          Layer.provide(core),
          Layer.provide(Layer.succeedContext(linking)),
        );
        const env = yield* Layer.build(Layer.mergeAll(core, projectContext, forwardingLayer));
        const dependencies = Layer.succeedContext(env);
        const toolkit = yield* ProjectContextToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectContextHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const clientScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:legacy-ctx",
          thread: undefined,
          client: { sessionId: "test", label: "Test", access: "full-access" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const readRemote = (
          input: Parameters<typeof toolkit.handle<"t3_project_context_read">>[1],
        ) =>
          toolkit.handle("t3_project_context_read", input).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => items.at(-1)),
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
            Effect.provide(dependencies),
          );

        // 1. Mixed `ids` splits into memoryIds/libraryItemIds, strips `ids`, and merges unknownIds into missingIds.
        const mixed = yield* readRemote({
          environmentId: box.environmentId,
          projectId: boxProject,
          memoryIds: [ProjectMemoryId.make("m_existing")],
          ids: ["m_existing", "pmem_legacy1", "lib_item1", "plib_legacy2", "bogus_prefix"],
        });
        expect(mixed?.isFailure).toBe(false);
        if (mixed && !mixed.isFailure && "missingIds" in mixed.result) {
          expect(mixed.result.missingIds).toEqual(["pmem_remote_missing", "bogus_prefix"]);
        }
        expect(sentCalls).toEqual([
          {
            tool: "t3_project_context_read",
            arguments: {
              projectId: boxProject,
              memoryIds: ["m_existing", "pmem_legacy1"],
              libraryItemIds: ["lib_item1", "plib_legacy2"],
            },
          },
        ]);

        // 2. Exceeding PROJECT_CONTEXT_READ_MAX_IDS after merging fails with invalid_request without calling peer.
        const tooManyMemories = yield* readRemote({
          environmentId: box.environmentId,
          projectId: boxProject,
          memoryIds: Array.from({ length: 15 }, (_, i) => ProjectMemoryId.make(`m_a_${i}`)),
          ids: Array.from({ length: PROJECT_CONTEXT_READ_MAX_IDS - 14 }, (_, i) => `pmem_b_${i}`),
        });
        expect(tooManyMemories?.isFailure).toBe(true);
        if (tooManyMemories?.isFailure && "code" in tooManyMemories.result) {
          expect(tooManyMemories.result.code).toBe("invalid_request");
        }
        const tooManyLibraries = yield* readRemote({
          environmentId: box.environmentId,
          projectId: boxProject,
          libraryItemIds: Array.from({ length: 15 }, (_, i) =>
            ProjectLibraryItemId.make(`lib_a_${i}`),
          ),
          ids: Array.from({ length: PROJECT_CONTEXT_READ_MAX_IDS - 14 }, (_, i) => `plib_b_${i}`),
        });
        expect(tooManyLibraries?.isFailure).toBe(true);
        if (tooManyLibraries?.isFailure && "code" in tooManyLibraries.result) {
          expect(tooManyLibraries.result.code).toBe("invalid_request");
        }
        expect(sentCalls).toHaveLength(1);

        // 3. Unknown-only `ids` without includeInstructions short-circuits locally without calling peer.
        const unknownOnly = yield* readRemote({
          environmentId: box.environmentId,
          projectId: boxProject,
          ids: ["bogus_one", "bogus_two"],
        });
        expect(unknownOnly?.isFailure).toBe(false);
        if (unknownOnly && !unknownOnly.isFailure && "missingIds" in unknownOnly.result) {
          expect(unknownOnly.result).toEqual({
            projectId: boxProject,
            memories: [],
            libraryItems: [],
            missingIds: ["bogus_one", "bogus_two"],
          });
        }
        expect(sentCalls).toHaveLength(1);

        // 4. Unknown-only `ids` without projectId returns target_required without calling peer.
        const missingProject = yield* readRemote({
          environmentId: box.environmentId,
          ids: ["bogus_only"],
        });
        expect(missingProject?.isFailure).toBe(true);
        if (missingProject?.isFailure && "code" in missingProject.result) {
          expect(missingProject.result.code).toBe("target_required");
        }
        expect(sentCalls).toHaveLength(1);

        // 5. Unknown-only `ids` WITH includeInstructions still forwards (without `ids`) and appends unknownIds.
        const withInstructions = yield* readRemote({
          environmentId: box.environmentId,
          projectId: boxProject,
          ids: ["bogus_with_instr"],
          includeInstructions: true,
        });
        expect(withInstructions?.isFailure).toBe(false);
        if (
          withInstructions &&
          !withInstructions.isFailure &&
          "missingIds" in withInstructions.result
        ) {
          expect(withInstructions.result.instructions).toBe("Remote instructions.");
          expect(withInstructions.result.missingIds).toEqual([
            "pmem_remote_missing",
            "bogus_with_instr",
          ]);
        }
        expect(sentCalls).toHaveLength(2);
        expect(sentCalls[1]).toEqual({
          tool: "t3_project_context_read",
          arguments: {
            projectId: boxProject,
            includeInstructions: true,
          },
        });
      }),
    ),
);
