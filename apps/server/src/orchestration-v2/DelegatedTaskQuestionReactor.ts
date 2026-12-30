import {
  CommandId,
  MessageId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
} from "./RestartBackgroundNote.ts";

export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskQuestionReactor") {}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);
const isNotifiableRequestKind = (kind: OrchestrationV2RuntimeRequest["kind"]): boolean =>
  kind === "user_input" || isApprovalRequestKind(kind);

const wakeKeyPrefix = (kind: OrchestrationV2RuntimeRequest["kind"]): string =>
  isApprovalRequestKind(kind) ? "delegated-task-approval" : "delegated-task-question";

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const scope = yield* Effect.scope;
  const pending = new Map<
    RuntimeRequestId,
    { threadId: ThreadId; parentId?: ThreadId; runId?: string }
  >();
  const release = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    engine
      .dispatch({
        type: "runtime-request.respond",
        threadId,
        requestId,
        escalate: true,
        commandId: CommandId.make(`server:release-question:${threadId}:${requestId}`),
      })
      .pipe(Effect.tap(() => Effect.sync(() => pending.delete(requestId))));
  const track = Effect.fnUntraced(function* (
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (
      request.triageState !== "awaiting_coordinator" ||
      request.status !== "pending" ||
      pending.has(request.id)
    )
      return;
    const parentId = request.triageCoordinator?.environmentId
      ? undefined
      : request.triageCoordinator?.threadId;
    pending.set(request.id, { threadId, ...(parentId ? { parentId } : {}) });
    const remaining = Date.parse(request.triageDeadlineAt ?? "") - (yield* Clock.currentTimeMillis);
    yield* Effect.sleep(Math.max(0, Math.min(30_000, remaining || 0))).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          pending.has(request.id) ? release(threadId, request.id) : Effect.void,
        ).pipe(Effect.retry({ times: 2 })),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );
  });
  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (task.childThreadId === null || request.triageState === "escalated_to_user") return;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const prefix = wakeKeyPrefix(request.kind);
    if (isApprovalRequestKind(request.kind)) {
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}:${key}`),
        threadId: task.threadId,
        messageId: MessageId.make(`message:${prefix}:${key}`),
        text: `Delegated task ${task.id} is blocked waiting for user approval (${request.kind}) in child thread ${task.childThreadId} (requestId ${request.id}). Agents cannot approve permission requests on the user's behalf: briefly notify the user to review and approve or decline it in that thread (do not wait or poll; once the user responds, the child will continue and wake you when done). If it is no longer pending, the user already resolved it.`,
        notification: {
          source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
          outcome: "updated",
          summary: `Delegated task${label === undefined ? "" : ` "${label}"`} needs approval`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      return;
    }
    const situation =
      request.responseCapability.type === "message"
        ? `Delegated task ${task.id} asked a question and is still working.`
        : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${prefix}:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:${prefix}:${key}`),
      text: `${situation} Read it with t3_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; include a short reason. Otherwise use action escalate on this request, optionally with recommendation {optionIndex (zero-based), reason}. Never ask the user again. If it is no longer pending, it was answered or dismissed.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    requests: ReadonlyArray<{
      readonly id: RuntimeRequestId;
      readonly kind: OrchestrationV2RuntimeRequest["kind"];
    }>,
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const request of requests) {
      const key = `${parentThreadId}:${request.id}`;
      const prefix = wakeKeyPrefix(request.kind);
      const messageId = MessageId.make(`message:${prefix}:${key}`);
      const queued = parent.runs.find(
        (run) => run.status === "queued" && run.userMessageId === messageId,
      );
      if (queued === undefined) continue;
      yield* engine
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`server:${prefix}-cancel:${key}`),
          threadId: parentThreadId,
          runId: queued.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cancelling a delegated task request wake failed", {
              threadId: parentThreadId,
              requestId: request.id,
              kind: request.kind,
              cause,
            }),
          ),
        );
    }
  });

  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (
          !["completed", "failed", "waiting", "cancelled", "interrupted", "rolled_back"].includes(
            event.payload.status,
          )
        )
          return;
        for (const [id, entry] of pending) {
          if (
            entry.parentId === event.threadId &&
            (entry.runId === event.payload.id ||
              event.payload.userMessageId ===
                `message:delegated-task-question:${event.threadId}:${id}`)
          ) {
            yield* release(entry.threadId, id);
          }
        }
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          subagentRunIds: [event.payload.id],
          subagentStatuses: ["idle", "pending", "running", "waiting"],
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.completionWake !== "settled_only" ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null
          ) {
            continue;
          }
          // A question can arrive after the parent read, so check each child separately.
          const child = yield* projections.getThreadRecords(
            task.childThreadId,
            ["runtimeRequests"],
            {
              runtimeRequestStatuses: ["pending"],
            },
          );
          for (const request of child.runtimeRequests) {
            if (
              !isNotifiableRequestKind(request.kind) ||
              request.responseCapability.type !== "live"
            ) {
              continue;
            }
            yield* wakeParent(task, request).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task request failed", {
                  taskId: task.id,
                  requestId: request.id,
                  kind: request.kind,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !["completed", "failed", "cancelled", "interrupted"].includes(task.status)
        ) {
          return;
        }
        // A settled task can no longer use an answer to its still-pending questions or approvals.
        const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
          "runtimeRequests",
        ]);
        const notifiable = runtimeRequests.filter((request) =>
          isNotifiableRequestKind(request.kind),
        );
        if (notifiable.length === 0) return;
        const { nodes } = yield* projections.getThreadRecords(task.childThreadId, ["nodes"], {
          nodeIds: notifiable.map((request) => request.nodeId),
        });
        const child = yield* projections.getThreadRecords(task.childThreadId, ["runs"], {
          runIds: nodes.flatMap((node) => node.runId ?? []),
        });
        const taskRunIds = new Set(
          child.runs
            .filter(
              (run) =>
                run.delegatedTaskId === task.id ||
                (run.delegatedTaskId === undefined &&
                  child.thread.forkedFrom?.type === "node" &&
                  child.thread.forkedFrom.nodeId === task.id),
            )
            .map((run) => run.id),
        );
        const taskNodeIds = new Set(
          nodes
            .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
            .map((node) => node.id),
        );
        yield* cancelQueuedWakes(
          task.threadId,
          notifiable
            .filter((request) => taskNodeIds.has(request.nodeId))
            .map((request) => ({ id: request.id, kind: request.kind })),
        );
        return;
      }
      if (
        event.type !== "runtime-request.updated" ||
        !isNotifiableRequestKind(event.payload.kind)
      ) {
        return;
      }
      if (event.payload.status !== "pending" || event.payload.triageState === "escalated_to_user")
        pending.delete(event.payload.id);
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null) {
        if (child.delegatedFrom) yield* track(event.threadId, event.payload);
        return;
      }
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      if (request?.triageState === "answered_by_coordinator" && request.answers) {
        const { item, node } = yield* projections.getRuntimeResponseContext(
          event.threadId,
          request.id,
        );
        const runs = yield* projections.getThreadRecords(event.threadId, ["runs"]);
        const taskId =
          runs.runs.find((run) => run.id === node?.runId)?.delegatedTaskId ??
          (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
        if (taskId && item?.type === "user_input_request") {
          yield* engine.dispatch({
            type: "delegated_task.questions.sync",
            parentThreadId,
            taskId,
            commandId: CommandId.make(`server:co-answer:${taskId}:${request.id}`),
            questions: [
              {
                requestId: request.id,
                createdAt: DateTime.formatIso(request.createdAt),
                questions: item.questions,
                answers: request.answers,
                triageState: request.triageState,
                ...(request.coordinatorReason
                  ? { coordinatorReason: request.coordinatorReason }
                  : {}),
              },
            ],
          });
        }
      }
      if (
        event.payload.status !== "pending" ||
        request?.status !== "pending" ||
        request.triageState === "escalated_to_user"
      ) {
        yield* cancelQueuedWakes(parentThreadId, [
          { id: event.payload.id, kind: event.payload.kind },
        ]);
        return;
      }
      yield* track(event.threadId, request);
      if (isApprovalRequestKind(request.kind) && request.responseCapability.type !== "live") {
        return;
      }
      const {
        runs: [askingRun],
      } = yield* projections.getThreadRecords(child.id, ["runs"], {
        runIds: event.runId === undefined ? [] : [event.runId],
      });
      const run =
        askingRun ??
        (yield* projections.getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })).runs[0];
      const taskId =
        run?.delegatedTaskId ??
        (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
      if (taskId === undefined) return;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
        runStatuses: ["preparing", "starting", "running"],
      });
      const task = parent.subagents.find((candidate) => candidate.origin === "app_owned");
      if (
        task === undefined ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      if (isQuietFollowup(task, child)) {
        const controls = yield* projections.getDelegatedChildControls(child.id, {
          taskIds: [task.id],
          windowSize: Orchestrator.DELEGATED_CHILD_RUN_WINDOW,
        });
        const { messages } = yield* projections.getThreadRecords(child.id, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: delegatedTaskRuns(controls, task.id).map(({ id }) => id),
        });
        if (!parentJoinedFollowup(messages, parentThreadId)) return;
      }
      // A blocking delegate_task wait delivers the question itself.
      if (
        task.completionWake === "settled_only" &&
        event.payload.responseCapability.type === "live" &&
        parent.runs.some((run) => run.id === task.runId)
      ) {
        const entry = pending.get(request.id);
        if (entry && task.runId) entry.runId = task.runId;
        return;
      }
      yield* wakeParent(task, request);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a delegated task question failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Every wake and cancel goes to the parent, so keying by it keeps a question's wake ahead of
  // its task's cancel while a busy parent's lock delays only that parent's reactions.
  const parentOf = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return Effect.succeed(event.threadId);
      case "subagent.updated":
        return Effect.succeed(event.payload.threadId);
      case "runtime-request.updated":
        return isNotifiableRequestKind(event.payload.kind)
          ? projections
              .getThread(event.threadId)
              .pipe(
                Effect.map(
                  (child) =>
                    child.lineage.parentThreadId ?? (child.delegatedFrom ? child.id : null),
                ),
              )
          : Effect.succeed(null);
      default:
        return Effect.succeed(null);
    }
  };

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskQuestionReactor.start",
  )(function* () {
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        parentOf(event).pipe(
          Effect.flatMap((parentThreadId) =>
            parentThreadId === null
              ? Effect.void
              : parentReactions.run(parentThreadId, handle(event)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("finding the parent of a delegated task question failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* Effect.forEach(
          yield* projections.getAwaitingQuestions,
          (row) =>
            Effect.gen(function* () {
              const request = yield* projections.getRuntimeRequest(row.threadId, row.requestId);
              if (
                !request ||
                request.status !== "pending" ||
                request.triageState !== "awaiting_coordinator"
              )
                return;
              yield* track(row.threadId, request);
              const owner = request.triageCoordinator;
              if (owner && !owner.environmentId) {
                const { runs } = yield* projections.getThreadRecords(owner.threadId, ["runs"], {
                  runForMessageId: MessageId.make(
                    `message:delegated-task-question:${owner.threadId}:${request.id}`,
                  ),
                });
                if (
                  !runs.some((run) =>
                    ["running", "starting", "queued", "preparing"].includes(run.status),
                  )
                )
                  yield* release(row.threadId, row.requestId);
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          { discard: true },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );
  });

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
