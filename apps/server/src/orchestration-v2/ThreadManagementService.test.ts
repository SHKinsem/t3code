import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { assembleEnvelope } from "../mcp/delegatedTaskModes.ts";
import * as ThreadShortRefs from "../mcp/ThreadShortRefs.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeMessage,
  makeNode,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { runtimeRequestCursor } from "../peer/remoteQuestion.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerCore, layerReceipts, layerSettings)
        : Layer.mergeAll(
            layerCore,
            layerReceipts,
            layerSettings,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect.each(["submitted", "omitted", "failed", "checkpoint", "restart", "pending"] as const)(
  "settles a strict child only after its single repair (%s)",
  (result) => {
    const pending = result === "pending";
    const recovery = pending || result === "checkpoint" || result === "restart";
    const activated = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const submitted = result === "submitted" || recovery;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:strict-parent");
      const projectId = ProjectId.make("project:strict");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:strict"),
        threadId: parentId,
        projectId,
        title: "Coordinator",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("strict:parent"),
        threadId: parentId,
        messageId: MessageId.make("strict:parent"),
        text: "Review",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parent = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
      const envelope = assembleEnvelope(
        submitted ? { task: "Check", role: "review" } : { task: "Check", reportMode: "strict" },
      );
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("strict:child"),
        parentThreadId: parentId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        task: "Check",
        childPrompt: envelope.text,
        childContext: { version: 1, records: [], delegation: envelope.delegation },
        childOutputSchema: envelope.outputSchema,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentTask = orchestrator
        .getThreadProjection(parentId)
        .pipe(Effect.map((p) => p.subagents[0]!));
      const task = yield* parentTask;
      const threadId = task.childThreadId!;
      const child = orchestrator.getThreadProjection(threadId);
      const first = (yield* child).runs[0]!;
      const wait = yield* threads
        .waitForThread({
          threadId,
          projectId,
          runId: first.id,
          untilOutput: true,
          untilDelegatedWorkSettled: true,
          timeoutMs: 30_000,
        })
        .pipe(Effect.forkChild);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const effectId = `effect:checkpoint.capture:${first.id}`;
      if (pending) {
        yield* outbox.enqueue([
          {
            id: effectId,
            commandId: CommandId.make("strict:capture"),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: first.id,
              scopeId: (yield* child).checkpointScopes[0]!.id,
            },
          },
        ]);
      }
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "strict:answer",
            makeMessage(threadId, MessageId.make("strict:answer"), now, {
              runId: first.id,
              text: "Original work",
            }),
          ),
          runEvent("strict:first-done", "run.updated", {
            ...first,
            checkpointId: recovery && !pending ? CheckpointId.make("strict:checkpoint") : null,
            status: "completed",
            startedAt: now,
            completedAt: now,
          }),
        ],
      });
      if (pending) {
        yield* orchestrator.recoverDelegatedTasks;
        expect((yield* parentTask).status).toBe(task.status);
        expect((yield* parentTask).result).toBeNull();
        expect((yield* child).runs).toHaveLength(1);
        yield* sink.write({
          events: [
            runEvent("strict:captured", "run.updated", {
              ...(yield* child).runs[0]!,
              checkpointId: CheckpointId.make("strict:checkpoint"),
            }),
          ],
        });
        expect(
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["checkpoint.capture"],
            reason: "Checkpoint already recorded by the test",
          }),
        ).toEqual([effectId]);
      }
      if (recovery) {
        // Keep the live run reaction parked until recovery has handled the captured run.
        const recover =
          result === "checkpoint"
            ? orchestrator.recoverDelegatedTask(threadId, { completedRunId: first.id })
            : orchestrator.recoverDelegatedTasks;
        yield* recover;
        expect((yield* parentTask).result).toBeNull();
        expect((yield* child).runs).toHaveLength(2);
        yield* recover;
        yield* Deferred.succeed(activated, undefined);
      }
      yield* TestClock.adjust("1 millis");
      const repair = (yield* child).runs[1]!;
      expect(repair).toMatchObject({ reportRepairOfRunId: first.id, delegatedTaskId: task.id });
      expect((yield* parentTask).result).toBeNull();
      const report = {
        headline: "OK",
        conclusion: "Ready",
        evidence: "Reviewed",
        verification: "Tests",
        blindSpots: "",
        blockers: "",
        findings: "none",
      };
      if (submitted) {
        const accepted = yield* threads.submitRunOutput({
          threadId,
          commandId: CommandId.make("strict:submit"),
          json: JSON.stringify(report),
        });
        expect(accepted.runId).toBe(repair.id);
      }
      yield* TestClock.adjust("1 millis");
      expect(wait.pollUnsafe()).toBeUndefined();
      expect((yield* parentTask).result).toBeNull();
      const current = (yield* child).runs[1]!;
      const end = yield* DateTime.now;
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "strict:ack",
            makeMessage(threadId, MessageId.make("strict:ack"), end, {
              runId: repair.id,
              text: "Follow-up",
            }),
          ),
          runEvent("strict:repair-done", "run.updated", {
            ...current,
            status: result === "failed" ? "failed" : "completed",
            startedAt: end,
            completedAt: end,
          }),
        ],
      });
      yield* TestClock.adjust("1 millis");
      const settled = yield* Fiber.join(wait);
      expect(settled.timedOut).toBe(false);
      expect(settled.run?.output?.value).toEqual(submitted ? report : undefined);
      const finished = yield* parentTask;
      expect(finished.status).toBe(result === "failed" ? "failed" : "completed");
      expect(finished.result).toBe(
        submitted ? "Original work" : "Original work\n\n[未收到结构化报告]",
      );
      expect(finished.report).toEqual(submitted ? report : undefined);
      expect((yield* child).runs).toHaveLength(2);
      const refs = yield* ThreadShortRefs.make;
      const links = yield* refs.completionLinks(parentId, EnvironmentId.make("strict"), [finished]);
      const wake = Orchestrator.delegatedCompletionWakeDetail([task.id], [finished], links);
      expect(links.get(task.id)).toMatch(/^t3:\/\/[a-z0-9]{6,8}$/u);
      expect(wake).toContain(links.get(task.id));
      expect(wake).toContain(submitted ? "OK\nReady" : "[未收到结构化报告]");
    }).pipe(
      Effect.provide(Layer.merge(makeLayer(), SqlitePersistence.layerMemory)),
      Effect.provideService(ServerActivation, recovery ? Deferred.await(activated) : Effect.void),
    );
  },
);

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const timedOutWait = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 25,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      const timedOutResult = yield* Fiber.join(timedOutWait);
      expect(timedOutResult.timedOut).toBe(true);
      // Explicit null tells remote followers that no watchdog is currently active (distinct from omitted on older peers).
      expect(timedOutResult.watchdog).toBeNull();

      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

/** A queued message that Send now moved into the running turn, and named waits on it. */
const promotedMessage = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const thread = makeThread(ThreadId.make("thread:promoted"), now);
  const active = makeRun(thread.id, RunId.make("active"), now, { status: "running" });
  const original = makeRun(thread.id, RunId.make("original"), now, {
    ordinal: 2,
    status: "cancelled",
    startedAt: null,
    completedAt: now,
  });
  const message = makeMessage(thread.id, original.userMessageId, now, {
    role: "user",
    runId: active.id,
  });
  const steer = {
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    type: "user_message",
    threadId: thread.id,
    runId: active.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "pending",
    title: null,
    createdBy: "user",
    creationSource: "web",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
    text: message.text,
    attachments: [],
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } satisfies OrchestrationV2TurnItem;
  yield* sink.write({
    events: [
      threadCreatedEvent("thread", thread),
      runEvent("active", "run.created", active),
      runEvent("original", "run.created", original),
      messageUpdatedEvent("promoted", message),
      turnItemUpdatedEvent("steer", steer),
    ],
  });
  const wait = Effect.fnUntraced(function* (
    options: Pick<
      Parameters<typeof threads.waitForThread>[0],
      "questionCursor" | "untilDelegatedWorkSettled" | "untilStarted"
    > = {},
  ) {
    const waiter = yield* threads
      .waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: original.id,
        timeoutMs: 15_000,
        ...options,
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    return waiter;
  });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const hasUnreadSteer = orchestrator.hasUnreadSteer;
  const sawUnread = yield* Deferred.make<void>();
  vi.spyOn(orchestrator, "hasUnreadSteer").mockImplementation((...args) =>
    hasUnreadSteer(...args).pipe(
      Effect.tap((unread) => (unread ? Deferred.succeed(sawUnread, undefined) : Effect.void)),
    ),
  );
  const retry = makeRun(active.threadId, RunId.make("retry"), now, {
    ordinal: 3,
    userMessageId: message.id,
    status: "queued",
  });
  const requeue = sink.write({
    events: [
      runEvent("retry", "run.created", retry),
      messageUpdatedEvent("requeued", { ...message, runId: retry.id }),
      turnItemUpdatedEvent("steer-requeued", {
        ...steer,
        runId: retry.id,
        inputIntent: "queued_turn",
      }),
    ],
  });
  const endHost = sink.write({
    events: [
      runEvent("active-done", "run.updated", { ...active, status: "completed", completedAt: now }),
    ],
  });
  const endRetry = sink.write({
    events: [
      runEvent("retry-done", "run.updated", {
        ...retry,
        status: "completed",
        startedAt: now,
        completedAt: now,
      }),
    ],
  });
  return {
    sink,
    now,
    active,
    steer,
    wait,
    retry,
    requeue,
    endHost,
    endRetry,
    sawUnread: Deferred.await(sawUnread),
  };
});

it.effect.each([
  { label: "", options: {} },
  { label: " when its question cursor changed", options: { questionCursor: "answered" } },
])("waitForThread holds an ended host for its unread promoted message$label", ({ options }) =>
  Effect.gen(function* () {
    const { wait, retry, requeue, endHost, endRetry, sawUnread } = yield* promotedMessage;
    yield* endHost;
    const waiter = yield* wait(options);
    const premature = yield* Effect.raceFirst(Fiber.join(waiter), sawUnread);
    expect(premature).toBeUndefined();
    yield* requeue;
    yield* endRetry;
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: retry.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread untilStarted settles on an ended host with an unread message", () =>
  Effect.gen(function* () {
    const { wait, active, endHost } = yield* promotedMessage;
    yield* endHost;
    const waiter = yield* wait({ untilStarted: true });
    yield* TestClock.adjust(15_000);
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread sees a declined promoted message cancelled while its host runs", () =>
  Effect.gen(function* () {
    const { sink, now, wait, retry, requeue } = yield* promotedMessage;
    const waiter = yield* wait();
    yield* requeue;
    yield* sink.write({
      events: [
        runEvent("retry-cancelled", "run.updated", {
          ...retry,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: retry.id, status: "cancelled" },
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread follows a promoted message back to the queue when steering is declined",
  () =>
    Effect.gen(function* () {
      const { wait, retry, requeue, endHost, endRetry } = yield* promotedMessage;
      const waiter = yield* wait({ untilDelegatedWorkSettled: true });
      yield* requeue;
      yield* endHost;
      yield* endRetry;
      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(retry.id);
      expect(waited.resultRun?.id).toBe(retry.id);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread settles once Stop discards the promoted message's unread steer", () =>
  Effect.gen(function* () {
    const { sink, now, active, steer, wait, sawUnread } = yield* promotedMessage;
    const waiter = yield* wait({ untilDelegatedWorkSettled: true });
    yield* sink.write({
      events: [
        runEvent("active-stopped", "run.updated", {
          ...active,
          status: "interrupted",
          completedAt: now,
        }),
      ],
    });
    yield* sawUnread;
    yield* sink.write({
      events: [
        turnItemUpdatedEvent("steer-discarded", {
          ...steer,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    const waited = yield* Fiber.join(waiter);
    expect(waited).toMatchObject({ timedOut: false, resultRun: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread holds a run whose awaited command a restart cut after a later message",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:restart-wait"), now);
      const session = makeProviderSession(ProviderSessionId.make("session:restart-wait"), now);
      const providerThreadId = ProviderThreadId.make("provider-thread:restart-wait");
      const awaiting = makeRun(thread.id, RunId.make("awaiting"), now, { providerThreadId });
      const later = makeRun(thread.id, RunId.make("later"), now, { ordinal: 2, providerThreadId });
      yield* sink.write({
        events: [
          threadCreatedEvent("thread", thread),
          {
            id: EventId.make("session"),
            type: "provider-session.attached",
            threadId: thread.id,
            driver: session.driver,
            providerInstanceId: session.providerInstanceId,
            occurredAt: now,
            payload: session,
          },
          ...[awaiting, later].flatMap((run) => [
            runEvent(`run:${run.id}`, "run.created", run),
            messageUpdatedEvent(
              `message:${run.id}`,
              makeMessage(thread.id, run.userMessageId, now, { role: "user", runId: run.id }),
            ),
          ]),
          providerThreadUpdatedEvent(
            "roster",
            makeProviderThread(thread.id, providerThreadId, now, {
              providerSessionId: session.id,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              lastRunOrdinal: 2,
              pendingBackgroundTasks: [
                { taskId: "build", kind: "command", awaited: true, runId: awaiting.id },
              ],
            }),
          ),
        ],
      });
      const wait = threads.waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: awaiting.id,
        untilDelegatedWorkSettled: true,
        timeoutMs: 15_000,
      });
      const waiter = yield* wait.pipe(Effect.forkChild);
      yield* TestClock.adjust(0);

      yield* recovery.reconcile("startup");
      yield* TestClock.adjust(15_000);

      // The restart continuation, still to run, restarts the command and gives the final reply.
      const waited = yield* Fiber.join(waiter);
      expect(waited.resultRun?.id).toBeUndefined();
      expect(waited.timedOut).toBe(true);

      const continuation = makeRun(thread.id, RunId.make("continuation"), now, {
        ordinal: 3,
        providerThreadId,
        restartContinuationOfRunId: later.id,
      });
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: thread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [runEvent("run:continuation", "run.created", continuation)],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });
      expect((yield* wait).resultRun?.id).toBe(continuation.id);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});

it.effect(
  "waitForThread blocks when approvalCursor matches mixed-case concurrent approvals and wakes immediately on change",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:mixed-case-approvals"), now);
      const rootNodeId = NodeId.make("node:mixed-case-approvals:root");
      const run = makeRun(thread.id, RunId.make("run:mixed-case-approvals"), now, {
        status: "running",
        rootNodeId,
      });
      const rootNode = makeNode(thread.id, rootNodeId, now, {
        runId: run.id,
        rootNodeId,
        status: "running",
      });
      // Mixed-case IDs whose localeCompare order ("request:alpha" < "request:Zebra")
      // opposes strict code-point order ("request:Zebra" < "request:alpha").
      const upperId = RuntimeRequestId.make("request:Zebra");
      const lowerId = RuntimeRequestId.make("request:alpha");
      const approvalPayload = (id: RuntimeRequestId, status: "pending" | "resolved") => ({
        id,
        nodeId: rootNode.id,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command" as const,
        status,
        responseCapability: {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("session:mixed-case"),
        },
        createdAt: now,
        resolvedAt: status === "resolved" ? now : null,
      });

      yield* sink.write({
        events: [
          threadCreatedEvent("thread", thread, now),
          nodeUpdatedEvent("root-node", rootNode, now),
          runEvent("run", "run.created", run, now),
          {
            id: EventId.make("event:approval-lower"),
            type: "runtime-request.updated",
            threadId: thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            occurredAt: now,
            payload: approvalPayload(lowerId, "pending"),
          },
          {
            id: EventId.make("event:approval-upper"),
            type: "runtime-request.updated",
            threadId: thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            occurredAt: now,
            payload: approvalPayload(upperId, "pending"),
          },
        ],
      });

      // Matching cursor calculated with the shared helper must block instead of returning immediately.
      const matchingCursor = runtimeRequestCursor([lowerId, upperId]);
      const waiter = yield* threads
        .waitForThread({
          threadId: thread.id,
          projectId: thread.projectId,
          runId: run.id,
          approvalCursor: matchingCursor,
          timeoutMs: 15_000,
        })
        .pipe(Effect.forkChild);

      yield* TestClock.adjust(5_000);
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Resolving one approval wakes the blocked wait immediately with the remaining approval.
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:approval-lower-resolved"),
            type: "runtime-request.updated",
            threadId: thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            occurredAt: now,
            payload: approvalPayload(lowerId, "resolved"),
          },
        ],
      });
      const woke = yield* Fiber.join(waiter);
      expect(woke.timedOut).toBe(false);
      expect(woke.pendingApprovals).toEqual([{ requestId: upperId, kind: "command" }]);

      // An initial wait with an empty cursor returns both approvals in deterministic code-point order.
      const reopened = yield* threads.waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: run.id,
        approvalCursor: runtimeRequestCursor([]),
        timeoutMs: 15_000,
      });
      expect(reopened.pendingApprovals).toEqual([{ requestId: upperId, kind: "command" }]);
    }).pipe(Effect.provide(makeLayer())),
);
