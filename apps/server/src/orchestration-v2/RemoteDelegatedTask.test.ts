import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  ProviderTurnId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DelegatedFrom } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

// A delegated task whose child runs in a linked environment is recorded on
// its parent without a child thread here, and completing it wakes the parent
// the way a local child's result does.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated task records"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** Every parent wake the orchestrator offers, for the tests to read. */
class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("t3/orchestration-v2/RemoteDelegatedTask.test/Offers") {}
const layerOffers = Layer.effect(
  Offers,
  Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
);
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "remote-delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Offers.pipe(
          Effect.map((offers) => ({
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Ref.update(offers, (seen) => [...seen, request]),
            take: Effect.never,
          })),
        ),
      ).pipe(Layer.provide(layerOffers)),
    },
  ),
  // The same memoized offers the queue above records into.
  layerOffers,
);

const seedLiveThread = (name: string, delegatedFrom?: OrchestrationV2DelegatedFrom) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: delegatedFrom ? "agent" : "user",
      creationSource: delegatedFrom ? "mcp" : "web",
      ...(delegatedFrom && { linkOrigin: { sessionId: "link", label: "Laptop" }, delegatedFrom }),
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote-delegated-task"),
      title: delegatedFrom ? "Worker" : "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${name}`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:on-the-box"),
  label: "Box",
};

it.layer(layerTest)("a delegated task in a linked environment", (it) => {
  it.effect("is recorded on its parent without a child thread here, once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("records");
      const request = {
        type: "delegated_task.remote.request" as const,
        commandId: CommandId.make("command:remote-delegate:records"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always" as const,
      };
      yield* orchestrator.dispatch(request);
      yield* orchestrator.dispatch(request);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(projection.subagents.length, 1);
      const [task] = projection.subagents;
      assert.equal(task?.childThreadId, null);
      assert.deepEqual(task?.remoteChild, remoteChild);
      assert.deepEqual(task?.modelSelection, modelSelection);
      assert.equal(task?.status, "running");
      const item = projection.turnItems.find((candidate) => candidate.type === "subagent");
      assert.deepEqual(item?.type === "subagent" ? item.remoteChild : undefined, remoteChild);
      // No thread was created here for the child.
      assert.equal(yield* orchestrator.getThreadShell(remoteChild.threadId), null);
      const other = yield* seedLiveThread("records-no-task");
      const index = yield* (yield* ProjectionStore.ProjectionStoreV2).listActiveShellIndex();
      assert.isTrue(index.find((entry) => entry.id === parent.threadId)?.hasRemoteTasks);
      assert.isFalse(index.find((entry) => entry.id === other.threadId)?.hasRemoteTasks);
      // Nothing here can cancel the task there, so it must not block archiving.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:records"),
        threadId: parent.threadId,
      });
      const archived = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.isNotNull(archived.thread.archivedAt);
      assert.equal(archived.runs[0]?.delegatedCompletion?.disposition, "disposed");
      assert.equal(archived.subagents[0]?.completionDelivery?.state, "disposed");
    }),
  );

  // It already runs there, so an old run that no longer decodes must not leave it untracked.
  it.effect("is recorded when a finished run of its parent cannot be read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seedLiveThread("broken-history");
      const now = yield* DateTime.now;
      const { runs } = yield* orchestrator.getThreadProjection(parent.threadId);
      const finishedRunId = RunId.make("run:broken-history:finished");
      yield* sink.write({
        commandId: CommandId.make("command:seed:broken-history:finished"),
        events: [
          {
            id: EventId.make("event:seed-run:broken-history:finished"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: finishedRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...runs[0]!,
              id: finishedRunId,
              ordinal: 2,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${finishedRunId}`;

      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:broken-history"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      assert.isTrue(recorded.storedEvents.some(({ event }) => event.type === "subagent.updated"));
    }),
  );

  it.effect("wakes its parent with the result when it completes there", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("completes");
      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:completes"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
      assert.isDefined(taskId);
      // Until it completes, it is open, and a restarted follower picks it up.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const openFor = projections.getOpenRemoteDelegatedTasks.pipe(
        Effect.map((open) => open.filter((task) => task.parentThreadId === parent.threadId)),
      );
      assert.deepEqual(yield* openFor, [{ parentThreadId: parent.threadId, taskId: taskId! }]);
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      const complete = (result: string) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:remote-complete:${result}`),
          parentThreadId: parent.threadId,
          taskId: taskId!,
          status: "completed",
          result,
          stoppedThere: "ran-out",
        });
      yield* complete("All 412 tests pass on the box.");
      // A second report is refused, so the first result stands.
      const late = yield* complete("A late, different answer.").pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");

      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "All 412 tests pass on the box.");
      // The live parent run claimed it, so task_status acknowledges it as for a local child.
      assert.equal(task?.completionDelivery?.state, "claimed");
      // Nothing is left for the follower to pick up after a restart.
      assert.deepEqual(yield* openFor, []);
      const item = projection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === taskId,
      );
      assert.equal(item?.status, "completed");
      // The parent's live run is offered the delivery, as for a local child.
      const delivery = projection.runs.find((run) => run.id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.deepEqual(delivery?.taskIds, [taskId]);
      const offered = yield* Ref.get(offers);
      assert.equal(offered.length, 1);
      assert.equal(offered[0]?.threadId, parent.threadId);

      // The task has finished, but the parent has not acknowledged its result yet.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:completes"),
        threadId: parent.threadId,
      });
      const archived = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(archived.subagents[0]?.result, task?.result);
      assert.equal(archived.subagents[0]?.completionDelivery?.state, "disposed");
      assert.isNull(archived.runs[0]?.delegatedCompletion?.delivery);
    }),
  );

  it.effect(
    "accepts a queued remote follow-up while Run 1 is open on an idle parent and refuses after thread.stop",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seedLiveThread("queued-while-open");
        const run1 = RunId.make("run:remote:1");
        const run2 = RunId.make("run:remote:2");
        const run3 = RunId.make("run:remote:3");

        // Run 1 is still open (result === null) and run-scoped.
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-delegate:run-1"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Run 1 there.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: { ...remoteChild, runId: run1 },
          completionWake: "always",
        });

        // Parent foreground run completes normally (idle) while Run 1 is still in flight.
        const now = yield* DateTime.now;
        const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
        yield* sink.write({
          commandId: CommandId.make("command:seed:parent-idle-completed"),
          events: [
            {
              id: EventId.make("event:seed-parent-idle-completed"),
              type: "run.updated",
              threadId: parent.threadId,
              runId: parent.runId,
              nodeId: parent.rootNodeId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...parentRun,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });

        // A queued follow-up on a distinct runId binds to the ended owner run and wakes on completion.
        const followUp = yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-followup:run-2"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Queued Run 2 there.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: { ...remoteChild, runId: run2 },
          completionWake: "always",
          queued: true,
        });
        const taskEvent = followUp.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        const followUpTaskId =
          taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
        assert.isDefined(followUpTaskId);

        const offers = yield* Offers;
        yield* Ref.set(offers, []);
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:remote-complete:run-2"),
          parentThreadId: parent.threadId,
          taskId: followUpTaskId!,
          status: "completed",
          result: "Run 2 completed.",
          stoppedThere: "ran-out",
        });

        const afterComplete = yield* orchestrator.getThreadProjection(parent.threadId);
        const task2 = afterComplete.subagents.find((task) => task.id === followUpTaskId);
        assert.equal(task2?.status, "completed");
        assert.equal(task2?.result, "Run 2 completed.");
        assert.notEqual(task2?.completionDelivery?.state, "disposed");
        const offered = yield* Ref.get(offers);
        assert.isTrue(offered.some((offer) => offer.threadId === parent.threadId));

        // After a real thread.stop on the parent, a late remote follow-up on that run is refused.
        const stoppedParent = yield* seedLiveThread("stopped-parent");
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-delegate:stopped-run-1"),
          parentThreadId: stoppedParent.threadId,
          parentRunId: stoppedParent.runId,
          parentNodeId: stoppedParent.rootNodeId,
          task: "Run 1 before stop.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: { ...remoteChild, runId: run1 },
          completionWake: "always",
        });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:thread-stop:stopped-parent"),
          threadId: stoppedParent.threadId,
          reason: "User stopped",
        });
        const refused = yield* orchestrator
          .dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("command:remote-followup:after-stop"),
            parentThreadId: stoppedParent.threadId,
            parentRunId: stoppedParent.runId,
            parentNodeId: stoppedParent.rootNodeId,
            task: "Late follow-up after stop.",
            driver: ProviderDriverKind.make("remote"),
            modelSelection,
            remoteChild: { ...remoteChild, runId: run3 },
            completionWake: "always",
            queued: true,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorDispatchError");
      }),
  );

  it.effect(
    "preserves a concurrent parent run completion when committing delegated_task.remote.complete",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seedLiveThread("concurrent-remote-complete");
        const recorded = yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-delegate:concurrent"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Run the suite there.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild,
          completionWake: "always",
        });
        const taskEvent = recorded.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        const taskId =
          taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
        assert.isDefined(taskId);

        const realCommitCommand = sink.commitCommand.bind(sink);
        let observedRunOnlyId: RunId | undefined;
        const spy = vi.spyOn(sink, "commitCommand").mockImplementation((input) => {
          if (input.commandType !== "delegated_task.remote.complete") {
            return realCommitCommand(input);
          }
          observedRunOnlyId = input.updateDelegatedCompletionOnlyRunId;
          return Effect.gen(function* () {
            // Simulate RunExecutionService completing the parent run between dispatch read and commit.
            const now = yield* DateTime.now;
            const currentRun = (yield* orchestrator
              .getThreadProjection(parent.threadId)
              .pipe(Effect.orDie)).runs.find((candidate) => candidate.id === parent.runId)!;
            yield* sink.write({
              commandId: CommandId.make("command:concurrent-parent-finish"),
              events: [
                {
                  id: EventId.make("event:concurrent-parent-finish"),
                  type: "run.updated",
                  threadId: parent.threadId,
                  runId: parent.runId,
                  nodeId: parent.rootNodeId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: { ...currentRun, status: "completed", completedAt: now },
                },
              ],
            });
            return yield* realCommitCommand(input);
          });
        });

        yield* orchestrator
          .dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:remote-complete:concurrent"),
            parentThreadId: parent.threadId,
            taskId: taskId!,
            status: "completed",
            result: "Remote finished while parent ended.",
            stoppedThere: "ran-out",
          })
          .pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));

        assert.equal(observedRunOnlyId, parent.runId);
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        const parentRun = projection.runs.find((candidate) => candidate.id === parent.runId);
        // The parent's completed status must survive instead of being clobbered back to "running".
        assert.equal(parentRun?.status, "completed");
        assert.isNotNull(parentRun?.completedAt);
        assert.deepEqual(parentRun?.delegatedCompletion?.delivery?.taskIds, [taskId]);
      }),
  );
});

it.effect("keeps a remotely delegated worker open until its restart continuation settles", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sink = yield* EventSink.EventSinkV2;
    const { threadId, runId } = yield* seedLiveThread("restart", {
      environmentId: EnvironmentId.make("environment:laptop"),
      threadId: ThreadId.make("thread:parent"),
      title: "Parent",
    });
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const continuationId = RunId.make("run:continuation");
    const effectId = `effect:restart-continuation:${continuationId}`;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:restart-prepare"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: continuationId },
      },
    ]);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:shutdown"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", completedAt: now },
        },
        // A second restart cancelled the continuation before its provider started.
        {
          id: EventId.make("event:second-shutdown"),
          type: "run.updated",
          threadId,
          runId: continuationId,
          occurredAt: now,
          payload: {
            ...run,
            id: continuationId,
            ordinal: 2,
            userMessageId: MessageId.make("message:continuation"),
            rootNodeId: null,
            restartContinuationOfRunId: runId,
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        },
      ],
    });
    const autoSettle = (phase: string) =>
      orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make(`command:auto-settle:${phase}`),
        threadId,
        snapshotAt: now,
      });
    const workerId = "worker";
    for (const phase of ["pending", "running"]) {
      if (phase === "running") yield* outbox.claimNext({ workerId });
      const error = yield* autoSettle(phase).pipe(Effect.flip);
      assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
    }
    assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);

    assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
    yield* autoSettle("done");
    assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "persists remote contextSignal and propagates contextGuardrailNote into parent wake detail while remaining backward-compatible when omitted",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("remote-context-signal");
      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-ctx-signal:req"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Check remote context signal.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
      assert.isDefined(taskId);

      const signal = {
        runsOnSession: 6 as never,
        usedTokens: 165_000 as never,
        idleSeconds: 420 as never,
        cacheState: "cold" as const,
        rolloverReasons: [
          "cold_large_context" as const,
          "large_context" as const,
          "hot_run_count" as const,
        ],
        advisory: "Cold large context (~165k tokens, idle 7m, 6 runs on session).",
      };
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("command:remote-ctx-signal:complete"),
        parentThreadId: parent.threadId,
        taskId: taskId!,
        status: "completed",
        result: "Remote build green.",
        stoppedThere: "ran-out",
        contextSignal: signal,
      });

      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const completedTask = projection.subagents.find((task) => task.id === taskId);
      assert.deepEqual(completedTask?.contextSignal, signal);
      assert.include(completedTask?.contextGuardrailNote ?? "", "6 runs");
      assert.include(completedTask?.contextGuardrailNote ?? "", "~165k ctx");

      // Legacy peer omitting contextSignal still completes cleanly without guardrail note.
      const legacyReq = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-ctx-legacy:req"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Legacy peer task.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: {
          ...remoteChild,
          threadId: ThreadId.make("thread:remote-legacy-peer"),
        },
        completionWake: "always",
      });
      const legacyEvent = legacyReq.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const legacyTaskId =
        legacyEvent?.event.type === "subagent.updated" ? legacyEvent.event.payload.id : undefined;
      assert.isDefined(legacyTaskId);
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("command:remote-ctx-legacy:complete"),
        parentThreadId: parent.threadId,
        taskId: legacyTaskId!,
        status: "completed",
        result: "Legacy result.",
        stoppedThere: "ran-out",
      });
      const afterLegacy = yield* orchestrator.getThreadProjection(parent.threadId);
      const legacyTask = afterLegacy.subagents.find((task) => task.id === legacyTaskId);
      assert.isUndefined(legacyTask?.contextSignal);
      assert.isUndefined(legacyTask?.contextGuardrailNote);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "local child completion callback counts post-compaction runs accurately after 6 runs with compaction on run 5",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parent = yield* seedLiveThread("local-compaction-callback");

      const spawnAndSeedChild = (label: string, usedTokens: number) =>
        Effect.gen(function* () {
          const req = yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`command:local-cb:req:${label}`),
            parentThreadId: parent.threadId,
            parentRunId: parent.runId,
            parentNodeId: parent.rootNodeId,
            task: `Run ${label}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const taskEvent = req.storedEvents.find(
            (stored) => stored.event.type === "subagent.updated",
          );
          const task =
            taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload : undefined;
          assert.isDefined(task?.childThreadId);
          const childThreadId = task!.childThreadId!;
          const initialChild = yield* orchestrator.getThreadProjection(childThreadId);
          const firstRun = initialChild.runs[0]!;
          const childPtId = ProviderThreadId.make(`provider-thread:local-cb:${label}`);

          const runEvents = Array.from({ length: 6 }, (_, index) => {
            const ordinal = index + 1;
            const runId =
              ordinal === 1 ? firstRun.id : RunId.make(`run:local-cb:${label}:${ordinal}`);
            const startedAt = DateTime.makeUnsafe(
              DateTime.toEpochMillis(now) - (10 - ordinal) * 60_000,
            );
            const completedAt = DateTime.makeUnsafe(
              DateTime.toEpochMillis(now) - (9 - ordinal) * 60_000,
            );
            return {
              id: EventId.make(`event:local-cb:run:${label}:${ordinal}`),
              type: "run.updated" as const,
              threadId: childThreadId,
              runId,
              providerInstanceId: instanceId,
              occurredAt: completedAt,
              payload: {
                ...(ordinal === 1
                  ? firstRun
                  : {
                      id: runId,
                      threadId: childThreadId,
                      ordinal,
                      providerInstanceId: instanceId,
                      modelSelection,
                      userMessageId: MessageId.make(`message:local-cb:user:${label}:${ordinal}`),
                      rootNodeId: NodeId.make(`node:local-cb:${label}:${ordinal}`),
                      activeAttemptId: null,
                      requestedAt: startedAt,
                      checkpointId: null,
                      contextHandoffId: null,
                    }),
                providerThreadId: childPtId,
                status: "completed" as const,
                startedAt,
                completedAt,
              },
            };
          });

          const run5Id = RunId.make(`run:local-cb:${label}:5`);
          const run6Id = RunId.make(`run:local-cb:${label}:6`);

          yield* sink.write({
            commandId: CommandId.make(`command:local-cb:seed:${label}`),
            events: [
              {
                id: EventId.make(`event:local-cb:pt:${label}`),
                type: "provider-thread.updated",
                threadId: childThreadId,
                driver,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: childPtId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: null,
                  appThreadId: childThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: `native:local-cb:${label}`,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 6,
                  handoffIds: [],
                  forkedFrom: null,
                  contextUsage: { usedTokens, maxTokens: 200_000 },
                  createdAt: now,
                  updatedAt: now,
                },
              },
              ...runEvents,
              {
                id: EventId.make(`event:local-cb:compact:${label}`),
                type: "turn-item.updated",
                threadId: childThreadId,
                runId: run5Id,
                nodeId: NodeId.make(`node:local-cb:${label}:5`),
                driver,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:local-cb:compact:${label}`),
                  threadId: childThreadId,
                  runId: run5Id,
                  nodeId: NodeId.make(`node:local-cb:${label}:5`),
                  providerThreadId: childPtId,
                  providerTurnId: ProviderTurnId.make(`turn:local-cb:${label}:5`),
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  type: "compaction",
                  driver,
                  status: "completed",
                  title: "Context compacted",
                  beforeTokenCount: 150_000,
                  afterTokenCount: 25_000,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:local-cb:reply:${label}`),
                type: "message.updated",
                threadId: childThreadId,
                runId: run6Id,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:local-cb:assistant:${label}`),
                  threadId: childThreadId,
                  runId: run6Id,
                  nodeId: NodeId.make(`node:local-cb:${label}:6`),
                  role: "assistant",
                  text: `Finished ${label}`,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          return task!.id;
        });

      const calmTaskId = yield* spawnAndSeedChild("calm", 32_000);
      const largeTaskId = yield* spawnAndSeedChild("large", 150_000);

      // Recovery runs `finalizeAppOwnedSubagent` on terminal app-owned child threads.
      yield* orchestrator.recoverDelegatedTasks;

      const afterParent = yield* orchestrator.getThreadProjection(parent.threadId);
      const calmTask = afterParent.subagents.find((task) => task.id === calmTaskId);
      const largeTask = afterParent.subagents.find((task) => task.id === largeTaskId);

      // 6 runs with compaction on run 5 => only 1 run since compaction (never falsely reports 6!).
      assert.equal(calmTask?.status, "completed");
      assert.equal(calmTask?.contextSignal?.runsOnSession, 1);
      assert.deepEqual(calmTask?.contextSignal?.rolloverReasons, []);
      assert.isUndefined(calmTask?.contextGuardrailNote);

      assert.equal(largeTask?.status, "completed");
      assert.equal(largeTask?.contextSignal?.runsOnSession, 1);
      assert.notInclude(largeTask?.contextSignal?.rolloverReasons ?? [], "hot_run_count");
      assert.include(largeTask?.contextSignal?.rolloverReasons ?? [], "large_context");
      assert.include(largeTask?.contextGuardrailNote ?? "", "~150k ctx");
      assert.notInclude(largeTask?.contextGuardrailNote ?? "", "6 runs");
    }).pipe(Effect.provide(layerTest)),
);
