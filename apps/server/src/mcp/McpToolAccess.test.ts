import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { envCode, shortEnvLink } from "@t3tools/shared/envShortId";
import * as EnvironmentShortRefs from "./EnvironmentShortRefs.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const here = EnvironmentId.make("environment");
const projectId = ProjectId.make("project:mcp-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");

const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  options: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly archivedAt?: DateTime.Utc | null;
  } = {},
) =>
  projections.apply({
    id: EventId.make(`thread:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: EPOCH,
    payload: {
      ...McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(threadId, options),
        projectId,
      }).thread,
      archivedAt: options.archivedAt ?? null,
    },
  });

const seedRun = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  status: "queued" | "running" | "completed",
) => {
  const runId = RunId.make(`run:${threadId}`);
  return projections.apply({
    id: EventId.make(`run-${status}:${threadId}`),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: EPOCH,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: codexInstanceId,
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`msg:${threadId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: EPOCH,
      startedAt: EPOCH,
      completedAt: status === "completed" ? EPOCH : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
};

const seedBackgroundProviderSubagent = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
) =>
  Effect.gen(function* () {
    yield* seedRun(projections, threadId, "completed");
    const driver = ProviderDriverKind.make(
      providerInstanceId === claudeInstanceId ? "claudeAgent" : "codex",
    );
    yield* projections.apply({
      id: EventId.make(`provider-thread:${threadId}`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${threadId}`),
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "task:background", kind: "subagent" }],
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

const seedUnknownOwnerSubagent = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    yield* seedRun(projections, threadId, "completed");
    yield* projections.apply({
      id: EventId.make(`turn-item:${threadId}`),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make(`run:${threadId}`),
      occurredAt: EPOCH,
      payload: {
        id: TurnItemId.make(`item:${threadId}`),
        threadId,
        runId: RunId.make(`run:${threadId}`),
        nodeId: NodeId.make(`node:${threadId}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: EPOCH,
        completedAt: null,
        updatedAt: EPOCH,
        type: "subagent",
        subagentId: NodeId.make(`subagent:${threadId}`),
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        origin: "provider_native",
        prompt: "Background check",
        childThreadId: null,
        result: null,
      },
    });
  });

const makeSeededThreadsLayer = () => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-tool-access-",
    name: "mcp-tool-access",
    environmentDescriptor: descriptorOf(here, "Here"),
  });
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* seedThread(projections, supervisedThreadId, { runtimeMode: "approval-required" });
      yield* seedRun(projections, supervisedThreadId, "running");

      yield* seedThread(projections, planThreadId, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      yield* seedRun(projections, planThreadId, "running");

      yield* seedThread(projections, fullAccessThreadId);
      yield* seedRun(projections, fullAccessThreadId, "running");

      yield* seedThread(projections, endedThreadId);

      yield* seedThread(projections, backgroundThreadId);
      yield* seedBackgroundProviderSubagent(projections, backgroundThreadId, codexInstanceId);

      yield* seedThread(projections, oldProviderThreadId);
      yield* seedBackgroundProviderSubagent(projections, oldProviderThreadId, claudeInstanceId);

      yield* seedThread(projections, archivedThreadId, { archivedAt: EPOCH });
      yield* seedBackgroundProviderSubagent(projections, archivedThreadId, codexInstanceId);

      yield* seedThread(projections, unknownOwnerThreadId);
      yield* seedUnknownOwnerSubagent(projections, unknownOwnerThreadId);
    }),
  );
  return seed.pipe(Layer.provideMerge(layerBase));
};

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const clientCaller = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("reads_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("writes", probe),
  Tool.make("writes_with_capability", probe),
  Tool.make("writes_threads", {
    ...probe,
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  }),
  Tool.make("starts_threads", {
    ...probe,
    parameters: Schema.Struct({
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("writes_environment", probe),
  Tool.make("writes_owner_work", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  writes: McpToolAccess.writes(() => ran, { linkedCallers: { refused: "drive the probe" } }),
  writes_with_capability: McpToolAccess.writesWithCapability(() => ran),
  writes_threads: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    () => ran,
  ),
  starts_threads: McpToolAccess.startsThreads(
    (input) => input,
    (_, modes) => Effect.succeed({ ran: `${modes.runtimeMode}/${modes.interactionMode}` }),
    "stamped",
  ),
  writes_environment: McpToolAccess.writesEnvironment(() => ran),
  writes_owner_work: McpToolAccess.writesOwnerWork("drive owner work", () => ran),
};
const layerProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, probeHandlers);

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- never-called compile-time probe; the registration's inferred error type is irrelevant
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      reads_as_caller: unchecked,
      acts_as_caller: unchecked,
      writes: unchecked,
      writes_with_capability: unchecked,
      writes_threads: unchecked,
      starts_threads: unchecked,
      writes_environment: unchecked,
      writes_owner_work: unchecked,
    }),
  );
};

const probeServer = () =>
  McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(makeSeededThreadsLayer()),
  );

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const supervised = threadCaller(supervisedThreadId);
const plan = threadCaller(planThreadId);
const fullAccess = threadCaller(fullAccessThreadId);
const ended = threadCaller(endedThreadId);
const background = threadCaller(backgroundThreadId);
const oldProviderBackground = threadCaller(oldProviderThreadId);
const archivedBackground = threadCaller(archivedThreadId);
const unknownOwnerBackground = threadCaller(unknownOwnerThreadId);
const mismatchedProvider = {
  ...background,
  thread: { ...background.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
};
const supervisedClient = clientCaller("approval-required");
const fullAccessClient = clientCaller("full-access");
const readOnlyClient = clientCaller("read-only");
const linkedClient: McpInvocationContext.McpInvocationScope = {
  ...supervisedClient,
  client: { ...supervisedClient.client!, linked: true },
};
// A full-access link's agents can do anything this environment's user can.
const fullAccessLinkedClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  client: { ...fullAccessClient.client!, linked: true },
};
// An administrator's ceiling narrows every client to it.
const atCeilingClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  runtimeModeCeiling: "auto",
  client: {
    ...fullAccessClient.client!,
    narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
  },
};
const previewOnly = { ...fullAccess, capabilities: new Set(["preview"] as const) };

it.layer(probeServer())("local tool access", (it) => {
  it.effect.each([
    ["reads", ended, {}, "ran"],
    ["reads", readOnlyClient, {}, "ran"],

    ["writes", readOnlyClient, {}, "capability_denied"],
    ["writes_threads", readOnlyClient, { threadId: supervisedThreadId }, "capability_denied"],
    ["starts_threads", readOnlyClient, {}, "capability_denied"],
    ["writes_environment", readOnlyClient, {}, "capability_denied"],

    ["reads_as_caller", ended, {}, "ran"],
    ["acts_as_caller", supervised, {}, "ran"],
    ["acts_as_caller", ended, {}, "parent_not_active"],
    ["acts_as_caller", background, {}, "ran"],
    ["acts_as_caller", oldProviderBackground, {}, "parent_not_active"],
    ["acts_as_caller", mismatchedProvider, {}, "parent_not_active"],
    ["acts_as_caller", archivedBackground, {}, "parent_not_active"],
    ["acts_as_caller", unknownOwnerBackground, {}, "parent_not_active"],

    ["writes", supervised, {}, "ran"],
    ["writes", ended, {}, "parent_not_active"],
    ["writes", supervisedClient, {}, "ran"],
    ["writes", previewOnly, {}, "capability_denied"],
    ["writes_environment", previewOnly, {}, "capability_denied"],

    ["writes_with_capability", previewOnly, {}, "ran"],
    ["writes_with_capability", readOnlyClient, {}, "capability_denied"],
    ["writes_with_capability", ended, {}, "parent_not_active"],
    ["writes", linkedClient, {}, "capability_denied"],
    ["writes_with_capability", linkedClient, {}, "capability_denied"],
    ["writes", fullAccessLinkedClient, {}, "ran"],

    ["writes_threads", supervised, {}, "ran"],
    ["writes_threads", supervised, { threadId: planThreadId }, "ran"],
    [
      "writes_threads",
      supervised,
      { threadId: fullAccessThreadId },
      "runtime_mode_escalation_denied",
    ],
    [
      "writes_threads",
      plan,
      { threadId: supervisedThreadId },
      "interaction_mode_escalation_denied",
    ],
    ["writes_threads", ended, { threadId: supervisedThreadId }, "parent_not_active"],
    ["writes_threads", supervisedClient, { threadId: supervisedThreadId }, "ran"],
    [
      "writes_threads",
      supervisedClient,
      { threadId: fullAccessThreadId },
      "runtime_mode_escalation_denied",
    ],
    ["writes_threads", supervised, { threadId: "thread:missing" }, "ran"],

    ["starts_threads", supervised, {}, "approval-required/default"],
    [
      "starts_threads",
      supervised,
      { runtimeMode: "full-access" },
      "runtime_mode_escalation_denied",
    ],
    ["starts_threads", plan, {}, "approval-required/plan"],
    ["starts_threads", plan, { interactionMode: "default" }, "interaction_mode_escalation_denied"],
    ["starts_threads", fullAccess, { runtimeMode: "auto", interactionMode: "plan" }, "auto/plan"],
    ["starts_threads", ended, {}, "parent_not_active"],

    ["writes_environment", fullAccess, {}, "ran"],
    ["writes_environment", supervised, {}, "capability_denied"],
    ["writes_environment", fullAccessClient, {}, "ran"],

    ["writes_owner_work", fullAccess, {}, "ran"],
    ["writes_owner_work", supervised, {}, "capability_denied"],
    ["writes_owner_work", ended, {}, "parent_not_active"],
    ["writes_owner_work", readOnlyClient, {}, "capability_denied"],
    ["writes_owner_work", linkedClient, {}, "capability_denied"],
    ["writes_owner_work", atCeilingClient, {}, "ran"],
    ["writes_environment", atCeilingClient, {}, "capability_denied"],
  ] as const)("%s from %o with %o: %s", ([tool, scope, args, expected]) =>
    call(tool, scope, args).pipe(Effect.map((outcome) => expect(outcome).toBe(expected))),
  );

  // A full-access caller elsewhere, sending through a link approved for auto.
  it.effect(
    "a refused thread write names the link's access when it, not the caller, set the limit",
    () =>
      Effect.gen(function* () {
        const autoLink = clientCaller("auto");
        const scope: McpInvocationContext.McpInvocationScope = {
          ...autoLink,
          client: {
            ...autoLink.client!,
            linked: true,
            narrowedTo: { runtimeMode: "full-access", interactionMode: "default" },
          },
        };
        const { content } = yield* McpServer.McpServer.pipe(
          Effect.flatMap((server) =>
            server.callTool({
              name: "writes_threads",
              arguments: { threadId: fullAccessThreadId },
            }),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
        const text = content.map((part) => (part.type === "text" ? part.text : "")).join("");

        expect(text).toContain("runtime_mode_escalation_denied");
        expect(text).not.toContain("this caller's auto/default limit");
        expect(text).toMatch(/link[^.]*\bauto\b/i);
      }),
  );

  it.effect("a linked write refusal names the action its tool declared", () =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name: "writes", arguments: {} })),
      Effect.map(({ content }) =>
        expect(content.map((part) => (part.type === "text" ? part.text : "")).join("")).toContain(
          "it cannot drive the probe.",
        ),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, linkedClient),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    ),
  );

  it.effect("runs two history reads at a time, so a burst leaves SQLite readers for the UI", () =>
    Effect.gen(function* () {
      let running = 0;
      let mostRunning = 0;
      const HistoryToolkit = Toolkit.make(Tool.make("reads", probe));
      const built = yield* HistoryToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(
            McpToolAccess.toLayer(HistoryToolkit, {
              reads: McpToolAccess.readsHistory(() =>
                Effect.gen(function* () {
                  mostRunning = Math.max(mostRunning, ++running);
                  // Every caller that got in is counted before the first one leaves.
                  yield* Effect.yieldNow;
                  running--;
                  return { ran: "ran" };
                }),
              ),
            }),
          ),
        ),
      );
      yield* Effect.forEach(
        Array.from({ length: 6 }),
        () => built.handle("reads", {}).pipe(Stream.unwrap, Stream.runDrain),
        { concurrency: "unbounded", discard: true },
      );
      expect(mostRunning).toBe(2);
    }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient)),
  );

  // Discovery hides these tools. The handler must refuse on its own if that ever changes.
  it.effect.each(["reads_as_caller", "acts_as_caller"] as const)(
    "%s refuses an outside client behind discovery",
    (tool) =>
      Effect.gen(function* () {
        const built = yield* ProbeToolkit;
        const { result } = yield* built
          .handle(tool, {})
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
        expect(result).toMatchObject({ code: "thread_credential_required" });
      }).pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerProbeHandlers)),
        Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient),
      ),
  );
});

const box = EnvironmentId.make("environment-box");
const linkedProbe = {
  ...probe,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  }),
};
const LinkedProbeToolkit = Toolkit.make(
  Tool.make("reads", linkedProbe),
  Tool.make("writes", linkedProbe),
  Tool.make("writes_with_capability", linkedProbe),
  Tool.make("writes_threads", linkedProbe),
  Tool.make("starts_threads", linkedProbe),
  Tool.make("t3_thread_launch", linkedProbe),
  Tool.make("create_threads", linkedProbe),
  Tool.make("t3_project_memory_upsert", linkedProbe),
  Tool.make("t3_coordinator_rollover", linkedProbe),
  Tool.make("t3_project_library_register", linkedProbe),
  Tool.make("pull_request_create", linkedProbe),
  Tool.make("pull_request_merge", linkedProbe),
  Tool.make("pull_request_update", linkedProbe),
  Tool.make("pull_request_respond", linkedProbe),
  Tool.make("pull_request_review", linkedProbe),
  Tool.make("ci_rerun", linkedProbe),
  Tool.make("write_pull_request_guides", linkedProbe),
  Tool.make("t3_thread_send", linkedProbe),
  Tool.make("t3_thread_send_attachments", linkedProbe),

  Tool.make("writes_environment", linkedProbe),
);
/** Runs here, and tells whether `environmentId` reached the handler. */
const ranHere = <P extends object>(params: P) =>
  Effect.succeed({ ran: "environmentId" in params ? "saw environmentId" : "here" });

const makeLinkedProbeServer = () => {
  const layerThreads = makeSeededThreadsLayer();
  // Stands in for the linked environment's MCP transport, answering with where the call went.
  const layerPeerClient = Layer.succeed(
    PeerMcpClient.PeerMcpClient,
    PeerMcpClient.PeerMcpClient.of({
      call: (input) =>
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- each tool call carries its own response schema
        Schema.decodeEffect(input.success)({
          ran: `${input.tool} in ${input.environmentId}`,
        }).pipe(Effect.orDie),
    }),
  );
  const layerPeerForwarding = PeerForwarding.layer.pipe(
    Layer.provide(layerPeerClient),
    Layer.provide(layerThreads),
  );
  return McpHttpServer.toolkitRegistration(
    LinkedProbeToolkit,
    McpToolAccess.toLayer(LinkedProbeToolkit, {
      reads: McpToolAccess.reads(ranHere),
      writes: McpToolAccess.writes(ranHere),
      writes_with_capability: McpToolAccess.writesWithCapability(ranHere),
      writes_threads: McpToolAccess.writesThreads((input) => [input.threadId], ranHere),
      starts_threads: McpToolAccess.startsThreads((input) => input, ranHere, "stamped"),
      t3_thread_launch: McpToolAccess.startsThreads((input) => input, ranHere, "stamped"),
      create_threads: McpToolAccess.startsThreads((input) => input, ranHere, "stamped"),
      t3_project_memory_upsert: McpToolAccess.writes(ranHere),
      t3_coordinator_rollover: McpToolAccess.writes(ranHere),
      t3_project_library_register: McpToolAccess.writes(ranHere),
      pull_request_create: McpToolAccess.writes(ranHere),
      pull_request_merge: McpToolAccess.writes(ranHere),
      pull_request_update: McpToolAccess.writes(ranHere),
      pull_request_respond: McpToolAccess.writes(ranHere),
      pull_request_review: McpToolAccess.writes(ranHere),
      ci_rerun: McpToolAccess.writes(ranHere),
      write_pull_request_guides: McpToolAccess.writes(ranHere),
      t3_thread_send: McpToolAccess.writes(ranHere),
      t3_thread_send_attachments: McpToolAccess.writes(ranHere),

      writes_environment: McpToolAccess.writesEnvironment(ranHere),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerPeerForwarding),
    Layer.provideMerge(layerThreads),
  );
};

it.effect("rejects unauthorized references before looking up or seeding a project", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM thread_short_refs`;
    const threadId = "t3://" + encodeURIComponent(projectId) + "/abcdef";
    for (const scope of [readOnlyClient, previewOnly]) {
      expect(yield* call("writes_threads", scope, { threadId })).toBe("capability_denied");
    }
    expect(
      yield* call(
        "reads",
        { ...fullAccess, linkedEnvironments: false },
        { threadId, environmentId: box },
      ),
    ).toBe("capability_denied");
    expect(yield* sql`SELECT * FROM thread_short_refs`).toEqual([]);
  }).pipe(Effect.provide(makeLinkedProbeServer())),
);

it.effect("expands t3://env/<code> before peer forwarding and linked-environment guards", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* EnvironmentShortRefs.upsertEnvironmentShortRefs(sql, [
      { environmentId: here, label: "HereBox", os: "linux", machine: "cloud" },
      { environmentId: box, label: "RemoteBox", os: "darwin", machine: "laptop" },
    ]);
    const hereShort = shortEnvLink(envCode(here).slice(0, 6));
    const boxShort = shortEnvLink(envCode(box).slice(0, 6));

    // Expands remote env short code and forwards to environment-box.
    expect(yield* call("reads", supervised, { environmentId: boxShort })).toBe(
      "reads in environment-box",
    );
    // Self short code stays local, even when linkedEnvironments is disabled.
    expect(
      yield* call(
        "reads",
        { ...fullAccess, linkedEnvironments: false },
        { environmentId: hereShort },
      ),
    ).toBe("here");
    // Remote short code and unknown short code both fail identically with capability_denied (no oracle).
    expect(
      yield* call(
        "reads",
        { ...fullAccess, linkedEnvironments: false },
        { environmentId: boxShort },
      ),
    ).toBe("capability_denied");
    expect(
      yield* call(
        "reads",
        { ...fullAccess, linkedEnvironments: false },
        { environmentId: "t3://env/zzzzzz" },
      ),
    ).toBe("capability_denied");

    // Callers without orchestration capability skip environment short code expansion without touching SQLite.
    yield* sql`DELETE FROM environment_short_refs`;
    expect(yield* call("writes_threads", previewOnly, { environmentId: boxShort })).toBe(
      "capability_denied",
    );
    expect(yield* sql`SELECT * FROM environment_short_refs`).toEqual([]);
  }).pipe(Effect.provide(makeLinkedProbeServer())),
);

it.effect(
  "only retries a legacy peer's envelope refusal when the complete request fits in text",
  () =>
    Effect.gen(function* () {
      const sent: Array<Record<string, unknown>> = [];
      const peers = PeerMcpClient.PeerMcpClient.of({
        call: (input) => {
          sent.push(input.arguments);
          if ("peerEnvelope" in input.arguments)
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "Invalid parameters for tool '" +
                  input.tool +
                  '\': Unknown argument "peerEnvelope". Accepted arguments: message, clientRequestId.',
              }),
            );
          // oxlint-disable-next-line t3code/no-inline-schema-compile -- each tool call carries its own response schema
          return Schema.decodeEffect(input.success)({ ran: "there" }).pipe(Effect.orDie);
        },
      });
      const forwarding = yield* PeerForwarding.PeerForwarding.pipe(
        Effect.provide(PeerForwarding.layer),
        Effect.provideService(PeerMcpClient.PeerMcpClient, peers),
      );
      for (const name of ["t3_thread_launch", "t3_thread_send"]) {
        const tool = Tool.make(name, {
          ...probe,
          parameters: Schema.Struct({
            message: Schema.String,
            peerEnvelope: Schema.String,
            clientRequestId: Schema.String,
          }),
        });
        const send = (attachments: readonly object[]) =>
          forwarding.call(fullAccess, tool, box, {
            message: "Assembled request",
            clientRequestId: "retry",
            peerEnvelope: JSON.stringify({ attachments }),
          });
        sent.length = 0;
        expect(yield* send([])).toEqual({ ran: "there" });
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual({
          ...(name === "t3_thread_launch" ? { parentDepth: 0 } : {}),
          message: "Assembled request",
          clientRequestId: sent[0]?.clientRequestId,
        });
        const refused = yield* Effect.flip(send([{ id: "pending-file" }]));
        expect(refused.message).toContain("Upgrade the linked environment");
        expect(sent).toHaveLength(3);
      }
    }).pipe(Effect.provide(makeSeededThreadsLayer())),
);

it.layer(makeLinkedProbeServer())("linked tool access", (it) => {
  it.effect(
    "prevents both L1 and L2 from launching roots or editing memory here or over a link",
    () =>
      Effect.gen(function* () {
        for (const topicCoordinator of [true, false]) {
          const scope = {
            ...fullAccess,
            thread: { ...fullAccess.thread!, subagent: true, topicCoordinator },
          };
          for (const name of [
            "create_threads",
            "t3_thread_launch",
            "t3_project_memory_upsert",
            "t3_coordinator_rollover",
            "t3_project_library_register",
            "pull_request_create",
            "pull_request_merge",
            "pull_request_update",
            "pull_request_respond",
            "pull_request_review",
            "ci_rerun",
            "write_pull_request_guides",
            ...(topicCoordinator ? [] : ["t3_thread_send", "t3_thread_send_attachments"]),
          ]) {
            for (const environmentId of [here, box]) {
              expect(yield* call(name, scope, { environmentId })).toBe("capability_denied");
            }
          }
        }
        const reviewer = {
          ...fullAccess,
          thread: { ...fullAccess.thread!, subagent: true, independentReview: true },
        };
        expect(yield* call("reads", reviewer, { environmentId: box })).toBe("capability_denied");
      }),
  );
  it.effect.each([
    ["reads", supervised, { environmentId: box }, "reads in environment-box"],
    ["reads", supervised, { environmentId: here }, "here"],
    ["reads", supervised, {}, "here"],

    // The caller is checked here before anything goes.
    ["writes", readOnlyClient, { environmentId: box }, "capability_denied"],
    ["writes", supervised, { environmentId: box }, "writes in environment-box"],
    ["writes_with_capability", readOnlyClient, { environmentId: box }, "capability_denied"],
    [
      "starts_threads",
      plan,
      { environmentId: box, interactionMode: "default" },
      "interaction_mode_escalation_denied",
    ],
    ["starts_threads", plan, { environmentId: box }, "starts_threads in environment-box"],
    ["writes_environment", supervised, { environmentId: box }, "capability_denied"],
    [
      "writes_environment",
      fullAccess,
      { environmentId: box },
      "writes_environment in environment-box",
    ],

    // The fixture has no link on which to verify a thread-bound caller’s target.
    [
      "writes_threads",
      supervised,
      { environmentId: box, threadId: fullAccessThreadId },
      "invalid_request",
    ],
    [
      "writes_threads",
      fullAccessClient,
      { environmentId: box, threadId: fullAccessThreadId },
      "writes_threads in environment-box",
    ],
    [
      "writes_threads",
      supervised,
      { environmentId: here, threadId: fullAccessThreadId },
      "runtime_mode_escalation_denied",
    ],
  ] as const)("a linked %s from %o with %o: %s", ([tool, scope, args, expected]) =>
    call(tool, scope, args).pipe(Effect.map((outcome) => expect(outcome).toBe(expected))),
  );
});

it.effect("waits for the run of a turn that the agent started on its own", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const wakes = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    yield* wakes.offer({
      threadId: endedThreadId,
      providerThreadId: ProviderThreadId.make("provider-thread:wake"),
      driver: ProviderDriverKind.make("codex"),
      detail: null,
    });
    const acting = yield* call("acts_as_caller", ended).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    const { release, settle } = yield* wakes.take;
    release();
    const started = wakes.track!(endedThreadId);
    yield* seedRun(projections, endedThreadId, "queued");
    settle();
    yield* call("reads", ended);
    expect(acting.pollUnsafe()).toBeUndefined();
    yield* seedRun(projections, endedThreadId, "running");
    started();
    expect(yield* Fiber.join(acting)).toBe("ran");
    // The probe server's own queue is a stub.
  }).pipe(
    Effect.provide(ProviderContinuationRequests.layer.pipe(Layer.provideMerge(probeServer()))),
  ),
);

it.effect("refuses to build a thread-bound tool that outside clients would be offered", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(Tool.make("reads_as_caller", probe));
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(
      "reads_as_caller acts as its calling thread",
    );
  }),
);
