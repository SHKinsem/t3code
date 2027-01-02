import {
  CommandId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  RuntimeRequestId,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2RemotePeerAlert,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  isTopicCoordinator,
  type OrchestrationV2ThreadWatchdog,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpThreadContextSignal,
  type OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpThreadWaitPendingApproval,
} from "@t3tools/contracts/orchestratorMcp";
import {
  type PeerLinkAnswerPendingQuestionInput,
  type PeerLinkAnswerPendingQuestionResult,
  type PeerLinkError,
  PeerLinkPendingQuestionError,
} from "@t3tools/contracts/peerLink";
import { type ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  childAssignment,
  guardDelegation,
  independentModels,
  independentReviewPrompt,
  independentReviewSchema,
} from "../mcp/delegationPolicy.ts";
import { PendingRequestTool } from "../mcp/toolkits/thread/tools.ts";
import { delegatedTaskIcon } from "@t3tools/shared/delegatedTaskIcon";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";

import * as ToolFailures from "../mcp/ToolFailures.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  type ProjectListRow,
  ProjectToolkit,
  THREAD_LAUNCH_MESSAGE_LIMIT,
} from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { formatThreadContextGuardrailNote } from "../orchestration-v2/ThreadContextGuard.ts";
import {
  buildCoordinatorSilentAlertMessage,
  remoteWatchdogStateCommandId,
  sameWatchdogState,
  watchdogAlertCommandId,
  watchdogAlertMessageId,
} from "../orchestration-v2/WaitingThreadWatchdog.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DelegationEnvelope from "../mcp/DelegationEnvelope.ts";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerHandoffs from "./PeerHandoffs.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import {
  REMOTE_APPROVAL_MESSAGE_PREFIX,
  REMOTE_QUESTION_MESSAGE_PREFIX,
  remoteApprovalNotice,
  remoteApprovalPrefix,
  remoteQuestionNotice,
  remoteQuestionPrefix,
  questionCursor,
  runtimeRequestCursor,
} from "./remoteQuestion.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** How often the open remote task index is reconciled to catch any task missing a follower. */
const FOLLOW_RECONCILE_INTERVAL = Duration.minutes(1);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** Continuous peer-unreachable backoff duration before surfacing an offline alert on active tasks. */
export const DEFAULT_REMOTE_PEER_OFFLINE_ALERT_THRESHOLD = Duration.minutes(3);
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);
/** How often open remote tasks are reconciled after startup; tests step it by hand. */
export const FollowReconcileSchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowReconcileSchedule",
  {
    defaultValue: () => Schedule.spaced(FOLLOW_RECONCILE_INTERVAL),
  },
);
/** How long a remote peer must stay unreachable before surfacing an offline alert; tests can narrow it. */
export const RemotePeerOfflineAlertThreshold = Context.Reference<Duration.Duration>(
  "t3/peer/RemoteDelegation/RemotePeerOfflineAlertThreshold",
  {
    defaultValue: () => DEFAULT_REMOTE_PEER_OFFLINE_ALERT_THRESHOLD,
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly peers: Effect.Success<typeof PeerHandoffs.make>;
    readonly peerProject: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      requested?: ProjectId,
    ) => Effect.Effect<ProjectId, OrchestratorMcpFailure>;
    readonly checkProject: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      options?: PeerForwarding.PeerForwardingCallOptions,
    ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
    /** Whether a linked environment is currently reachable, without waking it. */
    readonly checkEnvironment: (environmentId: EnvironmentId) => Effect.Effect<{
      readonly label: string | null;
      readonly reachable: boolean;
    }>;
    /** Ensures a linked environment answers, running its wake command if configured. */
    readonly ensureReachable: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly label: string; readonly woke: boolean }, OrchestratorMcpFailure>;
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
        /** Default delegate model selection applied when target omits provider/model. */
        readonly defaultModelSelection?: ModelSelection | null;
        /** Skip redundant wake/reachability pre-check when caller already ran `ensureReachable`. */
        readonly alreadyReachable?: boolean;
        readonly reviewCommit?: string;
      },
    ) => Effect.Effect<
      { readonly taskId: NodeId; readonly warning?: string },
      OrchestratorMcpFailure
    >;
    /**
     * Records a new task when a send, or an answer to a question (`answeredRequestId`), started
     * or queued a run on the thread of one of this thread's finished tasks, as a follow-up to a
     * child here does. Anything else is returned as it came. So is an answer to a question of a
     * task that is still open, since that task waits for the answer's run too.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<
        OrchestratorMcpThreadSendInput,
        "message" | "clientRequestId" | "outputSchema"
      > & {
        readonly answeredRequestId?: RuntimeRequestId;
      },
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      options?: { readonly requireLatest?: boolean },
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * Live status + optional context signal for a remote task, read in one round-trip.
     * Optional on service test doubles so older mocks keep working unchanged.
     */
    readonly runSnapshot?: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      options?: { readonly requireLatest?: boolean },
    ) => Effect.Effect<{
      readonly status: OrchestratorMcpThreadRun["status"] | null;
      readonly contextSignal: OrchestratorMcpThreadContextSignal | undefined;
    }>;
    /**
     * Synchronizes a renamed remote thread's title onto the calling parent thread's matching
     * remote subagent records (`subagent.title` and `remoteChild.title`).
     */
    readonly syncTitle: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      title: string,
    ) => Effect.Effect<void>;
    /**
     * Proxies a human user's answer to an escalated (or pending user-input) question on a
     * delegated remote child thread via the coordinator's PeerLink, enforcing delegation
     * ownership, `T3-Mode-Limit`, and `linkOrigin`.
     */
    readonly answerPendingQuestion: (
      input: PeerLinkAnswerPendingQuestionInput,
    ) => Effect.Effect<PeerLinkAnswerPendingQuestionResult, PeerLinkPendingQuestionError>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const fromPeerLinkError = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "unknown_link"
        ? "invalid_request"
        : error.reason === "expired" ||
            error.reason === "incompatible" ||
            error.reason === "disabled"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });

const MAX_LISTED_PROJECT_CANDIDATES = 20;

/**
 * Match an open app-owned remote task strictly by `targetRunId` (never wildcarding missing `runId`).
 * Without `targetRunId`, return the latest open task only when `allowLatestWithoutRunId` is set.
 */
export function matchOpenRemoteTask(
  subagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: {
    readonly targetRunId?: RunId | null | undefined;
    readonly allowLatestWithoutRunId?: boolean;
  },
): OrchestrationV2Subagent | undefined {
  if (subagents === undefined) return undefined;
  const openRemoteTasks = subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.result === null &&
      task.completionDelivery?.state !== "disposed" &&
      task.remoteChild !== undefined &&
      task.remoteChild.environmentId === environmentId &&
      task.remoteChild.threadId === threadId,
  );
  if (openRemoteTasks.length === 0) return undefined;
  const startedAtMs = (task: OrchestrationV2Subagent) =>
    task.startedAt === null ? 0 : DateTime.toEpochMillis(task.startedAt);
  const latestOf = (tasks: ReadonlyArray<OrchestrationV2Subagent>) =>
    tasks.reduce<OrchestrationV2Subagent | undefined>(
      (latest, task) =>
        latest === undefined || startedAtMs(task) >= startedAtMs(latest) ? task : latest,
      undefined,
    );
  const targetRunId = options?.targetRunId ?? undefined;
  if (targetRunId !== undefined) {
    const matching = openRemoteTasks.filter((task) => task.remoteChild?.runId === targetRunId);
    return (
      matching.find((task) => task.remoteChild?.hasOutputSchema === true) ?? latestOf(matching)
    );
  }
  if (options?.allowLatestWithoutRunId !== true) {
    return undefined;
  }
  return latestOf(openRemoteTasks);
}

/** Snapshot and live run updates overlap. Release each original question once per wait. */
export function questionReleaseHandler<E>(
  ids: Map<MessageId, RuntimeRequestId>,
  escalate: (id: RuntimeRequestId) => Effect.Effect<unknown, E>,
) {
  return Effect.fnUntraced(function* (run: { userMessageId: MessageId; status: string }) {
    const id = ids.get(run.userMessageId);
    if (
      !id ||
      !["completed", "failed", "cancelled", "interrupted", "waiting", "rolled_back"].includes(
        run.status,
      )
    )
      return;
    ids.delete(run.userMessageId);
    yield* escalate(id).pipe(
      Effect.retry({ times: 1, schedule: Schedule.spaced("250 millis") }),
      Effect.ignore({ log: true }),
    );
  });
}

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const followReconcile = yield* FollowReconcileSchedule;
  const peerOfflineAlertThreshold = yield* RemotePeerOfflineAlertThreshold;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const envelopes = yield* DelegationEnvelope.make;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const projectContext = yield* Effect.serviceOption(ProjectContextService.ProjectContextService);
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const peers = yield* PeerHandoffs.make;
  const resultLocks = yield* KeyedLock.make<string>();

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  const syncRemoteTaskTitle = Effect.fn("RemoteDelegation.syncRemoteTaskTitle")(function* (
    parentThreadId: ThreadId,
    environmentId: EnvironmentId,
    remoteThreadId: ThreadId,
    rawTitle: string,
  ) {
    const title = rawTitle.trim();
    if (title.length === 0) return;
    const { subagents } = yield* threads.getThreadRecords(parentThreadId, ["subagents"], {
      subagentRemoteChild: { environmentId, threadId: remoteThreadId },
    });
    const needsSync = subagents.some(
      (task) =>
        task.origin === "app_owned" &&
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === remoteThreadId &&
        (task.title !== title || task.remoteChild.title !== title),
    );
    if (!needsSync) return;
    const attempt = yield* random.uuidV4();
    yield* threads.dispatch({
      type: "delegated_task.remote.metadata",
      commandId: CommandId.make(
        `command:remote-task-title:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(remoteThreadId)}:${attempt}`,
      ),
      parentThreadId,
      remoteChild: { environmentId, threadId: remoteThreadId },
      title: TrimmedNonEmptyString.make(title),
    });
  });

  const syncTitle: RemoteDelegation["Service"]["syncTitle"] = Effect.fn(
    "RemoteDelegation.syncTitle",
  )(function* (scope, environmentId, threadId, title) {
    if (scope.thread === undefined) return;
    yield* syncRemoteTaskTitle(scope.thread.threadId, environmentId, threadId, title).pipe(
      Effect.ignoreCause({ log: true }),
    );
  });

  const syncRemotePeerOfflineAlert = Effect.fn("RemoteDelegation.syncRemotePeerOfflineAlert")(
    function* (
      parentThreadId: ThreadId,
      taskId: NodeId,
      peerOfflineAlert: OrchestrationV2RemotePeerAlert | null,
    ) {
      const { task } = yield* readTask(parentThreadId, taskId);
      const current = task?.remoteChild;
      if (current === undefined) return;
      if (peerOfflineAlert !== null && task?.result !== null) return;
      const existing = current.peerOfflineAlert;
      const unchanged =
        peerOfflineAlert === null
          ? existing === undefined
          : existing !== undefined &&
            existing.unreachableSince === peerOfflineAlert.unreachableSince &&
            existing.alertedAt === peerOfflineAlert.alertedAt &&
            existing.failureCount === peerOfflineAlert.failureCount &&
            existing.reason === peerOfflineAlert.reason;
      if (unchanged) return;
      const attempt = yield* random.uuidV4();
      yield* threads.dispatch({
        type: "delegated_task.remote.metadata",
        commandId: CommandId.make(`command:remote-task-offline:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        peerOfflineAlert,
      });
    },
  );

  const checkEnvironment: RemoteDelegation["Service"]["checkEnvironment"] = Effect.fn(
    "RemoteDelegation.checkEnvironment",
  )(function* (environmentId) {
    if (links.disabled !== undefined) {
      return { label: null, reachable: false };
    }
    const summary = yield* links
      .status(environmentId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(summary)) {
      return { label: null, reachable: false };
    }
    return {
      label: summary.value.label,
      reachable: summary.value.status === "reachable",
    };
  });

  const ensureReachable: RemoteDelegation["Service"]["ensureReachable"] = Effect.fn(
    "RemoteDelegation.ensureReachable",
  )(function* (environmentId) {
    const result = yield* links
      .ensureReachable(environmentId)
      .pipe(Effect.mapError(fromPeerLinkError));
    return { label: result.link.label, woke: result.woke };
  });

  /** The peer's project with this thread's repository, its sole project when this project has no repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
    strict = false,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    const rows: Array<ProjectListRow> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      rows.push(...listed.projects);
      cursor = listed.nextCursor;
    }
    if (identity === null) {
      if (strict) return yield* PeerHandoffs.denied;
      if (rows.length === 1) return rows[0]!.id;
      if (rows.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message:
            "Pass target.projectId: this thread's project has no repository to match there, and the linked environment has no projects yet. Create one with t3_project_create.",
        });
      }
      const shown = rows.slice(0, MAX_LISTED_PROJECT_CANDIDATES);
      const candidates = shown.map((project) => `${project.title} (${project.id})`).join(", ");
      const more = rows.length > shown.length ? `, and ${rows.length - shown.length} more` : "";
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: `Pass target.projectId: this thread's project has no repository to match there. Available projects in this linked environment: ${candidates}${more}.`,
      });
    }
    const matches = projectsWithRepository(rows, identity);
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${repositoryGroupingKeyOf(identity)}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  const peerProject: RemoteDelegation["Service"]["peerProject"] = Effect.fn(
    "RemoteDelegation.peerProject",
  )(function* (scope, environmentId, requested) {
    if (!scope.thread) return yield* PeerHandoffs.denied;
    const thread = yield* threads
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.mapError(() => PeerHandoffs.denied));
    if (!thread || thread.deletedAt || thread.archivedAt) return yield* PeerHandoffs.denied;
    const project =
      thread.delegatedFrom?.environmentId === environmentId
        ? thread.delegatedFrom.projectId
        : ((yield* peers.mapping(thread.projectId, environmentId)) ??
          (yield* resolveRemoteProject(
            { ...scope, thread: scope.thread },
            environmentId,
            thread.projectId,
            undefined,
            true,
          ).pipe(Effect.mapError(() => PeerHandoffs.denied))));
    if (project === undefined || (requested !== undefined && requested !== project))
      return yield* PeerHandoffs.denied;
    return project;
  });

  const checkProject: RemoteDelegation["Service"]["checkProject"] = Effect.fn(
    "RemoteDelegation.checkProject",
  )(function* (scope, environmentId, threadId, options) {
    if (!scope.thread) return yield* PeerHandoffs.denied;
    const { thread } = yield* threads
      .getThreadRecords(scope.thread.threadId, [])
      .pipe(Effect.mapError(() => PeerHandoffs.denied));
    if (thread.deletedAt || thread.archivedAt) return yield* PeerHandoffs.denied;
    if (yield* peers.owns(thread.id, environmentId, threadId)) return true;
    // Repository matching and remote delegation provenance may authorize an online peer,
    // but only a project mapping known here may wake one for the initial check.
    const wakeIfUnreachable =
      options?.wakeIfUnreachable === true &&
      (thread.delegatedFrom?.environmentId === environmentId
        ? thread.delegatedFrom.projectId !== undefined
        : (yield* peers.mapping(thread.projectId, environmentId)) !== undefined);
    const { thread: remote } = yield* forwarding
      .readThread(
        scope,
        environmentId,
        {
          threadId,
          limit: 1,
          runLimit: 1,
          maxCharsPerItem: 1,
        },
        { wakeIfUnreachable },
      )
      .pipe(
        Effect.mapError((error) =>
          error.code === "thread_not_found" ? PeerHandoffs.denied : error,
        ),
      );
    if (remote.threadId !== threadId) return yield* PeerHandoffs.denied;
    const origin = remote.delegatedFrom;
    if (origin?.environmentId === hereId && origin.projectId === thread.projectId) return false;
    yield* peerProject(scope, environmentId, remote.projectId);
    return false;
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const parent = yield* threads
        .getThreadRecords(scope.thread.threadId, ["runs"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
        })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; any failed read is reported as thread not found
              new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "The calling thread was not found.",
              }),
          ),
        );
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      yield* guardDelegation(parent.thread, scope.thread.coordinator === true, input);
      const nested = isTopicCoordinator(parent.thread);
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      if (input.alreadyReachable !== true) {
        yield* ensureReachable(target.environmentId);
      }
      if (nested || input.topic) {
        const capabilities = yield* forwarding.call(
          scope,
          RemoteCapabilitiesTool,
          target.environmentId,
          {},
        );
        if (capabilities.features.maxDelegationDepth !== 2)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Upgrade the linked environment before launching topics or L2 tasks. It cannot enforce the delegation limit.",
          });
      }
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
      const linkFullAccess =
        parent.thread.runtimeMode === "full-access" &&
        (yield* links.get(target.environmentId).pipe(
          Effect.map((link) => Option.getOrUndefined(link)?.access === "full-access"),
          Effect.orElseSucceed(() => false),
        ));
      // Shares the enclosing `RemoteDelegation.delegate` span; only filters local option descriptors.
      const sanitizeOptions = Effect.fnUntraced(function* (
        providerId: ProviderInstanceId,
        rawOptions: ModelSelection["options"],
      ) {
        if (rawOptions === undefined || linkFullAccess) return rawOptions;
        return withoutAgentModePicks(
          rawOptions,
          providerOptionDescriptors(
            (yield* providerRegistry.getProviders).find(
              (provider) => provider.instanceId === providerId,
            ),
          ),
        );
      });
      const defaultDelegate = input.defaultModelSelection ?? null;
      const hasExplicitModel = target.model !== undefined;
      const requestedTier = hasExplicitModel ? undefined : (target.tier ?? input.tier);
      const requestedPolicyVersion = target.policyVersion;
      const hasExplicitProvider =
        target.providerInstanceId !== undefined || target.driverKind !== undefined;
      const resolvedDriverInstanceId =
        requestedTier !== undefined || target.driverKind === undefined
          ? undefined
          : yield* resolveRemoteInstance(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              inheritedInstanceId: inherited.instanceId,
            });
      const defaultMatchesTarget =
        requestedTier === undefined &&
        defaultDelegate !== null &&
        !hasExplicitModel &&
        (!hasExplicitProvider ||
          (target.driverKind === undefined
            ? target.providerInstanceId === defaultDelegate.instanceId
            : resolvedDriverInstanceId === defaultDelegate.instanceId));

      const fallbackInstanceId =
        resolvedDriverInstanceId ?? target.providerInstanceId ?? inherited.instanceId;
      const fallbackModel =
        target.model ?? (fallbackInstanceId === inherited.instanceId ? inherited.model : undefined);
      const fallbackInheritedOptions =
        fallbackInstanceId === inherited.instanceId && fallbackModel === inherited.model
          ? inherited.options
          : undefined;
      const fallbackOptions =
        target.options ?? (yield* sanitizeOptions(fallbackInstanceId, fallbackInheritedOptions));

      let selectedModel: ModelSelection | undefined;
      let fallbackSelection: ModelSelection | undefined;
      let modelWarning: string | undefined;

      if (requestedTier !== undefined) {
        // Resolve tier on the target environment against its own provider instances and synced policy.
        selectedModel = undefined;
      } else if (defaultMatchesTarget) {
        const defaultOptions =
          target.options ??
          (yield* sanitizeOptions(defaultDelegate.instanceId, defaultDelegate.options));
        selectedModel = {
          instanceId: defaultDelegate.instanceId,
          model: defaultDelegate.model,
          ...(defaultOptions === undefined ? {} : { options: defaultOptions }),
        };
        if (fallbackModel !== undefined) {
          fallbackSelection = {
            instanceId: fallbackInstanceId,
            model: fallbackModel,
            ...(fallbackOptions === undefined ? {} : { options: fallbackOptions }),
          };
        }
        // Check remote capabilities so a missing or disabled default provider falls back cleanly
        // without failing the launch, and drop stale options that the remote model does not offer.
        const remoteCaps = yield* forwarding
          .call(scope, RemoteCapabilitiesTool, target.environmentId, {})
          .pipe(Effect.option);
        if (Option.isSome(remoteCaps)) {
          const remoteProvider = remoteCaps.value.providers.find(
            (provider) => provider.providerInstanceId === defaultDelegate.instanceId,
          );
          if (remoteProvider === undefined || !remoteProvider.canRunChildTask) {
            if (!hasExplicitProvider && fallbackSelection !== undefined) {
              const reason =
                remoteProvider === undefined
                  ? `Provider instance ${defaultDelegate.instanceId} is not available in the linked environment.`
                  : `Provider instance ${defaultDelegate.instanceId} is unavailable in the linked environment (${remoteProvider.constraints.join(", ") || "disabled"}).`;
              modelWarning = `Default delegate model ${defaultDelegate.instanceId}/${defaultDelegate.model} is unavailable (${reason}); fell back to ${fallbackSelection.instanceId}/${fallbackSelection.model}.`;
              selectedModel = fallbackSelection;
              fallbackSelection = undefined;
            }
          } else if (target.options === undefined && defaultOptions !== undefined) {
            const remoteModel = remoteProvider.models.find(
              (candidate) => candidate.id === defaultDelegate.model,
            );
            if (remoteModel?.options !== undefined) {
              const valid = defaultOptions.filter((option) =>
                remoteModel.options!.some(
                  (descriptor) =>
                    descriptor.id === option.id && descriptor.values.includes(option.value),
                ),
              );
              selectedModel = {
                instanceId: defaultDelegate.instanceId,
                model: defaultDelegate.model,
                options: valid,
              };
            }
          }
        }
      } else {
        if (fallbackModel === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass target.model from orchestrator_capabilities with this environmentId.",
          });
        }
        selectedModel = {
          instanceId: fallbackInstanceId,
          model: fallbackModel,
          ...(fallbackOptions === undefined ? {} : { options: fallbackOptions }),
        };
      }
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const review = nested && input.role === "review";
      if (
        review &&
        (!input.reviewCommit ||
          selectedModel === undefined ||
          !independentModels(parent.thread.modelSelection, selectedModel))
      )
        return yield* new OrchestratorMcpFailure({
          code: "model_unavailable",
          message: "A review requires a fixed commit and a different model family and provider.",
        });
      const binding =
        review && input.reviewCommit && selectedModel !== undefined
          ? {
              commitSha: input.reviewCommit,
              implementer: parent.thread.modelSelection,
              reviewer: selectedModel,
            }
          : undefined;
      const assignment = childAssignment(parent.thread, hereId, input.topic === true, binding);
      const projectId =
        nested || input.topic
          ? yield* peerProject(scope, target.environmentId, target.projectId)
          : yield* resolveRemoteProject(
              scope,
              target.environmentId,
              parent.thread.projectId,
              target.projectId,
            );
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const projectContextBlock =
        !binding && Option.isSome(projectContext)
          ? yield* projectContext.value
              .formatPromptContext({
                projectId: parent.thread.projectId,
                remoteHome: { environmentId: hereId, projectId: parent.thread.projectId },
                ...(input.contextIds === undefined ? {} : { preExpandIds: input.contextIds }),
              })
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("remote-delegation.project-context-read-failed", {
                    parentProjectId: parent.thread.projectId,
                    cause,
                  }),
                ),
                Effect.orElseSucceed(() => ""),
              )
          : "";
      const envelope = binding
        ? {
            text: independentReviewPrompt(binding.commitSha),
            outputSchema: independentReviewSchema(),
            peerEnvelope: undefined,
          }
        : yield* envelopes.prepare(
            scope,
            input,
            { environmentId: target.environmentId },
            parent.thread.projectId,
            projectContextBlock,
            {
              checkRemoteProject: (s, envId, tid) =>
                checkProject(s, envId, tid, { wakeIfUnreachable: true }),
            },
          );
      const launchMessage = envelope.text;
      if (launchMessage.length > THREAD_LAUNCH_MESSAGE_LIMIT) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Remote launch exceeds ${THREAD_LAUNCH_MESSAGE_LIMIT} characters including project context and worker instructions. Shorten the brief or forward only the relevant verbatim passage.`,
        });
      }
      const appearance = { role: input.role, icon: delegatedTaskIcon(input) };
      const title = input.title ?? parent.thread.title;
      const launchWith = (modelSelection: ModelSelection | undefined) =>
        forwarding
          .call(scope, ProjectToolkit.tools.t3_thread_launch, target.environmentId, {
            projectId,
            title,
            ...(modelSelection === undefined ? {} : { modelSelection }),
            ...(requestedTier === undefined ? {} : { modelTier: requestedTier }),
            ...(requestedPolicyVersion === undefined
              ? {}
              : { modelTierPolicyVersion: requestedPolicyVersion }),
            ...(requestedTier !== undefined && target.providerInstanceId !== undefined
              ? { modelTierProviderInstanceId: target.providerInstanceId }
              : {}),
            ...(requestedTier !== undefined && target.driverKind !== undefined
              ? { modelTierDriverKind: target.driverKind }
              : {}),
            ...(requestedTier !== undefined && target.options !== undefined
              ? { modelTierOptions: target.options }
              : {}),
            ...(runtimeMode === undefined ? {} : { runtimeMode }),
            ...(interactionMode === undefined ? {} : { interactionMode }),
            // A remote worktree branches from the peer project's default branch, fetching only its configured remote.
            // Shared is explicit so the peer's own new-thread default (possibly worktree) does not apply.
            workspaceStrategy: binding
              ? { type: "worktree" as const, baseRef: binding.commitSha, startFromOrigin: false }
              : input.topic || input.isolation === "worktree"
                ? { type: "worktree" as const, startFromOrigin: true }
                : { type: "root" as const },
            message: launchMessage,
            ...(envelope.peerEnvelope ? { peerEnvelope: envelope.peerEnvelope } : {}),
            ...(envelope.outputSchema ? { outputSchema: envelope.outputSchema } : {}),
            clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
            // The thread there shows it is this thread's subagent, with a way back.
            parentDepth: nested ? 1 : 0,
            delegatedFrom: {
              ...appearance,
              ...(requestedTier === undefined ? {} : { modelTier: requestedTier }),
              assignment,
              ...(scope.thread.coordinator || nested
                ? { workerMcpServers: input.mcpServers ?? [] }
                : {}),
              environmentId: hereId,
              threadId: parent.thread.id,
              title: parent.thread.title,
              projectId: parent.thread.projectId,
            },
          })
          .pipe(
            Effect.catchIf(
              (error) =>
                !review &&
                input.isolation === "worktree" &&
                error.code === "invalid_request" &&
                error.message.includes("baseRef"),
              () =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    'This linked environment does not yet support isolation "worktree" on delegate_task. Update the peer, omit isolation, or use t3_thread_launch with environmentId and an explicit workspaceStrategy.baseRef.',
                }),
            ),
          );
      const isDefaultModelLaunchFailure = (error: OrchestratorMcpFailure) =>
        error.code === "model_unavailable" ||
        (!hasExplicitProvider &&
          (error.code === "provider_unavailable" ||
            (error.code === "invalid_request" && /disabled/i.test(error.message))));
      const launched = yield* launchWith(selectedModel).pipe(
        Effect.catchIf(
          (error) =>
            !review &&
            selectedModel !== undefined &&
            fallbackSelection !== undefined &&
            isDefaultModelLaunchFailure(error),
          (error) => {
            const fallback = fallbackSelection!;
            const current = selectedModel!;
            modelWarning = `Default delegate model ${current.instanceId}/${current.model} is unavailable (${error.message}); fell back to ${fallback.instanceId}/${fallback.model}.`;
            return Effect.logWarning("remote-delegation.default-model-fallback", {
              environmentId: target.environmentId,
              defaultInstanceId: current.instanceId,
              defaultModel: current.model,
              fallbackInstanceId: fallback.instanceId,
              fallbackModel: fallback.model,
              code: error.code,
            }).pipe(Effect.andThen(launchWith(fallback)));
          },
        ),
      );
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
      );
      const remoteChild: OrchestrationV2RemoteTaskChild = {
        environmentId: target.environmentId,
        threadId: launched.threadId,
        ...(envelope.outputSchema ? { hasOutputSchema: true } : {}),
        label: link?.label ?? target.environmentId,
        title,
        ...(launched.runId === null ? {} : { runId: launched.runId }),
      };
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId: scope.thread.threadId,
          parentRunId: parentRun.id,
          parentNodeId,
          task: input.task,
          assignment,
          ...appearance,
          ...(input.title === undefined ? {} : { title: input.title }),
          // The driver runs there; this side only labels the task with it.
          driver: ProviderDriverKind.make("remote"),
          modelSelection: launched.modelSelection,
          remoteChild,
          completionWake: input.mode === "wait" ? "settled_only" : "always",
        })
        .pipe(
          // The cause goes to the log; the caller learns only that recording failed.
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.record-failed", {
              parentThreadId: scope.thread.threadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to record the delegated task.",
              }),
          ),
          // Nothing here follows a thread the task was never recorded for, so stop it there.
          // A crash between the launch and this record still leaves it running there
          // until a retry with the same clientRequestId records it.
          Effect.tapError(() =>
            stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => task.remoteChild?.threadId === launched.threadId)?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The delegated task was not recorded.",
        });
      }
      yield* peers
        .subscribe(parent.thread, target.environmentId, launched.threadId)
        .pipe(Effect.ignoreCause({ log: true }));
      yield* ensureFollowing(scope.thread.threadId, taskId);
      const warning = modelWarning ?? launched.warning;
      return { taskId, ...(warning === undefined ? {} : { warning }) };
    },
  );

  const trackRun: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.trackRun")(
    function* (scope, environmentId, request, sent) {
      if (scope.thread === undefined) return sent;
      const parentThreadId = scope.thread.threadId;
      const { answeredRequestId } = request;
      const remoteTitle = sent.threadTitle?.trim() || undefined;
      if (remoteTitle !== undefined) {
        yield* syncRemoteTaskTitle(parentThreadId, environmentId, sent.threadId, remoteTitle).pipe(
          Effect.ignoreCause({ log: true }),
        );
      }
      const unrecorded = Effect.fnUntraced(function* (cause: unknown) {
        yield* Effect.logWarning("remote-delegation.followup-record-failed", {
          parentThreadId,
          cause,
        });
        return yield* ToolFailures.orchestrationFailure(
          "follow_up",
          request.clientRequestId === undefined
            ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
            : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
        );
      });
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"], {
          subagentRemoteChild: { environmentId, threadId: sent.threadId },
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
          includeLatestExecutedRun: true,
        })
        .pipe(
          Effect.catch((cause) =>
            answeredRequestId === undefined ? Effect.undefined : unrecorded(cause),
          ),
        );
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const there = parent?.subagents.filter(isThere) ?? [];
      if (answeredRequestId !== undefined) {
        // That run is already a task, or already gave one its result.
        const taken = there.flatMap((task) => [task.remoteResultRunId, task.remoteChild?.runId]);
        if (taken.includes(sent.runId)) return sent;
        const open = there.filter((task) => task.result === null);
        if (
          open.length > 0 &&
          !there.some((task) => task.openQuestionRequestIds?.includes(answeredRequestId))
        ) {
          // An open task waits for the run that answers its question, unless its wait there ended
          // just before the answer. Its follower knows which once the task ends here.
          const record = resultLocks.withLock(
            canonicalJsonDigest([parentThreadId, environmentId, sent.threadId, sent.runId]),
            Effect.suspend(() => trackRun(scope, environmentId, request, sent)),
          );
          for (const { id } of open) {
            lateAnswers.push({ taskId: id, answeredRequestId, record });
            yield* followOne(parentThreadId, id).pipe(Effect.forkIn(followers));
          }
          return sent;
        }
      }
      // A steer or restart joins a run that may already be tracked by an open remote task.
      if (sent.delivery !== "started" && sent.delivery !== "queued") {
        if (
          sent.next !== undefined ||
          request.outputSchema !== undefined ||
          ThreadManagement.isTerminalRunStatus(sent.status)
        ) {
          return sent;
        }
        const tracked = matchOpenRemoteTask(parent?.subagents, environmentId, sent.threadId, {
          targetRunId: sent.runId,
        });
        return tracked !== undefined && tracked.remoteChild?.hasOutputSchema !== true
          ? { ...sent, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }
          : sent;
      }
      // Remote tasks are run-scoped when launched with a runId: Run 1's follower settles when
      // Run 1 ends and does not wait for a later run queued while Run 1 is still active.
      const existing =
        parent?.subagents.find(
          (task) => isThere(task) && task.model !== null && task.result !== null,
        ) ??
        parent?.subagents.find(
          (task) =>
            isThere(task) &&
            task.model !== null &&
            task.remoteChild?.runId !== undefined &&
            task.remoteChild.runId !== sent.runId,
        );
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        existing?.remoteChild === undefined ||
        existing.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      // A refused command id stays refused, so each try to record an answer has its own.
      const attempt = answeredRequestId === undefined ? "" : `:${yield* random.uuidV4()}`;
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}${attempt}`,
      );
      const effectiveTitle = remoteTitle ?? existing.title ?? existing.remoteChild.title;
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(existing.assignment ? { assignment: existing.assignment } : {}),
          icon: existing.icon,
          role: existing.role,
          ...(effectiveTitle === undefined || effectiveTitle.trim().length === 0
            ? {}
            : { title: TrimmedNonEmptyString.make(effectiveTitle.trim()) }),
          driver: sent.driverKind ?? existing.driver,
          modelSelection: sent.modelSelection ?? {
            instanceId: existing.providerInstanceId,
            model: existing.model,
          },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: existing.remoteChild.label,
            ...(effectiveTitle === undefined || effectiveTitle.trim().length === 0
              ? {}
              : { title: effectiveTitle.trim() }),
            runId: sent.runId,
            ...(request.outputSchema === undefined ? {} : { hasOutputSchema: true }),
          },
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(Effect.catch(unrecorded));
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const recordedTask =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(({ subagents }) =>
                subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId),
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (recordedTask === undefined) return sent;
      yield* ensureFollowing(parentThreadId, recordedTask.id);
      return {
        ...sent,
        taskId: recordedTask.id,
        ...(request.outputSchema === undefined && recordedTask.remoteChild?.hasOutputSchema !== true
          ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }
          : {}),
      };
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      const record = trackRun(scope, environmentId, request, sent);
      // An answer cannot be sent again, so retry in case the parent's run ended just now.
      return yield* request.answeredRequestId === undefined
        ? record
        : Effect.retry(record, { times: 2 });
    },
  );

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    answer?: {
      readonly runId: RunId;
      readonly resultMessageId?: MessageId | undefined;
      readonly executedModel: string | undefined;
      readonly report?: OrchestratorMcpThreadWaitResult["output"];
      readonly openQuestionRequestIds: ReadonlyArray<RuntimeRequestId>;
    },
    context?: {
      readonly contextSignal?: OrchestratorMcpThreadContextSignal | undefined;
      readonly contextGuardrailNote?: string | undefined;
    },
  ) {
    const attempt = yield* random.uuidV4();
    const guardrailNote =
      context?.contextGuardrailNote ??
      (context?.contextSignal === undefined
        ? undefined
        : formatThreadContextGuardrailNote(context.contextSignal));
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(answer === undefined ? {} : { remoteResultRunId: answer.runId }),
        ...(answer?.resultMessageId === undefined
          ? {}
          : { resultMessageId: answer.resultMessageId }),
        ...(answer?.report === undefined ? {} : { report: answer.report }),
        ...(answer?.executedModel === undefined ? {} : { executedModel: answer.executedModel }),
        ...(context?.contextSignal === undefined ? {} : { contextSignal: context.contextSignal }),
        ...(guardrailNote === undefined ? {} : { contextGuardrailNote: guardrailNote }),
        ...(answer === undefined || answer.openQuestionRequestIds.length === 0
          ? {}
          : { openQuestionRequestIds: answer.openQuestionRequestIds }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        stop: true,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);

  /**
   * Stops the task there. A follow-up whose run there is still queued shares the thread with
   * other runs, so only that run is cancelled, as is one too old to be listed that is not the
   * thread's active run; anything else is stopped as `stopThere` does.
   * A run whose status cannot be read fails the stop rather than stopping the whole thread.
   */
  const stopTaskThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) => {
    const runId = remote.runId;
    if (runId === undefined) return stopThere(scope, remote, key, reason);
    return forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(
        Effect.map(
          (read) =>
            read.recentRuns.find((run) => run.runId === runId)?.status === "queued" ||
            (read.thread.activeRunId !== runId &&
              !read.recentRuns.some((run) => run.runId === runId)),
        ),
        Effect.flatMap((runScoped) =>
          runScoped
            ? forwarding
                .interruptThread(scope, remote.environmentId, {
                  threadId: remote.threadId,
                  runId,
                  ...(reason === undefined ? {} : { reason }),
                  clientRequestId: `${key}:${remote.threadId}`,
                })
                .pipe(Effect.asVoid)
            : stopThere(scope, remote, key, reason),
        ),
      );
  };

  /**
   * Finds the last reply and error of `runId` on the task's thread there, newest page first.
   * Items are stored in run order, so the read ends at the result or at an earlier run's item.
   */
  const findNewestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    let run: OrchestratorMcpThreadRun | undefined;
    let threadTitle: string | undefined;
    let olderRuns: ReadonlySet<RunId> = new Set();
    let seen = false;
    let oldest: OrchestratorMcpThreadTimelineItem | undefined;
    let beforePosition = Number.MAX_SAFE_INTEGER;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        beforePosition,
        // Only the newest page is likely to hold the result; a later one is read for its ids.
        ...(oldest === undefined
          ? { runLimit: 50, maxCharsPerItem: 20_000 }
          : { maxCharsPerItem: 1 }),
      });
      if (read.thread.title.trim().length > 0) threadTitle = read.thread.title;
      // Pages overlap by one item. Without it, a late item of an older run moved the positions.
      if (oldest !== undefined && !read.items.some((item) => item.itemId === oldest?.itemId)) {
        reply = undefined;
        seen = false;
        oldest = undefined;
        beforePosition = Number.MAX_SAFE_INTEGER;
        continue;
      }
      // Nothing is newer than the newest page, so this peer ignored the cursor and read forward.
      if (beforePosition === Number.MAX_SAFE_INTEGER && read.hasMore) return undefined;
      const current = read.recentRuns.find((candidate) => candidate.runId === runId);
      if (current !== undefined) {
        run = current;
        olderRuns = new Set(
          read.recentRuns
            .filter((candidate) => candidate.ordinal < current.ordinal)
            .map((candidate) => candidate.runId),
        );
      }
      const own = read.items.filter((item) => runId === null || item.runId === runId);
      reply ??= own.findLast((item) => item.type === "assistant_message");
      if (failed) error = own.findLast((item) => item.type === "error");
      if ((failed ? error : reply) !== undefined) break;
      // A steer can wait among another run's items, so a user message marks no boundary.
      const placed = read.items.filter(
        (item) => item.runId !== null && item.type !== "user_message",
      );
      seen ||= placed.some((item) => item.runId === runId);
      if (placed.some((item) => item.runId !== null && olderRuns.has(item.runId))) break;
      if (runId !== null && seen && placed[0] !== undefined && placed[0].runId !== runId) break;
      oldest = read.items[0];
      if (oldest === undefined || read.earlierPosition == null) break;
      // An item too large to share a page with the next one is stepped over instead.
      if (oldest.position + 1 < beforePosition) beforePosition = oldest.position + 1;
      else {
        beforePosition = oldest.position;
        oldest = undefined;
      }
    }
    return { reply, error, run, threadTitle };
  });

  /** The same for a peer too old to page backwards: scans the thread from its start. */
  const findOldestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
    probeSuccess: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    let threadTitle: string | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        afterPosition,
      });
      if (read.thread.title.trim().length > 0) threadTitle = read.thread.title;
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    return { reply, error, run, threadTitle };
  });

  /**
   * The last reply `runId` gave on the task's thread there, which is its
   * result, read whole however long it is. A failed run prefers its error
   * from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    const newestFirst = yield* findNewestFirst(scope, remote, runId, failed).pipe(
      Effect.catchIf(PeerForwarding.refusesBeforePosition, () => Effect.undefined),
    );
    const { run, error, threadTitle, ...found } =
      newestFirst ?? (yield* findOldestFirst(scope, remote, runId, failed, probeSuccess));
    const reply = error ?? found.reply;
    const executedModel = run?.executedModel ?? undefined;
    if (reply === undefined)
      return { text: undefined, messageId: undefined, executedModel, threadTitle };
    const messageId =
      reply.type === "assistant_message" && reply.messageId !== null ? reply.messageId : undefined;
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
        runLimit: 1,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      messageId,
      executedModel,
      threadTitle,
    };
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  const syncQuestions = Effect.fn("RemoteDelegation.syncQuestions")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    known: Set<RuntimeRequestId>,
    pending: readonly RuntimeRequestId[],
    nonBlocking: readonly RuntimeRequestId[] = [],
  ) {
    const prefix = remoteQuestionPrefix(taskId);
    const nonBlockingSet = new Set(nonBlocking);
    for (const id of known) {
      if (pending.includes(id)) continue;
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"], {
        runForMessageId: messageId,
      });
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued) {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${id}`),
          threadId: parentThreadId,
          runId: queued.id,
        });
      }
      known.delete(id);
    }
    if (!pending.some((id) => !known.has(id))) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    for (const id of pending) {
      if (known.has(id)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        known.add(id);
        continue;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}${id}`),
        threadId: parentThreadId,
        messageId: MessageId.make(`message:${prefix}${id}`),
        text: remoteQuestionNotice(taskId, remote.environmentId, remote.threadId, id, {
          nonBlocking: nonBlockingSet.has(id),
        }),
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          ...(task.runId === null ? {} : { sourceRunId: task.runId }),
          outcome: "updated",
          summary: "Delegated task has a question",
          threads: [
            {
              environmentId: remote.environmentId,
              threadId: remote.threadId,
              ...(remote.title === undefined ? {} : { title: remote.title }),
            },
          ],
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      known.add(id);
    }
  });

  const syncApprovals = Effect.fn("RemoteDelegation.syncApprovals")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    known: Set<RuntimeRequestId>,
    pending: readonly OrchestratorMcpThreadWaitPendingApproval[],
  ) {
    const prefix = remoteApprovalPrefix(taskId);
    const pendingById = new Map(pending.map((entry) => [entry.requestId, entry] as const));
    for (const id of known) {
      if (pendingById.has(id)) continue;
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"], {
        runForMessageId: messageId,
      });
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued) {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${id}`),
          threadId: parentThreadId,
          runId: queued.id,
        });
      }
      known.delete(id);
    }
    if (!pending.some((entry) => !known.has(entry.requestId))) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    for (const entry of pending) {
      const id = entry.requestId;
      if (known.has(id)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        known.add(id);
        continue;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}${id}`),
        threadId: parentThreadId,
        messageId: MessageId.make(`message:${prefix}${id}`),
        text: remoteApprovalNotice(taskId, remote.environmentId, remote.threadId, id, entry.kind),
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          ...(task.runId === null ? {} : { sourceRunId: task.runId }),
          outcome: "updated",
          summary: "Delegated task needs approval",
          threads: [
            {
              environmentId: remote.environmentId,
              threadId: remote.threadId,
              ...(remote.title === undefined ? {} : { title: remote.title }),
            },
          ],
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      known.add(id);
    }
  });

  const syncRemoteWatchdog = Effect.fn("RemoteDelegation.syncRemoteWatchdog")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    alertedSilentSince: Set<string>,
    remoteWatchdog: OrchestrationV2ThreadWatchdog | null | undefined,
  ) {
    if (remoteWatchdog === undefined) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    const currentWatchdog = task.watchdog ?? null;
    if (!sameWatchdogState(currentWatchdog, remoteWatchdog)) {
      yield* threads
        .dispatch({
          type: "delegated_task.remote.watchdog",
          commandId: remoteWatchdogStateCommandId(
            parentThreadId,
            taskId,
            remoteWatchdog,
            currentWatchdog,
          ),
          parentThreadId,
          taskId,
          watchdog: remoteWatchdog,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("remote-delegation.watchdog-sync-failed", {
              parentThreadId,
              taskId,
              cause,
            }),
          ),
        );
    }
    if (remoteWatchdog === null || remoteWatchdog.alertedAt === undefined) {
      return;
    }
    if (alertedSilentSince.has(remoteWatchdog.silentSince)) {
      return;
    }
    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      alertedSilentSince.add(remoteWatchdog.silentSince);
      return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const silentSinceMs = Date.parse(remoteWatchdog.silentSince);
    const silentMinutes = Number.isFinite(silentSinceMs)
      ? Math.max(1, Math.floor(Math.max(0, nowMs - silentSinceMs) / 60_000))
      : 60;
    const alert = buildCoordinatorSilentAlertMessage({
      taskId,
      childThreadId: remote.threadId,
      remoteEnvironmentId: remote.environmentId,
      childTitle: task.title ?? remote.title ?? remote.threadId,
      silentMinutes,
      wakeCount: remoteWatchdog.wakeCount,
      tasks: [],
    });
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: watchdogAlertCommandId(
          parentThreadId,
          remote.threadId,
          remoteWatchdog.silentSince,
        ),
        threadId: parentThreadId,
        messageId: watchdogAlertMessageId(
          parentThreadId,
          remote.threadId,
          remoteWatchdog.silentSince,
        ),
        text: alert.text,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: alert.summary,
          detail: alert.text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            alertedSilentSince.add(remoteWatchdog.silentSince);
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("remote-delegation.watchdog-alert-failed", {
            parentThreadId,
            taskId,
            remoteThreadId: remote.threadId,
            cause,
          }),
        ),
      );
  });
  /** Answers sent while their task was still open here. `record` makes a task of the answer's run. */
  const lateAnswers: Array<{
    readonly taskId: NodeId;
    readonly answeredRequestId: RuntimeRequestId;
    readonly record: Effect.Effect<unknown, OrchestratorMcpFailure>;
  }> = [];

  /** Once a task has ended here, records the runs that late answers to its open questions started. */
  const recordAnswers = Effect.fnUntraced(function* (parentThreadId: ThreadId, taskId: NodeId) {
    for (const answer of lateAnswers.filter((late) => late.taskId === taskId)) {
      lateAnswers.splice(lateAnswers.indexOf(answer), 1);
      yield* readTask(parentThreadId, taskId).pipe(
        Effect.flatMap(({ thread, task }) =>
          (thread.archivedAt ?? thread.deletedAt) === null &&
          // A Stop since the task ended also stops the answer's run, so that is not recorded.
          task?.remoteChild?.stopCount === undefined &&
          task?.openQuestionRequestIds?.includes(answer.answeredRequestId) === true
            ? answer.record
            : Effect.void,
        ),
        // Enough when the parent's run just changed. Retrying longer would hold up a Stop.
        Effect.retry({ schedule: followRetry, times: 2 }),
        Effect.ignoreCause({ log: true }),
      );
    }
  });

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
    approvals: Set<RuntimeRequestId>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const alertedWatchdogSilentSince = new Set<string>();
      const outputWait = { expired: false };
      let unreachableSinceMs: number | null = null;
      let transientFailureCount = 0;
      let lastFailureReason: string | undefined;
      let offlineAlertActive = false;
      let offlineAlertWriteStarted = false;
      const offlineAlertLock = Semaphore.makeUnsafe(1);
      let offlineEpoch = 0;
      let alertTimerToken = 0;
      let alertTimerFiber: Fiber.Fiber<void, never> | undefined;

      const cancelOfflineAlertTimer = Effect.suspend(() => {
        alertTimerToken += 1;
        const fiber = alertTimerFiber;
        alertTimerFiber = undefined;
        return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
      });

      const stopOfflineAlertTimer = Effect.suspend(() => {
        offlineEpoch += 1;
        return cancelOfflineAlertTimer;
      });

      const surfaceOfflineAlert = (nowMs: number, expectedEpoch: number) =>
        offlineAlertLock.withPermits(1)(
          Effect.gen(function* () {
            if (
              expectedEpoch !== offlineEpoch ||
              unreachableSinceMs === null ||
              offlineAlertActive
            ) {
              return;
            }
            const alert: OrchestrationV2RemotePeerAlert = {
              unreachableSince: IsoDateTime.make(
                DateTime.formatIso(DateTime.makeUnsafe(unreachableSinceMs)),
              ),
              alertedAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs))),
              failureCount: NonNegativeInt.make(Math.max(1, transientFailureCount)),
              ...(lastFailureReason === undefined
                ? {}
                : { reason: TrimmedNonEmptyString.make(lastFailureReason) }),
            };
            offlineAlertWriteStarted = true;
            const synced = yield* syncRemotePeerOfflineAlert(parentThreadId, taskId, alert).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("remote-delegation.offline-alert-sync-failed", {
                  parentThreadId,
                  taskId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
            if (synced && expectedEpoch === offlineEpoch && unreachableSinceMs !== null) {
              offlineAlertActive = true;
            }
          }),
        );

      const onTransientPeerFailure = Effect.fnUntraced(function* (error: OrchestratorMcpFailure) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (unreachableSinceMs === null) {
          const persisted = yield* readTask(parentThreadId, taskId).pipe(
            Effect.map(({ task }) => task?.remoteChild?.peerOfflineAlert),
            Effect.orElseSucceed(() => undefined),
          );
          const persistedMs =
            persisted !== undefined && Number.isFinite(Date.parse(persisted.unreachableSince))
              ? Date.parse(persisted.unreachableSince)
              : null;
          unreachableSinceMs = persistedMs ?? nowMs;
          offlineAlertActive = persisted !== undefined;
        }
        transientFailureCount += 1;
        lastFailureReason = PeerMcpClient.isPeerTransportFailure(error)
          ? error.loss.kind
          : "unreachable";
        // Once the offline alert has already surfaced for this outage, keep retrying silently
        // instead of overwriting alertedAt and appending redundant subagent.updated events.
        if (offlineAlertActive) {
          return;
        }
        const thresholdMs = Duration.toMillis(peerOfflineAlertThreshold);
        const elapsedMs = Math.max(0, nowMs - unreachableSinceMs);
        if (elapsedMs >= thresholdMs) {
          yield* cancelOfflineAlertTimer;
          yield* surfaceOfflineAlert(nowMs, offlineEpoch);
        } else if (alertTimerFiber === undefined) {
          const remainingMs = Math.max(1, thresholdMs - elapsedMs);
          const scheduledEpoch = offlineEpoch;
          const timerToken = ++alertTimerToken;
          alertTimerFiber = yield* Effect.sleep(Duration.millis(remainingMs)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (scheduledEpoch !== offlineEpoch || unreachableSinceMs === null) return;
                const alertedNowMs = DateTime.toEpochMillis(yield* DateTime.now);
                yield* surfaceOfflineAlert(alertedNowMs, scheduledEpoch);
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (alertTimerToken === timerToken) {
                  alertTimerFiber = undefined;
                }
              }),
            ),
            Effect.ignoreCause({ log: true }),
            Effect.forkIn(followers),
          );
        }
      });

      const onPeerReachable = Effect.fnUntraced(function* (
        remoteChild: OrchestrationV2RemoteTaskChild,
      ) {
        yield* stopOfflineAlertTimer;
        yield* offlineAlertLock.withPermits(1)(
          Effect.gen(function* () {
            const hadAlert =
              offlineAlertActive ||
              offlineAlertWriteStarted ||
              remoteChild.peerOfflineAlert !== undefined;
            unreachableSinceMs = null;
            transientFailureCount = 0;
            lastFailureReason = undefined;
            offlineAlertActive = false;
            offlineAlertWriteStarted = false;
            if (hadAlert) {
              yield* syncRemotePeerOfflineAlert(parentThreadId, taskId, null).pipe(
                Effect.ignoreCause({ log: true }),
              );
            }
          }),
        );
      });

      const followStep = Effect.suspend(() => {
        let defects = 0;
        const noDefect = Effect.sync(() => {
          defects = 0;
        });
        return followOnce(
          parentThreadId,
          taskId,
          questions,
          approvals,
          alertedWatchdogSilentSince,
          outputWait,
          onPeerReachable,
        ).pipe(
          Effect.catchTags({
            OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
              const reason = yield* finalReason(parentThreadId, taskId, error);
              if (reason === undefined) {
                yield* onTransientPeerFailure(error);
                return yield* error;
              }
              yield* stopOfflineAlertTimer;
              // Gone there, or no link to reach it by: nothing left to stop there.
              const { task } = yield* readTask(parentThreadId, taskId);
              const stopCount = task?.remoteChild?.stopCount;
              yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
              return true;
            }),
          }),
          Effect.tapError(() => noDefect),
          Effect.tapDefect(() =>
            Effect.sync(() => {
              defects += 1;
            }),
          ),
          failOnDefect,
          Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        );
      });
      return followStep.pipe(
        // `false` means it is still running there: follow again straight away with a fresh retry schedule.
        Effect.repeat({ while: (done) => !done }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              yield* stopOfflineAlertTimer;
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() =>
          syncQuestions(parentThreadId, taskId, questions, []).pipe(
            Effect.andThen(syncApprovals(parentThreadId, taskId, approvals, [])),
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() => recordAnswers(parentThreadId, taskId)),
        Effect.ensuring(stopOfflineAlertTimer),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
    approvals: Set<RuntimeRequestId>,
    alertedWatchdogSilentSince: Set<string>,
    outputWait: { expired: boolean },
    onPeerReachable: (remoteChild: OrchestrationV2RemoteTaskChild) => Effect.Effect<void>,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        yield* stopTaskThere(scope, remote, key).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const awaiting = (task.pendingQuestions ?? []).filter(
      (q) => q.triageState === "awaiting_coordinator",
    );
    const triageEnded = Effect.gen(function* () {
      if (!awaiting.length) return yield* Effect.never;
      const ids = new Map(
        awaiting.map((q) => [
          MessageId.make(`message:${remoteQuestionPrefix(taskId)}${q.requestId}`),
          q.requestId,
        ]),
      );
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"]);
      const release = questionReleaseHandler(ids, (requestId) =>
        forwarding.call(scope, PendingRequestTool, remote.environmentId, {
          threadId: remote.threadId,
          requestId,
          action: "escalate",
        }),
      );
      yield* Effect.forEach(runs, release, { discard: true });
      if (ids.size)
        yield* threads
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: sequence,
            eventType: "run.updated",
          })
          .pipe(
            Stream.runForEach(({ event }) =>
              event.type === "run.updated" ? release(event.payload) : Effect.void,
            ),
          );
      return yield* Effect.never;
    }).pipe(Effect.catch(() => Effect.never));
    const pending = task.status === "pending";
    const waitOptions: PeerForwarding.PeerForwardingWaitOptions = {
      questionCursor: questionCursor(
        new Set([
          ...questions,
          ...(task.pendingQuestions ?? [])
            .filter((q) => q.triageState === "escalated_to_user")
            .map((q) => q.requestId),
        ]),
        task.pendingQuestions,
      ),
      questionTriage:
        "v1:" + (task.pendingQuestions ?? []).map((q) => encodeURIComponent(q.requestId)).join(","),
      approvalCursor: runtimeRequestCursor(approvals),
    };
    const waited = yield* forwarding
      .waitForThread(
        scope,
        remote.environmentId,
        {
          threadId: remote.threadId,
          ...(remote.runId === undefined ? {} : { runId: remote.runId }),
          // A queued run is looked at again soon to see it start.
          timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          // A thread there whose run ended may still be waiting on its own
          // tasks to wake it for the answer, which a task here waits for too.
          // An older peer ignores this and reports the run alone.
          untilDelegatedWorkSettled: true,
          ...(remote.hasOutputSchema && !outputWait.expired ? { untilOutput: true } : {}),
        },
        waitOptions,
      )
      .pipe(Effect.raceFirst(endedHere), Effect.raceFirst(triageEnded));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    yield* onPeerReachable(remote);
    const observedTitle = waited.threadTitle?.trim();
    if (observedTitle && (task.title !== observedTitle || remote.title !== observedTitle)) {
      yield* syncRemoteTaskTitle(
        parentThreadId,
        remote.environmentId,
        remote.threadId,
        observedTitle,
      ).pipe(Effect.ignoreCause({ log: true }));
    } else if (waited.threadTitle === undefined && waited.timedOut) {
      // Older peers omit `threadTitle` on `t3_thread_wait`; refresh title best-effort on slice timeout.
      yield* forwarding
        .readThread(scope, remote.environmentId, {
          threadId: remote.threadId,
          limit: 1,
          runLimit: 1,
          maxCharsPerItem: 1,
        })
        .pipe(
          Effect.flatMap((read) =>
            read.thread.title.trim() &&
            (task.title !== read.thread.title.trim() || remote.title !== read.thread.title.trim())
              ? syncRemoteTaskTitle(
                  parentThreadId,
                  remote.environmentId,
                  remote.threadId,
                  read.thread.title,
                )
              : Effect.void,
          ),
          Effect.ignoreCause({ log: true }),
        );
    }
    // A legacy peer may never repair a missing output. After a terminal timeout
    // keep waiting for delegated work (including an active repair) without demanding another submission.
    if (waited.timedOut && waited.status === "completed" && waited.output === undefined)
      outputWait.expired = true;
    if (waited.pendingQuestionRequestIds !== undefined && waited.resultRun === undefined) {
      if (waited.questionTriage?.length || task.pendingQuestions?.length) {
        yield* threads.dispatch({
          type: "delegated_task.questions.sync",
          parentThreadId,
          taskId,
          commandId: CommandId.make(
            `server:sync-questions:${taskId}:${canonicalJsonDigest([task.pendingQuestions ?? [], waited.questionTriage ?? []])}`,
          ),
          questions: waited.questionTriage ?? [],
        });
      }
      yield* syncQuestions(
        parentThreadId,
        taskId,
        questions,
        waited.pendingQuestionRequestIds.filter(
          (id) =>
            !waited.questionTriage?.some(
              (q) => q.requestId === id && q.triageState === "escalated_to_user",
            ),
        ),
        waited.pendingNonBlockingQuestionRequestIds,
      );
    }
    if (waited.pendingApprovals !== undefined) {
      yield* syncApprovals(parentThreadId, taskId, approvals, waited.pendingApprovals);
    }
    if (waited.watchdog !== undefined) {
      yield* syncRemoteWatchdog(
        parentThreadId,
        taskId,
        alertedWatchdogSilentSince,
        waited.watchdog,
      );
    }
    if (
      waited.timedOut ||
      (waited.pendingQuestionRequestIds !== undefined && waited.resultRun === undefined) ||
      waited.pendingApprovals !== undefined
    ) {
      if (pending && waited.status !== "queued") {
        yield* threads
          .dispatch({
            type: "delegated_task.remote.start",
            commandId: CommandId.make(`command:remote-task-start:${taskId}`),
            parentThreadId,
            taskId,
          })
          .pipe(
            // A result or a cancel recorded meanwhile ended it here first.
            Effect.catch((error) =>
              readTask(parentThreadId, taskId).pipe(
                Effect.flatMap(({ task }) =>
                  task?.status !== "pending" ? Effect.void : Effect.fail(error),
                ),
              ),
            ),
          );
      }
      return false;
    }
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      if (reply.threadTitle !== undefined) {
        yield* syncRemoteTaskTitle(
          parentThreadId,
          remote.environmentId,
          remote.threadId,
          reply.threadTitle,
        ).pipe(Effect.ignoreCause({ log: true }));
      }
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        "ran-out",
        undefined,
        undefined,
        waited.contextSignal === undefined ? undefined : { contextSignal: waited.contextSignal },
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    // A peer without `runScopedThreadWait` names the thread's latest answer, which may be another
    // open follow-up's run or its restart, and no run id here names a restart. While another task
    // shares the thread, this task's answer is then its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      )) &&
      // A lookup that fails is retried with the wait rather than read as an older peer.
      !(yield* links
        .resolve(remote.environmentId)
        .pipe(Effect.map((peer) => peer.capabilities.runScopedThreadWait === true)));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    // Promoting queued sends can give several tasks one answer. Serialize only that answer
    // through the first commit so late followers (including after restart) can reuse it.
    const { environmentId, threadId } = remote;
    const { runId, status } = resultRun;
    const deliveryBlocked =
      task.assignment?.topic && status === "completed" && waited.reviewStatus !== "passed";
    yield* peers
      .syncTarget(hereId, parentThreadId, environmentId, threadId)
      .pipe(Effect.timeoutOption("3 seconds"), Effect.ignore);
    yield* resultLocks.withLock(
      canonicalJsonDigest([parentThreadId, environmentId, threadId, runId]),
      Effect.gen(function* () {
        const {
          subagents: [owner],
        } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentRemoteResult: { environmentId, threadId, runId },
        });
        const reply =
          owner?.result == null
            ? yield* lastReply(scope, remote, runId, status === "failed", status === "completed")
            : {
                text: owner.result,
                messageId: owner.resultMessageId,
                executedModel: owner.executedModel,
                threadTitle: undefined,
              };
        if (reply.threadTitle !== undefined) {
          yield* syncRemoteTaskTitle(
            parentThreadId,
            environmentId,
            threadId,
            reply.threadTitle,
          ).pipe(Effect.ignoreCause({ log: true }));
        }
        const contextSignal = waited.contextSignal ?? owner?.contextSignal;
        const contextGuardrailNote =
          (contextSignal === undefined
            ? undefined
            : formatThreadContextGuardrailNote(contextSignal)) ?? owner?.contextGuardrailNote;
        yield* complete(
          parentThreadId,
          taskId,
          deliveryBlocked ? "failed" : terminalStatus(status),
          deliveryBlocked
            ? "[Topic delivery blocked: a passing independent review of the current commit is required.]\n" +
                (reply.text ?? noReply)
            : remote.hasOutputSchema &&
                waited.output === undefined &&
                owner?.report === undefined &&
                status === "completed" &&
                !owner
              ? (reply.text ?? noReply) + "\n\n[未收到结构化报告]"
              : (reply.text ?? noReply),
          "ran-out",
          undefined,
          {
            runId,
            ...(reply.messageId === undefined ? {} : { resultMessageId: reply.messageId }),
            executedModel: reply.executedModel,
            openQuestionRequestIds: waited.pendingQuestionRequestIds ?? [...questions],
            report: waited.output ?? owner?.report,
          },
          contextSignal === undefined && contextGuardrailNote === undefined
            ? undefined
            : { contextSignal, contextGuardrailNote },
        );
      }),
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<
    NodeId,
    {
      again: boolean;
      readonly questions: Set<RuntimeRequestId>;
      readonly approvals: Set<RuntimeRequestId>;
    }
  >();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions = new Set<RuntimeRequestId>(),
    rerunIfActive = true,
    approvals = new Set<RuntimeRequestId>(),
  ) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        let addedRecovery = false;
        for (const id of questions) {
          if (!running.questions.has(id)) {
            running.questions.add(id);
            addedRecovery = true;
          }
        }
        for (const id of approvals) {
          if (!running.approvals.has(id)) {
            running.approvals.add(id);
            addedRecovery = true;
          }
        }
        if (rerunIfActive || addedRecovery) running.again = true;
        return Effect.void;
      }
      const state = {
        again: false,
        questions: new Set(questions),
        approvals: new Set(approvals),
      };
      following.set(taskId, state);
      return follow(parentThreadId, taskId, state.questions, state.approvals).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  /**
   * Starts a follower if none is running for `taskId`, without bumping an active follower's
   * `again` flag. `startImmediately: true` claims `following` synchronously so concurrent callers
   * (e.g. `delegate`/`followUp` racing the lifecycle stream) never double-start or trigger extra polls.
   */
  const ensureFollowing = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions?: Set<RuntimeRequestId>,
    approvals?: Set<RuntimeRequestId>,
  ) =>
    followOne(parentThreadId, taskId, questions, false, approvals).pipe(
      Effect.forkIn(followers, { startImmediately: true }),
      Effect.asVoid,
    );

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (task.result !== null) {
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          Effect.andThen(
            complete(
              task.threadId,
              task.id,
              terminalStatus(task.status),
              task.result,
              "stopped",
              remote.stopCount,
            ),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopTaskThere(there, remote, key, reason).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined ? "stopped" : undefined,
        remote.stopCount,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runSnapshot = Effect.fn("RemoteDelegation.runSnapshot")(
    function* (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      options?: { readonly requireLatest?: boolean },
    ) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return { status: null, contextSignal: undefined };
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      if (options?.requireLatest === true && read.thread.latestRunId !== remote.runId) {
        return { status: null, contextSignal: read.thread.contextSignal };
      }
      return {
        status: read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null,
        contextSignal: read.thread.contextSignal,
      };
    },
    Effect.orElseSucceed(() => ({ status: null, contextSignal: undefined })),
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(function* (
    scope: ThreadScope,
    task: OrchestrationV2Subagent,
    options?: { readonly requireLatest?: boolean },
  ) {
    return (yield* runSnapshot(scope, task, options)).status;
  });

  const mapProxyQuestionFailure = (error: OrchestratorMcpFailure): PeerLinkPendingQuestionError => {
    const message = error.message;
    if (PeerMcpClient.isPeerTransportFailure(error)) {
      return new PeerLinkPendingQuestionError({
        reason: "unreachable",
        message: error.diagnosis,
        cause: error,
      });
    }
    if (isModeRefusal(error)) {
      return new PeerLinkPendingQuestionError({
        reason: "mode_denied",
        message,
        cause: error,
      });
    }
    if (error.code === "capability_denied") {
      if (/expired/i.test(message)) {
        return new PeerLinkPendingQuestionError({ reason: "expired", message, cause: error });
      }
      if (/disabled|turned off/i.test(message)) {
        return new PeerLinkPendingQuestionError({ reason: "disabled", message, cause: error });
      }
      if (/version|upgrade|does not support/i.test(message)) {
        return new PeerLinkPendingQuestionError({
          reason: "incompatible",
          message,
          cause: error,
        });
      }
      return new PeerLinkPendingQuestionError({ reason: "mode_denied", message, cause: error });
    }
    if (error.code === "thread_not_found") {
      return new PeerLinkPendingQuestionError({ reason: "not_found", message, cause: error });
    }
    if (error.code === "invalid_request") {
      if (/unknown tool|tool .* not found|unsupported|does not support/i.test(message)) {
        return new PeerLinkPendingQuestionError({
          reason: "incompatible",
          message:
            "The linked environment does not support answering questions via proxy. Connect directly or update the linked environment.",
          cause: error,
        });
      }
      if (/already answered|no longer pending/i.test(message)) {
        return new PeerLinkPendingQuestionError({
          reason: "already_answered",
          message,
          cause: error,
        });
      }
      if (/awaiting coordinator triage|not been escalated/i.test(message)) {
        return new PeerLinkPendingQuestionError({
          reason: "not_escalated",
          message,
          cause: error,
        });
      }
      if (/not linked|unknown link|no link/i.test(message)) {
        return new PeerLinkPendingQuestionError({
          reason: "unknown_link",
          message,
          cause: error,
        });
      }
      if (/was not found/i.test(message)) {
        return new PeerLinkPendingQuestionError({ reason: "not_found", message, cause: error });
      }
    }
    return new PeerLinkPendingQuestionError({ reason: "failed", message, cause: error });
  };

  const mapPeerLinkResolveFailure = (error: PeerLinkError): PeerLinkPendingQuestionError => {
    switch (error.reason) {
      case "disabled":
        return new PeerLinkPendingQuestionError({
          reason: "disabled",
          message: error.message,
          cause: error,
        });
      case "unknown_link":
        return new PeerLinkPendingQuestionError({
          reason: "unknown_link",
          message: error.message,
          cause: error,
        });
      case "expired":
        return new PeerLinkPendingQuestionError({
          reason: "expired",
          message: error.message,
          cause: error,
        });
      case "incompatible":
        return new PeerLinkPendingQuestionError({
          reason: "incompatible",
          message: error.message,
          cause: error,
        });
      case "unreachable":
      case "not_a_t3_environment":
        return new PeerLinkPendingQuestionError({
          reason: "unreachable",
          message: error.message,
          cause: error,
        });
      default:
        return new PeerLinkPendingQuestionError({
          reason: "failed",
          message: error.message,
          cause: error,
        });
    }
  };

  const answerPendingQuestion: RemoteDelegation["Service"]["answerPendingQuestion"] = Effect.fn(
    "RemoteDelegation.answerPendingQuestion",
  )(function* (input) {
    if (links.disabled !== undefined) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "disabled",
        message: links.disabled,
      });
    }
    const link = yield* links.get(input.environmentId).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkPendingQuestionError({
            reason: "failed",
            message: "Unable to read the linked environment configuration.",
            cause,
          }),
      ),
    );
    if (Option.isNone(link)) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "unknown_link",
        message: "This environment is no longer linked to the target environment.",
      });
    }
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "expired",
        message: `The link to ${link.value.label} has expired. Link it again to respond.`,
      });
    }
    if (link.value.access === "read-only") {
      return yield* new PeerLinkPendingQuestionError({
        reason: "mode_denied",
        message: `The link to ${link.value.label} is read-only. Re-link with write access or connect directly to respond.`,
      });
    }

    const coordinator = yield* threads
      .getThreadRecords(input.coordinatorThreadId, ["subagents"])
      .pipe(
        Effect.mapError(
          (cause) =>
            new PeerLinkPendingQuestionError({
              reason: "not_found",
              message: "The Coordinator thread was not found.",
              cause,
            }),
        ),
      );
    if (coordinator.thread.deletedAt !== null || coordinator.thread.archivedAt !== null) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "not_found",
        message: "The Coordinator thread is archived or deleted.",
      });
    }

    const pickMatchingTask = (subagents: ReadonlyArray<OrchestrationV2Subagent>) => {
      const candidates = subagents.filter(
        (task) =>
          task.origin === "app_owned" &&
          task.remoteChild?.environmentId === input.environmentId &&
          task.remoteChild.threadId === input.threadId,
      );
      return (
        candidates.find((task) =>
          task.pendingQuestions?.some((q) => q.requestId === input.requestId),
        ) ??
        candidates.find((task) => task.result === null) ??
        candidates.find((task) => task.openQuestionRequestIds?.includes(input.requestId)) ??
        candidates.at(-1)
      );
    };

    let ownerThread = coordinator.thread;
    let ownerTask = pickMatchingTask(coordinator.subagents);

    // Also allow L2 remote children delegated by a local L1 topic owned by this Coordinator.
    if (ownerTask === undefined) {
      const localTopics = coordinator.subagents.filter(
        (task) =>
          task.origin === "app_owned" &&
          task.assignment?.topic === true &&
          task.childThreadId !== null,
      );
      for (const topic of localTopics) {
        if (topic.childThreadId === null) continue;
        const topicRecords = yield* threads
          .getThreadRecords(topic.childThreadId, ["subagents"])
          .pipe(Effect.orElseSucceed(() => undefined));
        if (
          topicRecords === undefined ||
          topicRecords.thread.deletedAt !== null ||
          topicRecords.thread.archivedAt !== null
        ) {
          continue;
        }
        const nestedMatch = pickMatchingTask(topicRecords.subagents);
        if (nestedMatch !== undefined) {
          ownerThread = topicRecords.thread;
          ownerTask = nestedMatch;
          break;
        }
      }
    }

    const proxyScope: ThreadScope = {
      environmentId: hereId,
      requestNamespace: `peer-question-proxy:${ownerThread.id}`,
      thread: {
        threadId: ownerThread.id,
        providerSessionId: `peer-question-proxy:${input.threadId}`,
        providerInstanceId: ownerThread.providerInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    };

    // Also allow L2 remote children delegated by a remote L1 topic owned by this Coordinator.
    if (ownerTask === undefined) {
      const remoteTopics = coordinator.subagents.filter(
        (task) =>
          task.origin === "app_owned" &&
          task.assignment?.topic === true &&
          task.remoteChild !== undefined,
      );
      if (remoteTopics.length > 0) {
        const remoteThread = yield* forwarding
          .readThread(proxyScope, input.environmentId, {
            threadId: input.threadId,
            limit: 1,
            runLimit: 1,
            maxCharsPerItem: 1,
          })
          .pipe(Effect.mapError(mapProxyQuestionFailure));
        const origin = remoteThread.thread.delegatedFrom;
        const matchedTopic =
          origin === undefined || origin === null
            ? undefined
            : remoteTopics.find(
                (topic) =>
                  topic.remoteChild?.environmentId === origin.environmentId &&
                  topic.remoteChild.threadId === origin.threadId,
              );
        if (matchedTopic === undefined) {
          return yield* new PeerLinkPendingQuestionError({
            reason: "unauthorized",
            message: "The target remote thread is not delegated by this Coordinator.",
          });
        }
      } else {
        return yield* new PeerLinkPendingQuestionError({
          reason: "unauthorized",
          message: "The target remote thread is not delegated by this Coordinator.",
        });
      }
    }

    const syncedQuestion = ownerTask?.pendingQuestions?.find(
      (q) => q.requestId === input.requestId,
    );
    if (syncedQuestion?.triageState === "awaiting_coordinator") {
      return yield* new PeerLinkPendingQuestionError({
        reason: "not_escalated",
        message: "This question is still awaiting Coordinator review and has not been escalated.",
      });
    }
    if (syncedQuestion?.triageState === "answered_by_coordinator") {
      return yield* new PeerLinkPendingQuestionError({
        reason: "already_answered",
        message: "This question was already answered by the Coordinator.",
      });
    }

    // Older peers (e.g. mod-v0.1.27) expose t3_pending_request but ignore T3-Proxy-Responder and
    // treat escalated questions as a no-op agent reply, silently dropping the user's answer.
    const resolved = yield* links
      .resolve(input.environmentId)
      .pipe(Effect.mapError(mapPeerLinkResolveFailure));
    if (resolved.capabilities.linkPendingQuestionProxy !== true) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "incompatible",
        message: `${resolved.link.label} runs a T3 Code version that does not support answering questions via proxy. Connect directly or update ${resolved.link.label}.`,
      });
    }

    // Live verification on the remote peer guarantees `requestId` is a pending user_input question
    // (never an approval) and enforces `T3-Mode-Limit` + `linkOrigin` before responding.
    const liveQuestion = yield* forwarding
      .call(
        proxyScope,
        PendingRequestTool,
        input.environmentId,
        {
          action: "read",
          threadId: input.threadId,
          requestId: input.requestId,
        },
        { resolved },
      )
      .pipe(Effect.mapError(mapProxyQuestionFailure));

    if (!("questions" in liveQuestion)) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "incompatible",
        message:
          "The linked environment returned an unexpected response while reading the question.",
      });
    }
    if (liveQuestion.triageState === "awaiting_coordinator") {
      return yield* new PeerLinkPendingQuestionError({
        reason: "not_escalated",
        message: "This question is still awaiting Coordinator review and has not been escalated.",
      });
    }
    if (liveQuestion.triageState === "answered_by_coordinator") {
      return yield* new PeerLinkPendingQuestionError({
        reason: "already_answered",
        message: "This question was already answered by the Coordinator.",
      });
    }

    const responded = yield* forwarding
      .call(
        proxyScope,
        PendingRequestTool,
        input.environmentId,
        {
          action: "respond",
          threadId: input.threadId,
          requestId: input.requestId,
          answers: input.answers,
        },
        { proxyResponder: "user", resolved },
      )
      .pipe(Effect.mapError(mapProxyQuestionFailure));

    if (!("sequence" in responded)) {
      return yield* new PeerLinkPendingQuestionError({
        reason: "incompatible",
        message:
          "The linked environment returned an unexpected response while submitting the answer.",
      });
    }

    let followUpTaskId: NodeId | undefined;
    if (responded.started !== undefined) {
      const tracked = yield* followUp(
        proxyScope,
        input.environmentId,
        {
          message: responded.started.message,
          answeredRequestId: input.requestId,
        },
        {
          threadId: input.threadId,
          messageId: MessageId.make(`async-answer:${input.requestId}`),
          runId: responded.started.runId,
          status: responded.started.status,
          delivery: responded.started.status === "queued" ? "queued" : "started",
        },
      ).pipe(Effect.orElseSucceed(() => undefined));
      followUpTaskId = tracked?.taskId;
    }

    // Clear the question from the local coordinator projection immediately so UI cards dismiss
    // without waiting for the next remote wait slice. Re-read the task after the remote RPC so
    // any concurrent questions synced while the RPC was in flight are preserved.
    if (ownerTask !== undefined) {
      const latestQuestions = yield* readTask(ownerThread.id, ownerTask.id).pipe(
        Effect.map(({ task }) => task?.pendingQuestions),
        Effect.orElseSucceed(() => undefined),
      );
      if (latestQuestions?.some((q) => q.requestId === input.requestId)) {
        const remaining = latestQuestions.filter((q) => q.requestId !== input.requestId);
        yield* threads
          .dispatch({
            type: "delegated_task.questions.sync",
            parentThreadId: ownerThread.id,
            taskId: ownerTask.id,
            commandId: CommandId.make(
              `server:proxy-question-clear:${ownerTask.id}:${encodeURIComponent(input.requestId)}`,
            ),
            questions: remaining,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
      const prefix = remoteQuestionPrefix(ownerTask.id);
      const messageId = MessageId.make(`message:${prefix}${input.requestId}`);
      yield* threads
        .getThreadRecords(ownerThread.id, ["runs"], { runForMessageId: messageId })
        .pipe(
          Effect.flatMap(({ runs }) => {
            const queued = runs.find(
              (run) => run.status === "queued" && run.userMessageId === messageId,
            );
            return queued === undefined
              ? Effect.void
              : threads.dispatch({
                  type: "queued-run.cancel",
                  commandId: CommandId.make(`cancel:${prefix}${input.requestId}`),
                  threadId: ownerThread.id,
                  runId: queued.id,
                });
          }),
          Effect.ignoreCause({ log: true }),
        );
    }

    return {
      sequence: responded.sequence,
      ...(followUpTaskId === undefined ? {} : { taskId: followUpTaskId }),
    } satisfies PeerLinkAnswerPendingQuestionResult;
  });

  const reconcileOpenTasks = Effect.fn("RemoteDelegation.reconcileOpenTasks")(function* (
    recoveredParents: Set<ThreadId> | null,
  ) {
    const open = yield* projections.getOpenRemoteDelegatedTasks;
    let completedInitialScan = true;
    yield* Effect.forEach(
      Map.groupBy(open, (task) => task.parentThreadId),
      Effect.fn("RemoteDelegation.recoverParent")(function* ([parentThreadId, tasks]) {
        const needsInitialScan = recoveredParents !== null && !recoveredParents.has(parentThreadId);
        const queuedQuestions = new Map<string, Set<RuntimeRequestId>>();
        const queuedApprovals = new Map<string, Set<RuntimeRequestId>>();
        if (needsInitialScan) {
          // An answer or approval decision while this server was down must also withdraw the queued wake.
          const loaded = yield* threads
            .getThreadRecords(parentThreadId, ["runs"], {
              runStatuses: ["queued"],
            })
            .pipe(
              Effect.asSome,
              Effect.catchCause((cause) =>
                Effect.logWarning("remote-delegation.recover-queued-wakes-failed", {
                  parentThreadId,
                  cause,
                }).pipe(Effect.as(Option.none())),
              ),
            );
          if (Option.isNone(loaded)) {
            completedInitialScan = false;
            yield* Effect.forEach(
              tasks.filter(({ needsStop }) => needsStop === true),
              ({ taskId }) =>
                followOne(parentThreadId, taskId, undefined, true).pipe(
                  Effect.forkIn(followers, { startImmediately: true }),
                  Effect.asVoid,
                ),
              { concurrency: "unbounded", discard: true },
            );
            return;
          }
          const recordQueued = (
            userMessageId: string,
            prefix: string,
            target: Map<string, Set<RuntimeRequestId>>,
          ) => {
            if (!userMessageId.startsWith(prefix)) return;
            const separator = userMessageId.indexOf(":", prefix.length);
            if (separator < 0) return;
            const key = userMessageId.slice(prefix.length, separator);
            const id = userMessageId.slice(separator + 1);
            if (!id.trim()) return;
            const ids = target.get(key) ?? new Set<RuntimeRequestId>();
            ids.add(RuntimeRequestId.make(id));
            target.set(key, ids);
          };
          for (const { userMessageId } of loaded.value.runs) {
            if (!userMessageId) continue;
            recordQueued(userMessageId, REMOTE_QUESTION_MESSAGE_PREFIX, queuedQuestions);
            recordQueued(userMessageId, REMOTE_APPROVAL_MESSAGE_PREFIX, queuedApprovals);
          }
          recoveredParents.add(parentThreadId);
        }
        yield* Effect.forEach(
          tasks,
          ({ taskId, needsStop }) => {
            const encodedTaskId = encodeURIComponent(taskId);
            const taskQuestions = needsInitialScan ? queuedQuestions.get(encodedTaskId) : undefined;
            const taskApprovals = needsInitialScan ? queuedApprovals.get(encodedTaskId) : undefined;
            return needsStop === true
              ? followOne(parentThreadId, taskId, taskQuestions, true, taskApprovals).pipe(
                  Effect.forkIn(followers, { startImmediately: true }),
                  Effect.asVoid,
                )
              : ensureFollowing(parentThreadId, taskId, taskQuestions, taskApprovals);
          },
          { concurrency: "unbounded", discard: true },
        );
      }),
      {
        concurrency: "unbounded",
        discard: true,
      },
    );
    return completedInitialScan;
  });

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop or open task that slips between the two is picked up by reconcile.
        yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) => {
          if (event.type !== "subagent.updated" || event.payload.remoteChild === undefined) {
            return Effect.void;
          }
          if (event.payload.remoteChild.stoppedThere === false) {
            return followOne(event.threadId, event.payload.id).pipe(
              Effect.forkIn(followers, { startImmediately: true }),
              Effect.asVoid,
            );
          }
          if (event.payload.result === null) {
            return ensureFollowing(event.threadId, event.payload.id);
          }
          return Effect.void;
        }).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        yield* peers
          .recover(hereId)
          .pipe(
            Effect.ignoreCause({ log: true }),
            Effect.repeat(followReconcile),
            Effect.forkIn(followers),
          );
        yield* peers
          .sync(hereId)
          .pipe(
            Effect.ignoreCause({ log: true }),
            Effect.repeat(followReconcile),
            Effect.forkIn(followers),
          );
        let initialRecoveryComplete = false;
        const recoveredParents = new Set<ThreadId>();
        yield* Effect.suspend(() =>
          reconcileOpenTasks(initialRecoveryComplete ? null : recoveredParents).pipe(
            Effect.tap((completedInitialScan) =>
              Effect.sync(() => {
                if (completedInitialScan) {
                  initialRecoveryComplete = true;
                  recoveredParents.clear();
                }
              }),
            ),
          ),
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.repeat(followReconcile),
          Effect.forkIn(followers, { startImmediately: true }),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({
    peers,
    peerProject,
    checkProject,
    checkEnvironment,
    ensureReachable,
    delegate,
    followUp,
    cancel,
    runStatus,
    runSnapshot,
    syncTitle,
    answerPendingQuestion,
    start,
  });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
