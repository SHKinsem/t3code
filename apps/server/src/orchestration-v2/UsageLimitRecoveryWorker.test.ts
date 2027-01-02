import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import { isTierHandoffCommandId } from "./ModelTierHandoff.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "hands off a tiered child across providers through Orchestrator without autoResume/resetAt and never starves regular recovery or crosses project-disabled providers",
    () =>
      Effect.gen(function* () {
        const primaryDriver = ProviderDriverKind.make("codex");
        const backupDriver = ProviderDriverKind.make("claudeAgent");
        const primaryId = ProviderInstanceId.make("codex");
        const backupId = ProviderInstanceId.make("claudeAgent");
        const primarySelection = { instanceId: primaryId, model: "gpt-6.1-sol" };
        const backupSelection = { instanceId: backupId, model: "claude-opus-5-5" };
        const projectAllowed = ProjectId.make("project:tier-handoff-allowed");
        const projectBlocked = ProjectId.make("project:tier-handoff-blocked");
        const cwd = yield* checkpointWorkspace("tier-handoff-e2e");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const backupTurns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const primaryAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: primaryId,
          driver: primaryDriver,
          model: primarySelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const backupAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: backupId,
          driver: backupDriver,
          model: backupSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns: backupTurns,
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-tier-handoff-e2e-",
          name: "tier-handoff-e2e",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            primaryAdapter,
            backupAdapter,
          ]),
          providerRegistry: ProviderRegistryMock.layer([
            {
              instanceId: primaryId,
              driver: primaryDriver,
              installed: true,
              enabled: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-10-19T12:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: [
                {
                  name: "GPT-6.1 Sol",
                  slug: primarySelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
            {
              instanceId: backupId,
              driver: backupDriver,
              installed: true,
              enabled: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-10-19T12:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: [
                {
                  name: "Claude Opus 5.5",
                  slug: backupSelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
          ]),
          settings: {
            autoResumeLimitedThreads: false,
            snoozeLimitedThreads: false,
            modelTiers: {
              enabled: true,
              version: 1,
              tiers: {
                T1: {
                  name: "Top",
                  scenario: "Heavy work",
                  candidates: [
                    { id: "c-codex", cost: "high", selection: primarySelection },
                    { id: "c-claude", cost: "high", selection: backupSelection },
                  ],
                  minRemainingPercent: 10,
                  onExhausted: "downgrade",
                },
              },
            },
            projectSettingsOverrides: {
              [projectBlocked]: {
                providerInstances: {
                  [backupId]: { enabled: false },
                },
              },
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:tier-handoff-e2e"),
            "Tier Handoff E2E",
          ),
        });
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(base),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const settings = yield* ServerSettings.ServerSettingsService;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );

          const startTieredChild = (projectId: ProjectId, tag: string) =>
            Effect.gen(function* () {
              const parentId = ThreadId.make(`thread:parent:${tag}`);
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create-parent:${tag}`),
                threadId: parentId,
                projectId,
                title: `Parent ${tag}`,
                modelSelection: primarySelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: cwd,
                createdBy: "user",
                creationSource: "web",
              });
              const parentRunning = yield* turnRunning();
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`start-parent:${tag}`),
                threadId: parentId,
                messageId: MessageId.make(`msg:start-parent:${tag}`),
                text: `Delegate ${tag}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              yield* Fiber.join(parentRunning);
              const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
              const childRunning = yield* turnRunning();
              yield* orchestrator.dispatch({
                type: "delegated_task.request",
                commandId: CommandId.make(`delegate:${tag}`),
                parentThreadId: parentId,
                parentRunId: parentRun.id,
                parentNodeId: parentRun.rootNodeId!,
                task: `Work on ${tag}`,
                modelSelection: primarySelection,
                modelTier: "T1",
                runtimeMode: "full-access",
                interactionMode: "default",
                completionWake: "always",
                createdBy: "agent",
                creationSource: "mcp",
              });
              yield* worker.drain();
              yield* Fiber.join(childRunning);
              const childThreadId = (yield* orchestrator.getThreadProjection(parentId))
                .subagents[0]!.childThreadId!;
              return childThreadId;
            });

          const failWithHardLimit = (
            threadId: ThreadId,
            resetAt: string | null,
            message = "You have reached your usage limit.",
          ) =>
            Effect.gen(function* () {
              const turn = turns.findLast((entry) => entry.turn.threadId === threadId)!;
              const providerTurn = (yield* orchestrator.getThreadProjection(
                threadId,
              )).providerTurns.at(-1)!;
              const now = yield* DateTime.now;
              const failed = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === turn.turn.runId &&
                  event.payload.status === "failed",
              );
              yield* Effect.forEach(
                [
                  {
                    type: "provider_turn.updated",
                    driver: primaryDriver,
                    providerTurn: { ...providerTurn, status: "failed", completedAt: now },
                  },
                  {
                    type: "turn.terminal",
                    driver: primaryDriver,
                    providerThreadId: providerTurn.providerThreadId,
                    providerTurnId: providerTurn.id,
                    runOrdinal: turn.turn.runOrdinal,
                    failureItemOrdinal: 1,
                    status: "failed",
                    failure: {
                      class: "usage_limit",
                      message,
                      code: "quota_exceeded",
                      retryable: false,
                      resetAt,
                    },
                    threadDisposition: "reusable",
                  },
                ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
                (event) => Queue.offer(turn.events, event),
                { discard: true },
              );
              yield* Fiber.join(failed);
              yield* worker.drain();
              return turn.turn.runId;
            });

          // 1. Tiered child in allowed project hits hard limit with resetAt: null and autoResume: false.
          const allowedChildId = yield* startTieredChild(projectAllowed, "allowed");
          const allowedFailedRunId = yield* failWithHardLimit(allowedChildId, null);

          // 2. Tiered child in project where backup provider is disabled hits hard limit.
          const blockedChildId = yield* startTieredChild(projectBlocked, "blocked");
          yield* failWithHardLimit(blockedChildId, null);

          const handoffRunning = yield* turnRunning();
          yield* sweep;
          yield* Fiber.join(handoffRunning);

          const allowedAfter = yield* orchestrator.getThreadProjection(allowedChildId);
          const handoffMsg = allowedAfter.messages.find((m) => isTierHandoffCommandId(m.id));
          assert.isDefined(handoffMsg);
          const handoffRun = allowedAfter.runs.find(
            (run) => run.modelTierHandoffOfRunId === allowedFailedRunId,
          );
          assert.isDefined(handoffRun);
          assert.deepEqual(handoffRun.modelSelection, backupSelection);
          assert.isTrue(
            backupTurns.some(
              (entry) =>
                entry.turn.threadId === allowedChildId && entry.turn.runId === handoffRun.id,
            ),
          );

          // Project-disabled backup provider must never receive a handoff.
          const blockedAfter = yield* orchestrator.getThreadProjection(blockedChildId);
          assert.isUndefined(blockedAfter.messages.find((m) => isTierHandoffCommandId(m.id)));
          assert.equal(blockedAfter.runs.length, 1);

          // Second sweep does not duplicate handoffs or spin-loop.
          const backupTurnsBeforeSecondSweep = backupTurns.length;
          yield* sweep;
          assert.equal(backupTurns.length, backupTurnsBeforeSecondSweep);

          // 3. Regular (non-tiered) limit recovery still works alongside a blocked tiered thread.
          yield* settings.updateSettings({ autoResumeLimitedThreads: true });
          const regularThreadId = ThreadId.make("thread:regular-recovery");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-regular"),
            threadId: regularThreadId,
            projectId: projectBlocked,
            title: "Regular thread",
            modelSelection: primarySelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const regularRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-regular"),
            threadId: regularThreadId,
            messageId: MessageId.make("msg:start-regular"),
            text: "Regular work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(regularRunning);
          const now = yield* DateTime.now;
          yield* failWithHardLimit(
            regularThreadId,
            DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
          );
          yield* sweep;
          yield* TestClock.adjust("1 minute");
          const regularResumed = yield* turnRunning();
          yield* sweep;
          yield* Fiber.join(regularResumed);
          const regularAfter = yield* orchestrator.getThreadProjection(regularThreadId);
          assert.deepEqual(
            regularAfter.messages.flatMap((m) => (m.role === "user" ? [m.text] : [])),
            ["Regular work", "Continue where you left off."],
          );

          // 4. Auto Pace + auto_downgrade aligns UsageLimitRecoveryWorker with initial dispatch on ask-policy tiers.
          yield* settings.updateSettings({
            autoResumeLimitedThreads: false,
            coordinatorProfileId: "auto",
            quotaPacingActionMode: "advisory",
            modelTiers: {
              enabled: true,
              version: 2,
              tiers: {
                T1: {
                  name: "AskTop",
                  scenario: "Ask before downgrade",
                  candidates: [{ id: "c-codex", cost: "high", selection: primarySelection }],
                  minRemainingPercent: 10,
                  onExhausted: "ask",
                },
                T2: {
                  name: "Fallback",
                  scenario: "Downgrade target",
                  candidates: [{ id: "c-claude", cost: "medium", selection: backupSelection }],
                  minRemainingPercent: 10,
                  onExhausted: "ask",
                },
              },
            },
            projectSettingsOverrides: {
              [projectBlocked]: {
                providerInstances: { [backupId]: { enabled: false } },
              },
            },
          });

          const askChildId = yield* startTieredChild(projectAllowed, "ask-downgrade");
          const askFailedRunId = yield* failWithHardLimit(askChildId, null);

          // Under advisory mode, ask-policy T1 stays blocked (no handoff to T2).
          yield* sweep;
          const afterAdvisory = yield* orchestrator.getThreadProjection(askChildId);
          assert.isUndefined(afterAdvisory.messages.find((m) => isTierHandoffCommandId(m.id)));
          assert.equal(afterAdvisory.runs.length, 1);

          // Enabling Auto Pace + auto_downgrade triggers automatic downgrade handoff from T1 to T2.
          const askHandoffRunning = yield* turnRunning();
          yield* settings.updateSettings({ quotaPacingActionMode: "auto_downgrade" });
          yield* sweep;
          yield* Fiber.join(askHandoffRunning);
          const afterAutoDowngrade = yield* orchestrator.getThreadProjection(askChildId);
          const downgradedRun = afterAutoDowngrade.runs.find(
            (run) => run.modelTierHandoffOfRunId === askFailedRunId,
          );
          assert.isDefined(downgradedRun);
          assert.deepEqual(downgradedRun.modelSelection, backupSelection);
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
