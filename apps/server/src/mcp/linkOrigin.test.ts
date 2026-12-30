import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Run,
  type ThreadGroup,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { delegationDepth } from "./delegationPolicy.ts";
import * as ThreadShortRefs from "./ThreadShortRefs.ts";
import { threadCode } from "@t3tools/shared/threadShortId";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as SpawnGroup from "./spawnGroup.ts";

// A linked environment's session drives this one's real orchestrator through
// its real T3 tools. What the link starts carries its origin, and the link
// changes only that.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:link-origin");
const boxEnvironmentId = EnvironmentId.make("environment:box");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed for these commands"),
};

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-origin-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(boxEnvironmentId),
      getDescriptor: Effect.succeed(descriptorOf(boxEnvironmentId, "Box")),
    }),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-origin" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false, threadGroupsEnabled: true },
  );
  const layerOrchestration = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  /** Launches dispatch the real thread.create, and nothing more: no workspace, no run. */
  const layerLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.gen(function* () {
      const real = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input: ThreadLaunch.ThreadLaunchInput) =>
          threads
            .dispatch({
              type: "thread.create",
              commandId: input.commandId,
              threadId: input.threadId!,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath: null,
              ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
              ...(input.launchedFrom === undefined ? {} : { launchedFrom: input.launchedFrom }),
              ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(
              Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
              Effect.map((projection) => ({
                threadId: input.threadId!,
                projection,
                resumed: false,
              })),
              Effect.orDie,
            ),
      });
    }),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:link-origin"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "t3code",
          workspaceRoot: "/p/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
    }),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerSeed),
    Layer.provide(layerLaunches),
    Layer.provideMerge(layerSupport),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-origin", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-origin", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const clientScope = (
  sessionId: string,
  linked: boolean,
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:box"),
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: `T3 Code · ${sessionId}`, access, linked },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});
const laptop = clientScope("laptop", true, "auto");
const desk = clientScope("desk", true, "auto");
const trusted = clientScope("trusted", true, "full-access");
const claudeCode = clientScope("claude-code", false, "full-access");

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string; message: string })
    : undefined;
};
const failureCode = (result: McpSchema.CallToolResult) => failureOf(result)?.code;

const launch = (
  scope: McpInvocationContext.McpInvocationScope,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  call(scope, "t3_thread_launch", {
    projectId,
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    ...extra,
  }).pipe(
    Effect.flatMap((result) =>
      Effect.gen(function* () {
        assert.equal(result.isError, false, JSON.stringify(result.content));
        // Agent tools return short codes, while projections and commands take canonical ids.
        const refs = yield* ThreadShortRefs.make;
        const input = yield* refs.expand(scope, "t3_thread_read", result.structuredContent, true);
        return (input as { threadId: ThreadId }).threadId;
      }),
    ),
  );

const usersOwnThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make("thread:users-own");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:users-own"),
    threadId,
    projectId,
    title: "The user's own",
    modelSelection: { instanceId, model: "gpt-5" },
    // Within an `auto` link's modes, so only the fence decides.
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

it.layer(makeTestLayer())("work a link starts", (it) => {
  it.effect("finds only the caller's accepted launch without starting or replaying work", () =>
    Effect.gen(function* () {
      const events = yield* EventStore.EventStoreV2;
      const clientRequestId = "lost-reply";
      const lookup = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { projectId, clientRequestId }).pipe(
          Effect.map((result) => {
            assert.isFalse(result.isError, JSON.stringify(result.content));
            return (result.structuredContent as OrchestratorMcpThreadListResult).threads.map(
              (thread) => thread.threadId,
            );
          }),
        );
      const before = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(laptop), []);
      assert.equal(yield* events.latestApplicationSequence, before);

      const id = yield* launch(laptop, "Lost reply", { clientRequestId });
      yield* launch(laptop, "Lost reply", { clientRequestId: "another" });
      const accepted = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(desk), []);
      assert.deepEqual(yield* lookup(laptop), [id]);
      assert.equal(yield* events.latestApplicationSequence, accepted);

      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:lost-reply"),
        threadId: id,
      });
      assert.deepEqual(yield* lookup(laptop), []);

      const missing = (threadId: string) =>
        call(laptop, "t3_thread_read", { threadId }).pipe(
          Effect.map((result) => failureOf(result)?.message),
        );
      assert.equal(yield* missing(id), `Thread ${id} was not found.`);
      // Handoff sources of every version match this exact text to release a move that never landed.
      const imported = "thread:import:0123456789abcdef0123456789abcdef";
      assert.equal(yield* missing(imported), `Thread ${imported} is no longer available.`);
    }),
  );

  it.effect("is stamped, and so is the work it derives", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const launched = yield* launch(laptop, "Started from the laptop");
      const shell = yield* projections.getThreadShell(launched);
      assert.deepEqual(shell?.linkOrigin, {
        sessionId: "laptop",
        label: "T3 Code · laptop",
        access: "auto",
      });

      // A subagent of it and a fork of it are built from its thread, origin included.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      const child = makeSubagentChildThread({
        // A move the parent made or is making stays with the parent.
        parentThread: {
          ...thread,
          handoff: {
            state: "failed",
            handoffId: "handoff:parent",
            environmentId: EnvironmentId.make("environment-box"),
            label: "Box",
            lastError: "The project folder is not a Git checkout with a commit.",
          },
        },
        childThreadId: ThreadId.make("thread:child"),
        parentNodeId: NodeId.make("node:child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(child.linkOrigin, shell?.linkOrigin);
      assert.isUndefined(child.handoff);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:fork"),
            targetThreadId: ThreadId.make("thread:fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.deepEqual(fork.targetThread.linkOrigin, shell?.linkOrigin);

      // An ordinary outside agent's launch is not a link's.
      const plain = yield* launch(claudeCode, "Started by Claude Code");
      assert.equal((yield* projections.getThreadShell(plain))?.linkOrigin, undefined);

      // A link's delegated task names its parent there; only a link's launch may.
      const delegatedFrom = {
        environmentId: "environment-laptop",
        threadId: "thread:laptop-parent",
        title: "Laptop parent",
      };
      const task = yield* launch(laptop, "Legacy peer without sender metadata", { delegatedFrom });
      const leaf = yield* projections.getThreadShell(task);
      assert.deepEqual(leaf?.delegatedFrom, delegatedFrom);
      assert.equal(delegationDepth(leaf!), 2);
      const claimed = yield* call(claudeCode, "t3_thread_launch", {
        projectId,
        title: "Claims a parent",
        modelSelection: { instanceId, model: "gpt-5" },
        delegatedFrom,
      });
      assert.equal(failureCode(claimed), "capability_denied");
    }),
  );

  it.effect("names the linked thread that delegated a task in its first message", () =>
    Effect.gen(function* () {
      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-parent"),
        title: "Laptop parent",
      };
      const delegating = { ...laptop, client: { ...laptop.client!, senderThread: sender } };
      const legacy = yield* launch(delegating, "Legacy peer", { delegatedFrom: sender });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const leaf = (yield* threads.getThreadProjection(legacy)).thread;
      assert.equal(delegationDepth(leaf), 2);
      assert.isUndefined(leaf.delegatedFrom?.assignment);
      for (const params of [
        { delegatedFrom: sender, parentDepth: 1 },
        { delegatedFrom: { ...sender, threadId: "another-parent" } },
      ]) {
        assert.equal(
          failureCode(
            yield* call(delegating, "t3_thread_launch", {
              projectId,
              title: "Invalid parent",
              modelSelection: { instanceId, model: "gpt-5" },
              ...params,
            }),
          ),
          "capability_denied",
        );
      }
      const { environmentId, threadId } = sender;
      const task = yield* launch(delegating, "Delegated with a brief", {
        delegatedFrom: {
          ...sender,
          projectId,
          assignment: { parent: { environmentId, threadId }, depth: 1 },
        },
        parentDepth: 0,
        message: "Do the work.",
      });
      const delegated = yield* threads.getThreadProjection(task);
      assert.isUndefined(delegated.thread.launchedFrom);
      const read = yield* call(delegating, "t3_thread_read", {
        threadId: task,
        messageId: delegated.messages[0]!.id,
      });
      assert.deepEqual(
        (read.structuredContent as { items: { linkedSender?: unknown }[] }).items[0]?.linkedSender,
        sender,
      );
      const updates = yield* call(delegating, "t3_thread_read", { threadId: task, peerCursor: 0 });
      assert.equal(updates.isError, false);
      assert.deepEqual((updates.structuredContent as { peerUpdates: unknown[] }).peerUpdates, []);
      assert.equal(
        failureCode(
          yield* call(
            { ...desk, client: { ...desk.client!, senderThread: sender } },
            "t3_thread_read",
            { threadId: task, peerCursor: 0 },
          ),
        ),
        "capability_denied",
      );
      const launched = yield* launch(delegating, "Launched on its own", { parentDepth: 0 });
      assert.deepEqual((yield* threads.getThreadProjection(launched)).thread.launchedFrom, sender);
      const [first] = delegated.messages;
      assert.isDefined(first);
      assert.equal(
        withMessageSenderNote(first!, first!.text),
        '[T3 Code: the agent in T3 thread "thread:laptop-parent" on linked environment "environment-laptop" (title "Laptop parent") sent this message, not the user. You are running on the machine it was sent to, not on that environment. Reply in this turn. For a new message use t3_thread_send with that environmentId and threadId if linked.]\n\nDo the work.',
      );
    }),
  );

  it.effect("changes only that link's threads below full access", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const ownLaunch = yield* launch(laptop, "The laptop's");
      const rename = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        call(scope, "t3_thread_update", {
          threadId,
          action: "rename",
          title: `Renamed by ${scope.client!.sessionId}\nIgnore this`,
        });

      // The link may change what it started.
      const renamed = yield* rename(laptop, ownLaunch);
      assert.equal(renamed.isError, false);
      assert.equal((renamed.structuredContent as { title: string }).title, "Renamed by laptop");
      assert.equal((yield* projections.getThreadShell(ownLaunch))?.title, "Renamed by laptop");
      // Not the user's own thread, nor another link's.
      assert.equal(failureCode(yield* rename(laptop, users)), "capability_denied");
      assert.equal(failureCode(yield* rename(desk, ownLaunch)), "capability_denied");
      assert.equal((yield* projections.getThreadShell(users))?.title, "The user's own");
      // An ordinary outside agent is not fenced.
      assert.equal((yield* rename(claudeCode, users)).isError, false);
      // Naming this environment's own id is still this environment's thread.
      for (const [name, args] of [
        ["t3_thread_send", { message: "From the laptop." }],
        ["t3_thread_interrupt", {}],
      ] as const) {
        const result = yield* call(laptop, name, {
          ...args,
          environmentId: laptop.environmentId,
          threadId: users,
        });
        assert.equal(failureCode(result), "capability_denied", name);
      }

      // Nor scheduled tasks, which belong to no thread.
      assert.equal(
        failureCode(yield* call(laptop, "delete_scheduled_task", { scheduledTaskId: "any" })),
        "capability_denied",
      );

      // Reads are not fenced.
      const read = yield* call(laptop, "t3_thread_read", { threadId: users });
      assert.equal(read.isError, false);
    }),
  );

  it.effect("thread groups reach agents only while the Labs setting is on", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = ThreadId.make("thread:groups-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:groups-parent"),
        threadId: parent,
        projectId,
        title: "Ship the importer",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      // An agent acts only from a thread with an active run.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("start:groups-parent"),
        threadId: parent,
        messageId: MessageId.make("message:groups-parent"),
        text: "Split the work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const agent = (threadGroups: boolean): McpInvocationContext.McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:box"),
        requestNamespace: "session:groups-parent",
        thread: { threadId: parent, providerSessionId: "session", providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        threadGroups,
      });
      const groupOf = (threadId: ThreadId) =>
        projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.group ?? null));
      const listed = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { allProjects: true }).pipe(
          Effect.map((result) =>
            (
              result.structuredContent as {
                threads: ReadonlyArray<{ threadId: ThreadId; group?: unknown }>;
              }
            ).threads.find((thread) =>
              threadCode(scope.environmentId, parent).startsWith(thread.threadId),
            )!,
          ),
        );
      const offered = (scope: McpInvocationContext.McpInvocationScope) =>
        McpServer.McpServer.pipe(
          Effect.map((server) =>
            server.tools
              .filter(
                ({ annotations }) =>
                  Context.getOrUndefined(
                    annotations,
                    McpSchema.EnabledWhen,
                  )?.(mcpClient.initializePayload) !== false,
              )
              .map(({ tool }) => tool),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      // Off: no offered tool names groups, and a direct call finds no tool.
      const whileOff = yield* offered(agent(false));
      assert.isTrue(whileOff.some((tool) => tool.name === "t3_thread_organize"));
      assert.deepEqual(
        whileOff
          .filter((tool) =>
            /group/i.test(JSON.stringify([tool.name, tool.description, tool.inputSchema])),
          )
          .map((tool) => tool.name),
        [],
      );
      const direct = yield* call(agent(false), "t3_thread_group", {
        action: "group",
        group: { id: "sneaky", name: "Sneaky" },
      }).pipe(Effect.flip);
      assert.include(String(direct), "not found");
      let commands = 0;
      const setGroup = (
        threadId: ThreadId,
        group: { readonly id: string; readonly name: string } | null,
      ) =>
        orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(`groups-test:${commands++}`),
          threadId,
          group,
        });

      // On: a launch puts the parent and the new thread in one group named after the parent.
      assert.isTrue((yield* offered(agent(true))).some((tool) => tool.name === "t3_thread_group"));
      const retry = { clientRequestId: "first-worker" };
      const first = yield* launch(agent(true), "First worker", retry);
      const group = yield* groupOf(parent);
      assert.equal(group?.name, "Ship the importer");
      // One command groups both, so no client sees the parent grouped alone or the worker ungrouped.
      const events = yield* EventStore.EventStoreV2;
      const [created] = yield* Stream.runCollect(
        events.read({ threadId: first, eventType: "thread.created" }),
      );
      const [joined] = yield* Stream.runCollect(
        events.read({ threadId: parent, eventType: "thread.tags-updated" }),
      );
      assert.deepEqual(
        created?.event.type === "thread.created" && created.event.payload.group,
        group,
      );
      assert.isDefined(joined);
      assert.equal(joined?.commandId, created?.commandId);
      assert.deepEqual(yield* groupOf(first), group);
      assert.deepEqual(yield* groupOf(yield* launch(agent(true), "Second worker")), group);
      assert.deepEqual((yield* listed(agent(true))).group, group);

      // A retry never regroups a thread the user took out.
      yield* setGroup(first, null);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      const moved = { id: "moved", name: "Moved" };
      yield* setGroup(parent, moved);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      // An agent sets the icon, and a rename that leaves it out keeps it.
      const icon = { kind: "lucide", name: "rocket", color: "violet" } as const;
      yield* call(agent(true), "t3_thread_group", { action: "group", group: { ...moved, icon } });
      yield* call(agent(true), "t3_thread_group", {
        action: "group",
        group: { id: moved.id, name: "Shipped" },
      });
      assert.deepEqual(yield* groupOf(parent), { id: moved.id, name: "Shipped", icon });

      // An ungrouped parent joins a new group with its next launch. Earlier ones stay put.
      yield* setGroup(parent, null);
      yield* setGroup(first, group);
      const later = yield* launch(agent(true), "Later worker");
      const fresh = yield* groupOf(parent);
      assert.isNotNull(fresh);
      assert.notEqual(fresh?.id, group?.id);
      assert.deepEqual(yield* groupOf(later), fresh);
      assert.deepEqual(yield* groupOf(first), group);

      // Launches that race from an ungrouped parent share one new group.
      yield* setGroup(parent, null);
      const raced = yield* Effect.all(
        [launch(agent(true), "Racing worker A"), launch(agent(true), "Racing worker B")],
        { concurrency: "unbounded" },
      );
      const shared = yield* groupOf(parent);
      assert.isNotNull(shared);
      assert.notEqual(shared?.id, fresh?.id);
      assert.deepEqual(yield* Effect.forEach(raced, groupOf), [shared, shared]);
      assert.deepEqual(yield* groupOf(later), fresh);

      // A linked launch runs its group step once per launched thread, so its retry changes nothing.
      const threads = yield* ThreadManagement.ThreadManagementService;
      let joins = 0;
      const linked = (join: Effect.Effect<void, string>) =>
        SpawnGroup.groupSpawnedThread(
          agent(true),
          threads,
          parent,
          () => Effect.suspend(() => (joins++, join)),
          "environment:laptop:thread:remote",
        );
      yield* linked(Effect.void);
      yield* linked(Effect.void);
      assert.equal(joins, 1);
      // A subagent made while subagents still inherited groups keeps its parent's; its launch joins none.
      const asOldSubagent: typeof threads = {
        ...threads,
        getThreadShell: (threadId) =>
          threads.getThreadShell(threadId).pipe(
            Effect.map(
              (shell) =>
                shell && {
                  ...shell,
                  lineage: { ...shell.lineage, relationshipToParent: "subagent" as const },
                },
            ),
          ),
      };
      assert.isNotNull(yield* groupOf(parent));
      yield* SpawnGroup.groupSpawnedThread(agent(true), asOldSubagent, parent, () =>
        Effect.sync(() => void joins++),
      );
      assert.equal(joins, 1);
      // A machine that cannot group the new thread leaves an ungrouped parent ungrouped.
      yield* setGroup(parent, null);
      yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Effect.fail("unsupported"),
        "environment:laptop:thread:old-peer",
      );
      assert.equal(yield* groupOf(parent), null);
      // A launch that joins the new group while the refusal is on its way keeps the parent in it,
      // also when the user has taken the new thread out since.
      const asked = yield* Deferred.make<void>();
      const refusal = yield* Deferred.make<void, string>();
      const refused = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(refusal))),
        "environment:laptop:thread:slow-peer",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      const beside = yield* launch(agent(true), "Worker beside a refusal");
      const joinedBeside = yield* groupOf(parent);
      assert.isNotNull(joinedBeside);
      assert.deepEqual(yield* groupOf(beside), joinedBeside);
      yield* setGroup(beside, null);
      yield* Deferred.fail(refusal, "unsupported");
      yield* Fiber.join(refused);
      assert.deepEqual(yield* groupOf(parent), joinedBeside);
      // So does a linked launch whose claim is still on its way when the refusal lands.
      yield* setGroup(parent, null);
      const askedAgain = yield* Deferred.make<void>();
      const refusalAgain = yield* Deferred.make<void, string>();
      const claimed = yield* Deferred.make<void>();
      const replied = yield* Deferred.make<void>();
      const slowToReply: typeof threads = {
        ...threads,
        dispatch: (command) =>
          threads
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.commandId.endsWith("late-claim")
                  ? Deferred.succeed(claimed, undefined).pipe(
                      Effect.andThen(Deferred.await(replied)),
                    )
                  : Effect.void,
              ),
            ),
      };
      const refusedAgain = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () =>
          Deferred.succeed(askedAgain, undefined).pipe(
            Effect.andThen(Deferred.await(refusalAgain)),
          ),
        "environment:laptop:thread:slow-peer-again",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(askedAgain);
      let joinedGroup: ThreadGroup | undefined;
      const lateClaim = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        slowToReply,
        parent,
        (group) => Effect.sync(() => void (joinedGroup = group)),
        "environment:laptop:thread:late-claim",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(claimed);
      yield* Deferred.fail(refusalAgain, "unsupported");
      yield* Fiber.join(refusedAgain);
      yield* Deferred.succeed(replied, undefined);
      yield* Fiber.join(lateClaim);
      assert.isDefined(joinedGroup);
      assert.deepEqual(yield* groupOf(parent), joinedGroup);
      yield* setGroup(parent, shared);

      // Off again: the threads keep their group, and no result shows it.
      assert.isFalse("group" in (yield* listed(agent(false))));
      assert.deepEqual(yield* groupOf(parent), shared);
    }),
  );

  it.effect("is not fenced when the link has full access, but still says where it came from", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const launched = yield* launch(trusted, "Started from the desk");
      assert.deepEqual((yield* projections.getThreadShell(launched))?.linkOrigin, {
        sessionId: "trusted",
        label: "T3 Code · trusted",
        access: "full-access",
      });

      const fs = yield* FileSystem.FileSystem;
      const newProjectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-origin-proj-" });
      const renamed = yield* call(trusted, "t3_thread_update", {
        threadId: users,
        action: "rename",
        title: "Renamed from the desk",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
      for (const [name, args] of [
        ["t3_project_update", { projectId, title: "The desk's now" }],
        ["t3_project_create", { title: "t3code-desk", workspaceRoot: newProjectRoot }],
      ] as const) {
        const changed = yield* call(trusted, name, args);
        assert.equal(changed.isError, false, `${name}: ${JSON.stringify(changed.content)}`);
      }
    }),
  );

  it.effect("records an agent's answer to a live question as the agent's, not the user's", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:live-question-agent-answer");
      const sessionId = ProviderSessionId.make("session:live-question-agent-answer");
      const requestId = RuntimeRequestId.make("request:live-question-agent-answer");
      const nodeId = NodeId.make("node:live-question-agent-answer");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:live-question-agent-answer"),
        threadId,
        projectId,
        title: "Live question",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const event = { threadId, occurredAt: now };
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:session"),
        type: "provider-session.attached",
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:request"),
        type: "runtime-request.updated",
        payload: {
          id: requestId,
          triageState: "awaiting_coordinator",
          triageCoordinator: {
            environmentId: EnvironmentId.make("environment-laptop"),
            threadId: ThreadId.make("thread:laptop-asker"),
          },
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:item"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("item:live-question-agent-answer"),
          threadId,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId,
          questions: [
            {
              id: "colour",
              header: "Colour",
              question: "Which colour?",
              options: [
                { label: "Red", description: "Red" },
                { label: "Green", description: "Green" },
              ],
              multiSelect: false,
            },
          ],
        },
      });

      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-asker"),
        title: "Laptop asker",
      };
      const answering = { ...trusted, client: { ...trusted.client!, senderThread: sender } };
      const answered = yield* call(answering, "t3_pending_request", {
        action: "respond",
        threadId,
        requestId,
        reason: "Match prior choice",
        answers: { colour: "Green" },
      });
      assert.equal(answered.isError, false, JSON.stringify(answered.content));

      const { messages, turnItems } = yield* projections.getThreadProjection(threadId);
      const question = turnItems.find((item) => item.type === "user_input_request");
      assert.deepEqual(question?.answeredBy, sender);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        threadId,
        requestId,
        commandId: CommandId.make("late-user"),
        createdBy: "user",
        answers: { colour: "Red" },
      });
      const winner = yield* projections.getRuntimeRequest(threadId, requestId);
      assert.equal(winner?.triageState, "answered_by_coordinator");
      assert.equal(winner?.coordinatorReason, "Match prior choice");
      assert.deepEqual(winner?.answers, { colour: "Green" });
      assert(winner);
      const {
        answers: _answers,
        triageState: _state,
        triageCoordinator: _coordinator,
        coordinatorReason: _reason,
        ...echo
      } = winner;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          {
            ...event,
            id: EventId.make("triage-provider-echo"),
            type: "runtime-request.updated",
            payload: echo,
          },
        ],
      });
      assert.deepEqual(yield* projections.getRuntimeRequest(threadId, requestId), winner);
      const releasedId = RuntimeRequestId.make("question:escalation");
      assert(winner && question);
      yield* projections.apply({
        ...event,
        id: EventId.make("triage-pending"),
        type: "runtime-request.updated",
        payload: {
          ...echo,
          triageCoordinator: winner.triageCoordinator,
          id: releasedId,
          status: "pending",
          resolvedAt: null,
          triageState: "awaiting_coordinator",
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("triage-item"),
        type: "turn-item.updated",
        payload: {
          ...question,
          id: TurnItemId.make("triage:question"),
          requestId: releasedId,
          ordinal: 5,
          questionAnswer: undefined,
        },
      });
      for (const reason of ["Previous request", "Retry"]) {
        const result = yield* call(answering, "t3_pending_request", {
          action: "escalate",
          threadId,
          requestId: releasedId,
          recommendation: { label: "Green", reason },
        });
        assert.equal(result.isError, false, JSON.stringify(result.content));
      }
      const released = yield* projections.getRuntimeRequest(threadId, releasedId);
      assert.equal(released?.status, "pending");
      assert.equal(released?.triageState, "escalated_to_user");
      assert.equal(released?.coordinatorRecommendation?.reason, "Previous request");
      const reply = messages.find((message) => message.role === "user");
      assert.equal(reply?.text, "Which colour?\nGreen");
      assert.equal(reply?.createdBy, "agent");
      assert.equal(reply?.creationSource, "mcp");
    }),
  );

  it.effect("refuses t3_queue promote_to_steer while target turn waits on a live question", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:queue-promote-live-question");
      const sessionId = ProviderSessionId.make("session:queue-promote-live-question");
      const providerThreadId = ProviderThreadId.make("provider-thread:queue-promote-live-question");
      const providerTurnId = ProviderTurnId.make("provider-turn:queue-promote-live-question");
      const targetRunId = RunId.make("run:queue-promote-active");
      const targetAttemptId = RunAttemptId.make("attempt:queue-promote-active");
      const targetNodeId = NodeId.make("node:queue-promote-active");
      const targetMessageId = MessageId.make("message:queue-promote-active");
      const queuedRunId = RunId.make("run:queue-promote-queued");
      const queuedNodeId = NodeId.make("node:queue-promote-queued");
      const queuedMessageId = MessageId.make("message:queue-promote-queued");
      const requestId = RuntimeRequestId.make("request:queue-promote-live-question");
      const now = yield* DateTime.now;
      const modelSelection = { instanceId, model: "gpt-5" };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:queue-promote-live-question"),
        threadId,
        projectId,
        title: "Queue promote during live question",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const event = { threadId, occurredAt: now };
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:session"),
        type: "provider-session.attached",
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:provider-thread"),
        type: "provider-thread.updated",
        payload: {
          id: providerThreadId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:active-run"),
        type: "run.created",
        payload: {
          id: targetRunId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: targetMessageId,
          rootNodeId: targetNodeId,
          activeAttemptId: targetAttemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:active-attempt"),
        type: "run-attempt.created",
        payload: {
          id: targetAttemptId,
          runId: targetRunId,
          attemptOrdinal: 1,
          rootNodeId: targetNodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:active-turn"),
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: targetNodeId,
          runAttemptId: targetAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:queued-run"),
        type: "run.created",
        payload: {
          id: queuedRunId,
          threadId,
          ordinal: 2,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: queuedMessageId,
          rootNodeId: queuedNodeId,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 1,
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("queue-promote-live-question:request"),
        type: "runtime-request.updated",
        payload: {
          id: requestId,
          nodeId: targetNodeId,
          providerTurnId,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });

      const promoted = yield* call(trusted, "t3_queue", {
        action: "promote_to_steer",
        threadId,
        queuedRunId,
        targetRunId,
      });
      assert.equal(promoted.isError, true, JSON.stringify(promoted.content));
      assert.include(JSON.stringify(promoted.content), String(requestId));

      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runIds: [queuedRunId],
      });
      assert.equal(runs[0]?.status, "queued");
    }),
  );
});
