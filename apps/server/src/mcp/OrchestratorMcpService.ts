import {
  CommandId,
  MessageId,
  NodeId,
  TurnItemId,
  ThreadId,
  type RunId,
  type ProjectId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isMovedThreadId,
  sideChatContextThreadId,
  idleCompactionOf,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  liveQuestionRequestIds,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  independentReviewState,
  delegationAssignment,
  isTopicCoordinator,
  linkOriginIsFenced,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpFailure,
  orchestratorMcpThreadMovedTo,
  orchestratorMcpThreadReadOnly,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadForceStopInput,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadListRow,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadItem,
  type OrchestratorMcpThreadReadPage,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  orchestratorMcpQueueSendNext,
  type OrchestratorMcpThreadContextSignal,
  type OrchestratorMcpIsolationFallback,
  type OrchestratorMcpWorkspaceCapability,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ProviderInteractionMode,
  type RuntimeMode,
  ProviderRequestKind,
} from "@t3tools/contracts/providerPolicy";
import {
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import { SECRET_FILE_NOTE, SECRET_REQUEST_UNSAVED_NOTE } from "@t3tools/contracts/secretRequest";
import {
  isProviderAvailable,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  resolveCoordinatorRolloverSettings,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValues,
} from "@t3tools/contracts/settings";
import {
  listConfiguredModelTiers,
  type ModelTierId,
  type ModelTierRouteSnapshot,
} from "@t3tools/contracts/modelTiers";
import {
  childAssignment,
  delegationDepth,
  depthDenied,
  guardDelegation,
  validAssignment,
  independentModels,
  topicDelivery,
  readTopicHead,
  independentReviewPrompt,
  independentReviewSchema,
  supportsDelegationLock,
} from "./delegationPolicy.ts";
import { envCode, shortEnvLink } from "@t3tools/shared/envShortId";
import { delegatedTaskIcon } from "@t3tools/shared/delegatedTaskIcon";
import { graphemePrefix } from "@t3tools/shared/graphemes";

import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  getProviderOptionCurrentValue,
  selectableProviderOptionChoices,
  serviceTierSpeed,
  modelSelectionsEqual,
  withLegacyUltracodeEffort,
} from "@t3tools/shared/model";
import { foldSearchText, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runRanAfter, latestUnheldRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import { bareThreadLinkHref, formatThreadLink } from "@t3tools/shared/threadLinks";
import { threadPullRequestUpdatedAtMs } from "@t3tools/shared/threadPullRequests";
import { fileChangeOperation } from "@t3tools/shared/toolActivity";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@t3tools/provider-core/server/subagentProjection";
import { isCoordinatorThread } from "../orchestration-v2/CoordinatorRollover.ts";
import * as DelegateLaunches from "../orchestration-v2/DelegateLaunches.ts";
import { resolveModelTierCandidate } from "../orchestration-v2/ModelTierResolution.ts";
import {
  evaluateThreadContextGuard,
  shouldSurfaceThreadContextSignal,
} from "../orchestration-v2/ThreadContextGuard.ts";
import * as QuotaPacingService from "../usage/QuotaPacingService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ActiveThreadListEntry,
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import { firstLineTitle } from "./firstLineTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DelegationEnvelope from "./DelegationEnvelope.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { issueEnvironmentCodes } from "./EnvironmentShortRefs.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveAgentTools, workerServerProblem } from "./resolveAgentTools.ts";
import {
  callerThread,
  clientModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as ToolFailures from "./ToolFailures.ts";
import * as SpawnGroup from "./spawnGroup.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import {
  interactionModeRank,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  withoutAgentModePicks,
} from "./delegatedTaskModes.ts";
import {
  peerProjectDenied,
  assertSendableThread,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  assertTargetWithinLimits,
  isLiveCallerShell,
  launchCommandId,
  readableDelegatedTaskId,
  targetRequired,
  threadNotFound,
  validateThreadWaitTimeoutMs,
} from "./threadAccess.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { openQuestionsText } from "../peer/remoteQuestion.ts";

const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const SECRET_REQUEST_STEER_DELIVERY_WAIT_MS = 500;
const MAX_LISTED_TASKS = 10;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 1;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 1_600;
const COMMAND_DESCRIPTION_MAX_CHARS = 500;
const BACKGROUND_TASK_DESCRIPTION_MAX_CHARS = 500;
const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that truncated item's `itemId` and `textOffset=nextTextOffset`.";
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_RESULT_MAX_BYTES = 30_000;

function promptTitle(prompt: string): string {
  return graphemePrefix(firstLineTitle(prompt) ?? "", 80);
}

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadPage, OrchestratorMcpFailure>;
  readonly remoteSend: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
    environmentId: EnvironmentId,
    forward: (
      input: OrchestratorMcpThreadSendInput,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly prepareRemoteSend: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
    environmentId: EnvironmentId,
  ) => Effect.Effect<OrchestratorMcpThreadSendInput, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly assertRemoteThreadWaitAllowed: (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly decorateRemoteThreadWaitResult: (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    input: OrchestratorMcpThreadWaitInput,
    waited: OrchestratorMcpThreadWaitResult,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
  readonly forceStopThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadForceStopInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementSendConflictError":
    case "ThreadManagementRunOutputRejectedError":
      return failure("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
      return ToolFailures.orchestrationFailure(
        error.afterDispatch ? "post_dispatch" : "target",
        error.message,
      );
    case "ThreadManagementDurableRunProjectionError":
      return ToolFailures.orchestrationFailure("post_dispatch", error.message);
    case "ThreadManagementProjectThreadsListError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

const threadRecordFailure =
  (stage: "caller" | "target" | "timeline" | "messages" | "acknowledge") => (error: unknown) =>
    ToolFailures.atStage(threadManagementFailure(error), stage);

// Without a reason, a Stop reads as the user's (see RUN_STOPPED_BY_USER_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scheduledTaskSummary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    // A fresh-session or new-thread task always queues; the stored mode returns with `continue`.
    sendMode: scheduledTaskEffectiveSendMode(task),
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus:
      task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
        ? "running"
        : task.lastRunStatus,
    ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent", "muse"]);
const LISTED_MODEL_LIMIT = 8;

type ModelPreferences =
  | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
  | undefined;

/** The models the user has not hidden, in their chosen order. */
function visibleModels(provider: ServerProvider, preferences: ModelPreferences) {
  const order = preferences?.modelOrder ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const rankOf = (model: ServerProviderModel) => rank.get(model.slug) ?? order.length;
  return provider.models
    .filter((model) => model.isCustom || !preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => rankOf(a) - rankOf(b));
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences: ModelPreferences;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const visible = visibleModels(input.provider, input.preferences);
  const { instanceId, driver, displayName } = input.provider;
  const providerText = foldSearchText(`${instanceId} ${driver} ${displayName ?? ""}`);
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}\p{M}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    foldSearchText(`${model.slug} ${model.name} ${model.subProvider ?? ""}`);
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

const STANDARD_SERVICE_TIER = { id: "serviceTier", value: "default" } as const;

function defaultsToFastTier(descriptor: ProviderOptionDescriptor): boolean {
  if (descriptor.id !== STANDARD_SERVICE_TIER.id || descriptor.type !== "select") return false;
  const current = getProviderOptionCurrentValue(descriptor);
  return (
    serviceTierSpeed(descriptor.options.find(({ id }) => id === current)) !== null &&
    descriptor.options.some(({ id }) => id === STANDARD_SERVICE_TIER.value)
  );
}

/** The CLI and outside apps act for the user directly, so the user's configured tier applies there. */
export const isAgentCaller = (scope: McpInvocationScope) =>
  scope.thread !== undefined || scope.client?.linked === true;

/** The id this catalog lists for a tier. Codex takes `fast` and `priority` for the same one. */
function listedServiceTier(
  descriptor: ProviderOptionDescriptor | undefined,
  tier: ProviderOptionSelection["value"] | undefined,
): string | undefined {
  if (descriptor?.id !== STANDARD_SERVICE_TIER.id || descriptor.type !== "select") return undefined;
  const listed =
    descriptor.options.find(({ id }) => id === tier) ??
    (tier === "fast" || tier === "priority"
      ? descriptor.options.find((choice) => serviceTierSpeed(choice) === "fast")
      : undefined);
  return listed?.id;
}

/** Fast was a `fastMode` toggle before Codex listed service tiers; older saved selections still hold it. */
function withLegacyFastMode(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (
    !options?.some(({ id, value }) => id === "fastMode" && value === true) ||
    options.some(({ id }) => id === STANDARD_SERVICE_TIER.id)
  )
    return options;
  const fast = listedServiceTier(
    descriptors?.find(({ id }) => id === STANDARD_SERVICE_TIER.id),
    "fast",
  );
  return fast === undefined
    ? options
    : options.map((option) =>
        option.id === "fastMode" ? { id: STANDARD_SERVICE_TIER.id, value: fast } : option,
      );
}

/**
 * Codex fills an unset tier from the user's `config.toml`, so delegated work that nobody asked to
 * run Fast must name Standard. Slower configured tiers, such as Flex, still apply.
 */
function withoutUnrequestedFastTier(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options?.some(({ id }) => id === STANDARD_SERVICE_TIER.id)) return options;
  return descriptors?.some(defaultsToFastTier)
    ? [...(options ?? []), STANDARD_SERVICE_TIER]
    : options;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(
  descriptor: ProviderOptionDescriptor,
  serviceTier: ProviderOptionSelection["value"] | undefined,
): OrchestratorMcpModelOption {
  const defaultValue =
    listedServiceTier(descriptor, serviceTier) ?? getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean"
        ? [false, true]
        : selectableProviderOptionChoices(descriptor).map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

/** The selection for work an agent starts on a model it named or took from the project's default. */
export function agentStartedSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ModelSelection {
  const provider = withWorkspaceModels(providers, cwd).find(
    ({ instanceId }) => instanceId === selection.instanceId,
  );
  const descriptors =
    provider && advertisedModel(provider, selection.model)?.capabilities?.optionDescriptors;
  const options = withoutUnrequestedFastTier(
    withLegacyFastMode(selection.options, descriptors),
    descriptors,
  );
  return options === undefined ? selection : { ...selection, options };
}

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** Older persisted selections or providers without descriptors can still hold options a model does not declare. */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Filter persisted default options to those still valid against a model's advertised descriptors. */
function validKnownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => {
    const descriptor = descriptors.find((candidate) => candidate.id === option.id);
    if (descriptor === undefined) return false;
    if (descriptor.type === "boolean") return typeof option.value === "boolean";
    return descriptor.options.some((choice) => choice.id === option.value);
  });
}
const selectsModel = (selection: ModelSelection, provider: ServerProvider, model: string) =>
  selection.instanceId === provider.instanceId &&
  (advertisedModel(provider, selection.model)?.slug ?? selection.model) ===
    (advertisedModel(provider, model)?.slug ?? model);

/**
 * The options the user saved with their default or fallback model, when an agent starts work on that
 * model. An agent's own mode is left out: a saved one must not widen what that work may do.
 */
export function savedModelOptions(
  settings: Pick<ServerSettingsValues, "defaultModelSelection" | "fallbackModelSelection">,
  provider: ServerProvider,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const saved = [settings.defaultModelSelection, settings.fallbackModelSelection].find(
    (selection) => selection !== null && selectsModel(selection, provider, model),
  );
  const descriptors = advertisedModel(provider, model)?.capabilities?.optionDescriptors;
  return withoutAgentModePicks(
    knownOptions(
      withLegacyFastMode(withLegacyUltracodeEffort(descriptors, saved?.options), descriptors),
      descriptors,
    ),
    descriptors ?? [],
  );
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = selectableProviderOptionChoices(descriptor)
        .map((choice) => choice.id)
        .join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function workingTaskStatus(runStatus: OrchestrationV2Run["status"]) {
  return runStatus === "queued" || runStatus === "starting" ? runStatus : "running";
}

function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun?.reportRepairOfRunId !== undefined)
    return childProjection.runs.find((run) => run.id === taskRun.reportRepairOfRunId) ?? taskRun;
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function delegatedTaskWork(
  child: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "messages" | "contextTransfers" | "subagents" | "providerThreads"
  >,
  task: OrchestrationV2Subagent,
) {
  const childRun = delegatedTaskRun(child, task);
  const progress = delegatedTaskProgress(child, {
    unsettled: task.result === null && task.cancelledRunId === undefined,
  });
  const followupRuns =
    childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(child, task.id) : undefined;
  const taskResultRun =
    followupRuns === undefined
      ? progress.resultRun
      : delegatedTaskResultRun(
          followupRuns,
          task.cancelledRunId === undefined ? child.messages : [],
        );
  return { childRun, progress, followupRuns, taskResultRun };
}

/** A peer's follow-up wakes the parent only once the parent or the user wrote into its runs. */
function followupWakesParent(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  task: OrchestrationV2Subagent,
): boolean {
  const runIds = new Set(delegatedTaskRuns(child, task.id).map((run) => run.id));
  return parentJoinedFollowup(
    child.messages.filter((message) => message.runId !== null && runIds.has(message.runId)),
    task.threadId,
  );
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval != null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: NonNullable<OrchestratorMcpDelegateTaskResult["pendingApproval"]> | null = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly run: OrchestrationV2Run;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const result = subagentResultForRun(input.target, input.run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, input.run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = monitorUpdateRunIds(projection.messages, projection.runs);
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

export function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail =
    firstLineTitle(input.title) ||
    input.prompt
      ?.trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  return detail.length <= 80 ? detail : `${graphemePrefix(detail, 77)}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Providers report whole shell commands here; uncut, one row can outgrow THREAD_RESULT_MAX_BYTES.
function backgroundTaskDescription(description: string): string {
  if (description.length <= BACKGROUND_TASK_DESCRIPTION_MAX_CHARS) return description;
  return `${graphemePrefix(description, BACKGROUND_TASK_DESCRIPTION_MAX_CHARS - 3).trimEnd()}...`;
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      ...(task.runId === undefined ? {} : { runId: task.runId }),
      kind: task.kind,
      ...(task.description === undefined
        ? {}
        : { description: backgroundTaskDescription(task.description) }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.needsUserAction === undefined ? {} : { needsUserAction: task.needsUserAction }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadListItem["status"] {
  if (shell.activityRunStatus != null) return shell.activityRunStatus;
  if (shell.status === "failed") return shell.status;
  return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    ? "waiting"
    : shell.status;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: bareThreadLinkHref(
      { environmentId: scope.environmentId, threadId: shell.id },
      scope.client?.hostedAppUrl,
    ),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...(scope.threadGroups === true && shell.group ? { group: shell.group } : {}),
    ...threadBackgroundWork(shell),
    waitingForInput: shell.pendingRuntimeRequest !== null,
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(shell),
    ...orchestratorMcpThreadMovedTo(shell),
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    ...(shell.archivedAt == null ? {} : { archivedAt: DateTime.formatIso(shell.archivedAt) }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

const withoutUnset = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) => Boolean(value) && !(Array.isArray(value) && value.length === 0),
    ),
  ) as Partial<T>;

/**
 * A listed thread for the caller. Only a thread's agent gets the short row: the CLI and linked
 * environments can run an older version, whose schema needs every field.
 */
export function threadListRowFor(
  scope: Pick<McpInvocationScope, "thread">,
  listedProjectId: ProjectId | null,
  item: OrchestratorMcpThreadListRow,
): OrchestratorMcpThreadListRow {
  if (scope.thread === undefined) return item;
  const {
    projectId,
    latestRunId: _latestRunId,
    interactionMode,
    linkedPullRequest,
    pullRequests,
    pullRequestCount,
    openPullRequestCount,
    settled: _settled,
    snoozed: _snoozed,
    pinned,
    blockedOnThreadWait,
    pendingBackgroundTasks,
    waitingForInput,
    parentThreadId,
    relationshipToParent,
    ...row
  } = item;
  return {
    ...row,
    ...(projectId === listedProjectId ? {} : { projectId }),
    ...(interactionMode === "default" ? {} : { interactionMode }),
    ...withoutUnset({
      linkedPullRequest,
      pullRequests,
      pullRequestCount,
      openPullRequestCount,
      pinned,
      blockedOnThreadWait,
      pendingBackgroundTasks,
      waitingForInput,
      parentThreadId,
      relationshipToParent,
    }),
  };
}

function agentReadItem({
  visibility: _visibility,
  sourceThreadId: _sourceThreadId,
  itemId,
  runId: _runId,
  messageId: _messageId,
  createdBy: _createdBy,
  creationSource: _creationSource,
  status,
  title,
  text,
  textTruncated,
  updatedAt: _updatedAt,
  ...item
}: OrchestratorMcpThreadReadItem): OrchestratorMcpThreadReadItem {
  const truncated = textTruncated === true;
  return {
    ...item,
    // Keep itemId only on truncated items so agents can continue reading with itemId + textOffset
    // without an extra verbose round-trip.
    ...(truncated && itemId !== undefined ? { itemId } : {}),
    ...(status === undefined || status === "completed" ? {} : { status }),
    // The command fields hold this text without its "$ " and separating newline.
    ...(item.commandInput || item.commandOutput ? {} : { text }),
    ...withoutUnset({ title, textTruncated }),
  };
}

function compactThreadDetail(
  thread: OrchestratorMcpThreadReadPage["thread"],
): OrchestratorMcpThreadReadPage["thread"] {
  const {
    threadId,
    projectId,
    title,
    link,
    status,
    itemCount,
    pendingRequestCount,
    latestRunId,
    activeRunId,
    lastErrorClass,
    usageLimitResetAt,
    pullRequests,
    pullRequestCount,
    openPullRequestCount,
    readOnly,
    movedTo,
    delegatedFrom,
    pendingQuestionRequestIds,
    archived,
    settled,
    snoozed,
    snoozedUntil,
    pinned,
    group,
    blockedOnThreadWait,
    pendingBackgroundTasks,
    contextSignal,
  } = thread;
  return {
    threadId,
    ...(projectId === undefined ? {} : { projectId }),
    title,
    ...(link === undefined ? {} : { link }),
    ...(status === undefined ? {} : { status }),
    ...(itemCount === undefined ? {} : { itemCount }),
    ...(pendingRequestCount === undefined ? {} : { pendingRequestCount }),
    ...(latestRunId == null ? {} : { latestRunId }),
    ...(activeRunId == null ? {} : { activeRunId }),
    ...withoutUnset({
      lastErrorClass,
      usageLimitResetAt,
      pullRequests,
      pullRequestCount,
      openPullRequestCount,
      readOnly,
      movedTo,
      delegatedFrom,
      pendingQuestionRequestIds,
      archived,
      settled,
      snoozed,
      pinned,
      group,
      blockedOnThreadWait,
      pendingBackgroundTasks,
      contextSignal,
    }),
    ...(snoozed === true && snoozedUntil != null ? { snoozedUntil } : {}),
  };
}

/**
 * A thread read for the caller. Pass `verbose: true` for full metadata. Outside clients (CLI and
 * linked peers that may run older schemas) keep full results unless they opt into `verbose: false`.
 * Thread agents default to compact headers and items; later pages only identify the thread.
 */
export function threadReadPageFor(
  scope: Pick<McpInvocationScope, "thread">,
  input: Pick<
    OrchestratorMcpThreadReadInput,
    "itemId" | "messageId" | "afterPosition" | "beforePosition" | "verbose"
  >,
  read: OrchestratorMcpThreadReadPage,
): OrchestratorMcpThreadReadPage {
  if (input.verbose === true) return read;
  if (scope.thread === undefined && input.verbose !== false) return read;
  const { threadId, title, link, itemCount = 0 } = read.thread;
  const laterPage =
    input.itemId !== undefined ||
    input.messageId !== undefined ||
    (input.beforePosition === undefined
      ? (input.afterPosition ?? -1) >= 0 && read.hasMore
      : input.beforePosition < itemCount);
  return {
    ...read,
    thread: laterPage
      ? { threadId, title, ...(link === undefined ? {} : { link }) }
      : compactThreadDetail(read.thread),
    items: read.items.map(agentReadItem),
  };
}

function detailActiveRunId(
  shell: OrchestrationV2ThreadShell,
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): RunId | null {
  if (shell.activeRunId !== null) return shell.activeRunId;
  if (shell.activityRunStatus !== "waiting") return null;
  if (shell.status === "waiting") return shell.latestRunId;
  return (
    projection.runs
      .filter((run) => run.status === "waiting")
      .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.id ?? null
  );
}

function threadDetailPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  firstPage: boolean,
): Pick<OrchestratorMcpThreadDetail, "pullRequests" | "pullRequestCount" | "openPullRequestCount"> {
  const summary = threadPullRequests(links, firstPage);
  if ((summary.pullRequestCount ?? 0) === 0) return {};
  if (!firstPage || (summary.openPullRequestCount ?? 0) === 0) {
    return { pullRequestCount: summary.pullRequestCount };
  }
  return summary;
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "providerTurns"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
  contextSignal?: OrchestratorMcpThreadContextSignal,
): OrchestratorMcpThreadDetail {
  const pendingQuestionRequestIds = liveQuestionRequestIds(projection);
  const backgroundWork = threadBackgroundWork(shell);
  const pendingBackgroundTasks = backgroundWork.pendingBackgroundTasks ?? [];
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    ...(shell.lastErrorClass == null ? {} : { lastErrorClass: shell.lastErrorClass }),
    ...(scope.thread !== undefined || shell.lastErrorCode == null
      ? {}
      : { lastErrorCode: shell.lastErrorCode }),
    ...(shell.usageLimitResetAt == null ? {} : { usageLimitResetAt: shell.usageLimitResetAt }),
    activeRunId: detailActiveRunId(shell, projection),
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    ...(projection.thread.modelSelection.options === undefined
      ? {}
      : { options: projection.thread.modelSelection.options }),
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadDetailPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    ...(projection.thread.lastTitleRegeneration == null
      ? {}
      : {
          lastTitleRegeneration: {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
        }),
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(projection.thread),
    ...orchestratorMcpThreadMovedTo(projection.thread),
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    ...(pendingQuestionRequestIds.length === 0 ? {} : { pendingQuestionRequestIds }),
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    ...(shell.pinnedAt != null ? { pinned: true } : {}),
    ...(scope.threadGroups === true && shell.group ? { group: shell.group } : {}),
    ...(backgroundWork.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    ...(pendingBackgroundTasks.length === 0 ? {} : { pendingBackgroundTasks }),
    ...(contextSignal === undefined ? {} : { contextSignal }),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  const executedModel = runExecutedModel(projection, run);
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    ...(run.modelSelection.options === undefined ? {} : { options: run.modelSelection.options }),
    ...(executedModel === null ? {} : { executedModel }),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Thread reads show a webhook's signing secret as withheld.

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : null;

function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

const COMMAND_PREFIX = "$ ";

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
      return expandAssistantCitationsForProvider(item.text);
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachmentsByQuestionId = Object.fromEntries(
        Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
          ([questionId, attachments]) =>
            attachments === undefined || attachments.length === 0
              ? []
              : [
                  [
                    questionId,
                    attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
                      type,
                      id,
                      name,
                      mimeType,
                      sizeBytes,
                    })),
                  ],
                ],
        ),
      );
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }),
        questions: item.questions,
      });
    }
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [COMMAND_PREFIX + item.input, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
    case "handoff_request":
      return `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${
        item.failure === undefined
          ? `${item.handoffStatus}.`
          : `${item.handoffStatus}, but the move failed: ${item.failure}`
      }`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
        outputExpired: item.outputExpired,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function textPageStart(text: string | null, offset: number): number {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

function commandPage(
  { inputEnd, hasOutput }: { readonly inputEnd: number; readonly hasOutput: boolean },
  text: string,
  offset: number,
  end: number,
) {
  return {
    commandInput: text.slice(Math.max(offset, COMMAND_PREFIX.length), Math.min(end, inputEnd)),
    ...(hasOutput && end > inputEnd
      ? { commandOutput: text.slice(Math.max(offset, inputEnd + 1), end) }
      : {}),
  };
}

// A single large item can take many budget probes. Format and redact the full source once.
function prepareTimelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly pastedTextSources: string;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}) {
  const { item } = input.row;
  const itemText = turnItemText(item);
  const text =
    itemText === null ? null : withoutWebhookUrlToken(itemText + input.pastedTextSources);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const description =
    offset === 0 && item.type === "command_execution" && item.description !== undefined
      ? withoutWebhookUrlToken(item.description)
      : undefined;
  const command =
    item.type === "command_execution"
      ? {
          // The legacy cursor counts "$ " and the separating newline, after redaction.
          inputEnd: COMMAND_PREFIX.length + withoutWebhookUrlToken(item.input).length,
          hasOutput: item.output !== undefined,
        }
      : undefined;
  return { input, text, offset, description, command };
}

function timelineItem(
  source: ReturnType<typeof prepareTimelineItem>,
  maxChars = source.input.maxChars,
): OrchestratorMcpThreadTimelineItem {
  const { input, text, offset, description, command } = source;
  const end = textPageEnd(text, offset, maxChars);
  const textTruncated = text !== null && text.length > end;
  const operation =
    input.row.item.type === "file_change" ? fileChangeOperation(input.row.item) : undefined;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  const referenceDepth =
    message?.context?.delegation?.referenceDepth ??
    (message?.context?.delegation?.references?.length ? 1 : undefined);
  const descriptionEnd = textPageEnd(
    description ?? null,
    0,
    Math.min(maxChars, COMMAND_DESCRIPTION_MAX_CHARS),
  );
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    ...(message?.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
    ...(referenceDepth !== undefined && referenceDepth > 0 ? { referenceDepth } : {}),
    type: input.row.item.type,
    ...(operation === undefined ? {} : { fileOperation: operation }),
    status: input.row.item.status,
    title: input.row.item.title,
    ...(description === undefined
      ? {}
      : { commandDescription: description.slice(0, descriptionEnd) }),
    ...(description !== undefined && description.length > descriptionEnd
      ? { commandDescriptionTruncated: true }
      : {}),
    text: text === null ? null : text.slice(offset, end),
    ...(command !== undefined && text !== null ? commandPage(command, text, offset, end) : {}),
    textTruncated,
    ...(textTruncated ? { nextTextOffset: end } : {}),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  source: ReturnType<typeof prepareTimelineItem>,
  maxBytes: number,
  itemBytes: (item: OrchestratorMcpThreadTimelineItem) => number,
): OrchestratorMcpThreadTimelineItem {
  const { input } = source;
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem(source, maxChars), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => itemBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || itemBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => itemBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_RESULT_MAX_BYTES as `pageFor` returns it; `start` is the first kept index. Never empty
 * for a non-empty page.
 */
function matchesThreadReadQuery(
  row: OrchestrationV2ThreadProjection["visibleTurnItems"][number],
  queryTerms: ReadonlyArray<string>,
): boolean {
  if (queryTerms.length === 0) return true;
  const itemText = turnItemText(row.item);
  const haystack =
    `${row.item.title ?? ""}\n${itemText === null ? "" : withoutWebhookUrlToken(itemText)}`
      .normalize("NFD")
      .toLowerCase();
  return queryTerms.every((term) => haystack.includes(term));
}

const THREAD_READ_QUERY_BATCH_LIMIT = 200;
const THREAD_READ_QUERY_MAX_SCAN_ITEMS = 4_000;

function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof prepareTimelineItem>[0]>,
  newestFirst: boolean,
  pageFor: (read: OrchestratorMcpThreadReadResult) => OrchestratorMcpThreadReadPage,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const emptyBytes = jsonBytes(pageFor({ ...envelope, items: [] }));
  const budget = Math.max(THREAD_RESULT_MAX_BYTES - emptyBytes, THREAD_RESULT_MAX_BYTES / 2);
  const itemBytes = (item: OrchestratorMcpThreadTimelineItem) =>
    jsonBytes(pageFor({ ...envelope, items: [item] }).items[0]);
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const source = prepareTimelineItem(input);
    const item = timelineItem(source);
    bytes += itemBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(source, budget, itemBytes));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

/**
 * How many leading rows of a thread list page fit THREAD_RESULT_MAX_BYTES. Never zero for a
 * non-empty page, so paging always moves on.
 */
function threadListRowsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadListResult, "threads" | "nextCursor">,
  rows: ReadonlyArray<OrchestratorMcpThreadListRow>,
): number {
  // The page ends with `null` or a cursor below `total`: count the wider of the two.
  let bytes = Math.max(
    jsonBytes({ ...envelope, threads: [], nextCursor: null }),
    jsonBytes({ ...envelope, threads: [], nextCursor: envelope.total }),
  );
  let count = 0;
  for (const row of rows) {
    bytes += jsonBytes(row) + (count === 0 ? 0 : 1);
    if (count > 0 && bytes > THREAD_RESULT_MAX_BYTES) break;
    count += 1;
  }
  return count;
}

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const observe = yield* HistoryReads.HistoryReads;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const usageLimitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const delegateLaunchesOpt = yield* Effect.serviceOption(DelegateLaunches.DelegateLaunches);
  const quotaPacingOpt = yield* Effect.serviceOption(QuotaPacingService.QuotaPacingService);
  const envelopes = yield* DelegationEnvelope.make;
  const sql = yield* SqlClient.SqlClient;
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = replaceHiddenModel(
      { settings, providers: yield* providerRegistry.getProviders },
      project.id,
      resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection,
    );
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    }).pipe(Effect.mapError((error) => ToolFailures.atStage(error, "caller")));

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missing = targetRequired(scope, "projectId"),
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(missing);

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    turnItemId?: TurnItemId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadRecordFailure("target")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    return yield* threadManagement
      .getProjectThreadRecords(
        { projectId: shell.projectId, threadId },
        turnItemId === undefined ? [] : ["turnItems"],
        turnItemId === undefined ? undefined : { turnItemId },
      )
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadRecordFailure("caller")),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    const exactShell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadRecordFailure("target")));
    const candidate = exactShell === null ? readableDelegatedTaskId(threadId) : null;
    const shell =
      candidate === null
        ? exactShell
        : yield* threadManagement
            .getThreadShell(candidate)
            .pipe(Effect.mapError(threadRecordFailure("target")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        // Handoff sources of every version match this exact text when an import never landed.
        scope.client?.linked === true && isMovedThreadId(threadId)
          ? `Thread ${threadId} is no longer available.`
          : `Thread ${threadId} was not found.`,
      );
    }
    if (parent && parent.thread.projectId !== shell.projectId) return yield* peerProjectDenied;
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(
          input,
          ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
          { runtimeRequestStatuses: ["pending"] },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, runCount: target.runs.length, runsSliced: false } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: runLimit,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadRecordFailure("target")));
    const { providerTurns } =
      records.runs.length === 0
        ? { providerTurns: [] }
        : yield* threadManagement
            .getProjectThreadRecords(input, ["providerTurns"], {
              providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, runCount, runsSliced: true } as const;
  });

  const loadProviders = providerRegistry.getProviders;

  /** The folder the composer's model picker scans for this thread. */
  const parentWorkspaceCwd = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
    parent.thread.worktreePath
      ? Effect.succeed(parent.thread.worktreePath)
      : projects.getById(parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        );

  const reviewHead = (cwd: string | null) =>
    readTopicHead(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver));
  const resolveReviewCommit = Effect.fn("OrchestratorMcpService.resolveReviewCommit")(function* (
    cwd: string | null,
  ) {
    if (!cwd)
      return yield* failure("invalid_request", "A topic review requires an isolated worktree.");
    const head = yield* reviewHead(cwd);
    if (head === null)
      return yield* failure(
        "invalid_request",
        "Commit or discard all changes in the topic worktree before requesting a review.",
      );
    if (!head)
      return yield* failure("invalid_request", "Cannot resolve the commit in the topic worktree.");
    return head;
  });

  const scanWorkspace = (
    instanceId: ServerProvider["instanceId"],
    cwd: string,
    options?: { readonly fresh?: boolean; readonly modelsOnly?: boolean },
  ) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd, ...options }),
        ),
      );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const resolveTargetRechecking = (
    input: Parameters<typeof resolveTarget>[0] & { readonly cwd: string | undefined },
  ) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined
        ? (input.baseSelection ?? input.parent.thread.modelSelection).instanceId
        : undefined);
    const resolved = resolveTarget({
      ...input,
      providers: withWorkspaceModels(input.providers, input.cwd),
    });
    if (instanceId === undefined) return resolved;
    const cwd = input.cwd;
    return resolved.pipe(
      // The folder can offer options, such as its own agents, that the machine's models lack.
      Effect.catchIf(
        (error) => error.code === "invalid_request" && input.target?.options !== undefined,
        (error) =>
          cwd === undefined
            ? Effect.fail(error)
            : scanWorkspace(instanceId, cwd, { modelsOnly: true }).pipe(
                Effect.flatMap((providers) =>
                  resolveTarget({ ...input, providers: withWorkspaceModels(providers, cwd) }),
                ),
              ),
      ),
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          (input.cwd === undefined
            ? providerRegistry.refreshInstance(instanceId)
            : providerRegistry
                .refreshInstance(instanceId)
                .pipe(Effect.andThen(scanWorkspace(instanceId, input.cwd)))
          ).pipe(
            Effect.flatMap((providers) =>
              resolveTarget({ ...input, providers: withWorkspaceModels(providers, input.cwd) }),
            ),
          ),
      ),
    );
  };

  const resolveModelTierSignals = Effect.fn("OrchestratorMcpService.resolveModelTierSignals")(
    function* (projectId: ProjectId, providers: ReadonlyArray<ServerProvider>) {
      const nowMs = yield* Clock.currentTimeMillis;
      const usageSources = Option.isSome(usageLimitSourcesOpt)
        ? yield* usageLimitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
        : [];
      const quotaBlocks = Option.isSome(delegateLaunchesOpt)
        ? yield* delegateLaunchesOpt.value.quotaBlocks.pipe(Effect.orElseSucceed(() => []))
        : [];
      const quotaPaceSnapshots = Option.isSome(quotaPacingOpt)
        ? yield* quotaPacingOpt.value
            .evaluateProviders({ providers, usageSources, projectId, nowMs })
            .pipe(Effect.orElseSucceed(() => []))
        : [];
      return { nowMs, usageSources, quotaBlocks, quotaPaceSnapshots };
    },
  );

  /**
   * Resolve the target for `delegate_task`, applying Model Tiers (#59) when `tier` is requested
   * (without explicit `target.model`), else `settings.defaultDelegateModelSelection`, and falling
   * back to parent inheritance with a warning when the default provider is disabled or unavailable.
   */
  const resolveDelegateTarget = Effect.fn("OrchestratorMcpService.resolveDelegateTarget")(
    function* (input: {
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
      readonly target: OrchestratorMcpTarget | undefined;
      readonly tier?: ModelTierId | undefined;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly cwd: string | undefined;
      readonly skipProjectEnablementFilter?: boolean;
      readonly skipAgentModeRefusal?: boolean;
      readonly skipAdvertisedModelCheck?: boolean;
    }): Effect.fn.Return<
      {
        readonly target: ResolvedTarget;
        readonly warning: string | undefined;
        readonly modelTierRoute?: ModelTierRouteSnapshot | undefined;
      },
      OrchestratorMcpFailure
    > {
      const resolveDefault = () =>
        resolveTargetRechecking({
          parent: input.parent,
          target: input.target,
          providers: input.providers,
          cwd: input.cwd,
          ...(input.skipProjectEnablementFilter === undefined
            ? {}
            : { skipProjectEnablementFilter: input.skipProjectEnablementFilter }),
          ...(input.skipAdvertisedModelCheck === undefined
            ? {}
            : { skipAdvertisedModelCheck: input.skipAdvertisedModelCheck }),
          ...(input.skipAgentModeRefusal === undefined
            ? {}
            : { skipAgentModeRefusal: input.skipAgentModeRefusal }),
        });

      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const effectiveSettings = resolveProjectSettings(
        settings,
        input.parent.thread.projectId,
      ).settings;
      const defaultDelegate = effectiveSettings.defaultDelegateModelSelection;
      const hasExplicitModel = input.target?.model !== undefined;
      const requestedTier = input.target?.tier ?? input.tier;
      const hasExplicitProvider =
        input.target?.providerInstanceId !== undefined || input.target?.driverKind !== undefined;

      // Model Tiers (#59): explicit `target.model` always takes precedence; otherwise route by `tier`.
      if (
        !hasExplicitModel &&
        requestedTier !== undefined &&
        input.skipProjectEnablementFilter !== true
      ) {
        const workspaceProviders = withWorkspaceModels(input.providers, input.cwd);
        const signals = yield* resolveModelTierSignals(
          input.parent.thread.projectId,
          workspaceProviders,
        );
        const picked = yield* resolveModelTierCandidate({
          projectId: input.parent.thread.projectId,
          tier: requestedTier,
          policyVersion: input.target?.policyVersion,
          providerInstanceId: input.target?.providerInstanceId,
          driverKind: input.target?.driverKind,
          settings,
          providers: workspaceProviders,
          usageSources: signals.usageSources,
          quotaBlocks: signals.quotaBlocks,
          quotaPaceSnapshots: signals.quotaPaceSnapshots,
          nowMs: signals.nowMs,
        });
        const resolved = yield* resolveTargetRechecking({
          parent: input.parent,
          target: {
            ...input.target,
            providerInstanceId: picked.selection.instanceId,
            model: picked.selection.model,
            options: input.target?.options ?? picked.selection.options,
          },
          providers: input.providers,
          cwd: input.cwd,
          ...(input.skipAdvertisedModelCheck === undefined
            ? {}
            : { skipAdvertisedModelCheck: input.skipAdvertisedModelCheck }),
          ...(input.skipAgentModeRefusal === undefined
            ? {}
            : { skipAgentModeRefusal: input.skipAgentModeRefusal }),
        });
        return {
          target: resolved,
          warning: picked.warning,
          modelTierRoute: picked.route,
        };
      }

      if (
        defaultDelegate === null ||
        input.skipProjectEnablementFilter === true ||
        hasExplicitModel
      ) {
        return { target: yield* resolveDefault(), warning: undefined };
      }

      if (
        input.target?.providerInstanceId !== undefined &&
        input.target.providerInstanceId !== defaultDelegate.instanceId
      ) {
        return { target: yield* resolveDefault(), warning: undefined };
      }

      const defaultProvider = input.providers.find(
        (provider) => provider.instanceId === defaultDelegate.instanceId,
      );
      if (
        input.target?.driverKind !== undefined &&
        defaultProvider?.driver !== input.target.driverKind
      ) {
        return { target: yield* resolveDefault(), warning: undefined };
      }

      const fallbackWithWarning = Effect.fn(
        "OrchestratorMcpService.resolveDelegateTarget.fallback",
      )(function* (code: OrchestratorMcpFailure["code"], reason: string) {
        const fallback = yield* resolveDefault();
        const warning = `Default delegate model ${defaultDelegate.instanceId}/${defaultDelegate.model} is unavailable (${reason}); fell back to ${fallback.modelSelection.instanceId}/${fallback.modelSelection.model}.`;
        yield* Effect.logWarning("orchestrator-mcp.delegate-task.default-target-fallback", {
          defaultInstanceId: defaultDelegate.instanceId,
          defaultModel: defaultDelegate.model,
          fallbackInstanceId: fallback.modelSelection.instanceId,
          fallbackModel: fallback.modelSelection.model,
          code,
          reason,
        });
        return { target: fallback, warning };
      });

      if (!hasExplicitProvider) {
        const enabledForProject = yield* threadManagement.isProviderInstanceEnabledForProject({
          projectId: input.parent.thread.projectId,
          instanceId: defaultDelegate.instanceId,
        });
        if (!enabledForProject) {
          return yield* fallbackWithWarning(
            "provider_unavailable",
            `Provider instance ${defaultDelegate.instanceId} is disabled for this project.`,
          );
        }
      }

      return yield* resolveTargetRechecking({
        parent: input.parent,
        target: input.target,
        providers: input.providers,
        cwd: input.cwd,
        baseSelection: defaultDelegate,
        requireBaseModelAdvertised: true,
        ...(input.skipProjectEnablementFilter === undefined
          ? {}
          : { skipProjectEnablementFilter: input.skipProjectEnablementFilter }),
        ...(input.skipAdvertisedModelCheck === undefined
          ? {}
          : { skipAdvertisedModelCheck: input.skipAdvertisedModelCheck }),
        ...(input.skipAgentModeRefusal === undefined
          ? {}
          : { skipAgentModeRefusal: input.skipAgentModeRefusal }),
      }).pipe(
        Effect.map((target) => ({ target, warning: undefined as string | undefined })),
        Effect.catchIf(
          (error) =>
            error.code === "model_unavailable" ||
            (!hasExplicitProvider && error.code === "provider_unavailable"),
          (error) => fallbackWithWarning(error.code, error.message),
        ),
      );
    },
  );

  /**
   * The user's top starred model on this instance, else their top visible model. With every model
   * hidden it falls back to the provider's first model, as before, rather than refusing the call.
   */
  const instanceDefaultModel = Effect.fn("OrchestratorMcpService.instanceDefaultModel")(function* (
    provider: ServerProvider,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const starred = new Set(
      (settings.favorites ?? [])
        .filter((favorite) => favorite.provider === provider.instanceId)
        .map((favorite) => resolveModelFavoriteSlug([provider], favorite)),
    );
    const models = visibleModels(
      provider,
      settings.providerModelPreferences?.[provider.instanceId],
    );
    return (models.find((model) => starred.has(model.slug)) ?? models[0] ?? provider.models[0])
      ?.slug;
  });

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    /** Default base selection when omitted in `target`; defaults to `parent.thread.modelSelection`. */
    readonly baseSelection?: ModelSelection;
    /** A send to a running session can only promise picks in its advertised catalog. */
    readonly requireCatalog?: boolean;
    /** Verify `baseSelection.model` is advertised when used as the fallback model. */
    readonly requireBaseModelAdvertised?: boolean;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
    /** A retry replays its accepted command; refusing it here would lose that replay. */
    readonly skipAgentModeRefusal?: boolean;
    /** The model can leave the catalog after its command was accepted. Only for a retry that starts no run. */
    readonly skipAdvertisedModelCheck?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const usesDefaultDelegateBase = input.baseSelection !== undefined;
    const baseSelection = input.baseSelection ?? input.parent.thread.modelSelection;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??= baseSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const requestedModel = input.target?.model;
    const effectiveModelInput =
      requestedModel ?? (instanceId === baseSelection.instanceId ? baseSelection.model : undefined);
    const antigravityTarget =
      requestedModel !== undefined || (usesDefaultDelegateBase && effectiveModelInput !== undefined)
        ? effectiveModelInput === undefined
          ? undefined
          : antigravitySuffixedModel(provider, effectiveModelInput)
        : undefined;
    const model =
      antigravityTarget?.model ??
      effectiveModelInput ??
      (input.skipProjectEnablementFilter === true
        ? // A retry only replays its accepted command, so it resolves as before preferences.
          provider.models[0]?.slug
        : yield* instanceDefaultModel(provider));
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    const requiresAdvertisedModel =
      requestedModel !== undefined ||
      (input.requireBaseModelAdvertised === true && instanceId === baseSelection.instanceId);
    const optionCatalogModel = !requiresAdvertisedModel
      ? undefined
      : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
    if (
      requiresAdvertisedModel &&
      optionCatalogModel === undefined &&
      input.skipAdvertisedModelCheck !== true
    ) {
      yield* requireAdvertisedModel(provider, model);
    }
    const advertised = advertisedModel(provider, model);
    const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
    if (input.requireCatalog && advertised === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} does not advertise model ${model}. Check orchestrator_capabilities.`,
      );
    }
    if (input.requireCatalog && descriptors === undefined && input.target?.options?.length) {
      return yield* failure(
        "invalid_request",
        `Model ${model} on provider ${instanceId} advertises no options. Check orchestrator_capabilities.`,
      );
    }
    const validatedOptions = validateModelOptions(
      provider,
      model,
      input.target?.options,
      optionCatalogModel,
    );
    // A retry only replays its accepted command; options it can no longer validate must not refuse it.
    const requestedOptions = yield* input.skipAgentModeRefusal === true
      ? validatedOptions.pipe(Effect.orElseSucceed(() => undefined))
      : validatedOptions;
    if (input.skipAgentModeRefusal !== true) {
      yield* refuseAgentModePick({
        callerRuntimeMode: input.parent.thread.runtimeMode,
        picked: requestedOptions,
        descriptors: descriptors ?? [],
        held:
          instanceId === input.parent.thread.modelSelection.instanceId
            ? input.parent.thread.modelSelection.options
            : undefined,
      });
    }

    const inheritsOptions =
      instanceId === baseSelection.instanceId &&
      (advertised?.slug ?? model) ===
        (advertisedModel(provider, baseSelection.model)?.slug ?? baseSelection.model);
    let options: ReadonlyArray<ProviderOptionSelection> | undefined = inheritsOptions
      ? usesDefaultDelegateBase || input.requireCatalog
        ? validKnownOptions(
            withLegacyUltracodeEffort(descriptors, baseSelection.options),
            descriptors,
          )
        : knownOptions(
            withLegacyFastMode(
              withLegacyUltracodeEffort(descriptors, baseSelection.options),
              descriptors,
            ),
            descriptors,
          )
      : savedModelOptions(
          resolveProjectSettings(
            yield* serverSettings.getSettings.pipe(
              Effect.mapError(() =>
                failure("orchestration_error", "Unable to read server settings."),
              ),
            ),
            input.parent.thread.projectId,
          ).settings,
          provider,
          model,
        );
    if (
      usesDefaultDelegateBase &&
      options !== undefined &&
      input.parent.thread.runtimeMode !== "full-access"
    ) {
      options = withoutAgentModePicks(options, descriptors ?? []);
    }
    if (requestedOptions !== undefined || antigravityTarget !== undefined) {
      const selections = new Map(
        (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
        selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of requestedOptions ?? []) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    // A parent on this model without a saved tier runs on the configured one, and its child matches it.
    if (
      !selectsModel(input.parent.thread.modelSelection, provider, model) ||
      requestedOptions?.length === 0
    ) {
      options = withoutUnrequestedFastTier(options, descriptors);
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  // Keep the command key stable, but distinguish retries from a different pick under that key.
  const sendSelectionOperation = (input: OrchestratorMcpThreadSendInput) => {
    const options = input.options
      ?.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(({ id, value }) => [id, value]);
    const pick = jsonText([
      input.providerInstanceId,
      input.model,
      input.tier,
      options,
      input.freshContext === true,
    ]);
    return digest.digest(Digest.sha256, new TextEncoder().encode(pick)).pipe(
      Effect.map((hash) => `thread-send:${Hex.encode(hash)}`),
      Effect.orDie,
    );
  };

  const resolveSendSelection = Effect.fn("OrchestratorMcpService.resolveSendSelection")(function* (
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
    input: OrchestratorMcpThreadSendInput,
    commandId: CommandId,
  ) {
    if (input.mode === "steer") {
      return yield* failure(
        "invalid_request",
        "A steer cannot change the model or options. Use queue or restart.",
      );
    }
    // A receipt replays the original run even if the thread or provider catalog has moved on.
    if (input.clientRequestId !== undefined && (yield* threadManagement.hasReceipt(commandId)))
      return;
    if (
      input.providerInstanceId !== undefined &&
      input.providerInstanceId !== target.thread.modelSelection.instanceId &&
      !input.freshContext
    ) {
      return yield* failure(
        "invalid_request",
        "Changing provider instances requires freshContext: true. Include a handoff summary in the message.",
      );
    }
    const providers = yield* loadProviders;
    const cwd = yield* parentWorkspaceCwd(target);
    let sendTarget: OrchestratorMcpTarget = input;
    if (input.tier !== undefined && input.model === undefined) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const workspaceProviders = withWorkspaceModels(providers, cwd);
      const signals = yield* resolveModelTierSignals(target.thread.projectId, workspaceProviders);
      // Without freshContext, constrain tier routing to the thread's current provider instance.
      const constrainedInstanceId = input.freshContext
        ? input.providerInstanceId
        : (input.providerInstanceId ?? target.thread.modelSelection.instanceId);
      const picked = yield* resolveModelTierCandidate({
        projectId: target.thread.projectId,
        tier: input.tier,
        providerInstanceId: constrainedInstanceId,
        settings,
        providers: workspaceProviders,
        usageSources: signals.usageSources,
        quotaBlocks: signals.quotaBlocks,
        quotaPaceSnapshots: signals.quotaPaceSnapshots,
        nowMs: signals.nowMs,
      });
      sendTarget = {
        ...input,
        providerInstanceId: picked.selection.instanceId,
        model: picked.selection.model,
        options: input.options ?? picked.selection.options,
      };
    }
    const resolved = yield* resolveTargetRechecking({
      parent: target,
      target: sendTarget,
      providers,
      cwd,
      requireCatalog: true,
    });
    yield* resolveRuntimeMode(target.thread.runtimeMode, target.thread.runtimeMode, resolved);
    if (
      !input.freshContext &&
      !input.cacheBreakReason?.trim() &&
      !modelSelectionsEqual(target.thread.modelSelection, resolved.modelSelection)
    ) {
      const guard = yield* computeThreadContextGuard({ thread: target.thread });
      if (
        guard !== undefined &&
        guard.signal.cacheState === "warm" &&
        guard.signal.usedTokens !== null &&
        guard.signal.usedTokens >= guard.thresholds.warmLargeContextTokens
      ) {
        const usedTokens = guard.signal.usedTokens;
        const maxTokens = guard.thresholds.maxTokens;
        const threshold = guard.thresholds.warmLargeContextTokens;
        const budgetDetail =
          maxTokens !== null && maxTokens > 0
            ? `${usedTokens} tokens (${Math.round((usedTokens / maxTokens) * 100)}% of ${maxTokens} window, dynamic threshold ${threshold})`
            : `${usedTokens} tokens (dynamic threshold ${threshold})`;
        return yield* failure(
          "invalid_request",
          `Nothing sent. Changing model or options may invalidate the warm prefix cache and recompute ${budgetDetail}, increasing cost and latency. ` +
            "Omit model and options to continue unchanged, hand off a summary with freshContext: true or delegate_task, or retry with cacheBreakReason explaining why an in-place switch is essential.",
        );
      }
    }
    return resolved.modelSelection;
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const owner = yield* threadManagement
      .findAppOwnedTaskThreadId(taskId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (owner !== null && owner !== scope.thread.threadId) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} belongs to thread ${owner}, not thread ${scope.thread.threadId}. ` +
          "Only the thread that delegated a task can check or cancel it.",
      );
    }
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const computeThreadContextGuard = Effect.fn("OrchestratorMcpService.computeThreadContextGuard")(
    function* (input: {
      readonly thread: Pick<
        OrchestrationV2ThreadProjection["thread"],
        "id" | "projectId" | "activeProviderThreadId" | "providerInstanceId"
      >;
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly runsSliced?: boolean;
      readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
      readonly providerTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
      readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly reloadThread?: boolean;
      readonly newlyCreatedRun?: OrchestrationV2Run;
      readonly nowMs?: number;
    }) {
      const needsFullRuns = input.runs === undefined || input.runsSliced === true;
      const missing: Array<ProjectionRecordField> = [];
      if (needsFullRuns) missing.push("runs");
      if (input.turnItems === undefined) missing.push("turnItems");
      if (input.reloadThread === true || input.providerThreads === undefined)
        missing.push("providerThreads");
      if (input.reloadThread === true || input.providerTurns === undefined)
        missing.push("providerTurns");
      const activePtId = input.reloadThread === true ? null : input.thread.activeProviderThreadId;
      const loaded =
        missing.length === 0
          ? undefined
          : yield* threadManagement
              .getThreadRecords(input.thread.id, missing, {
                ...(missing.includes("turnItems") ? { turnItemTypes: ["compaction"] } : {}),
                ...(activePtId === null
                  ? { latestProviderTurnUsageOnly: true }
                  : {
                      providerThreadIds: [activePtId],
                      providerTurnThreadIds: [activePtId],
                      latestProviderTurnUsageOnly: true,
                    }),
              })
              .pipe(Effect.orElseSucceed(() => undefined));
      if (missing.length > 0 && loaded === undefined) return undefined;
      const effectiveThread =
        input.reloadThread === true ? (loaded?.thread ?? input.thread) : input.thread;
      const baseRuns = needsFullRuns ? (loaded?.runs ?? []) : (input.runs ?? []);
      const runs =
        input.newlyCreatedRun !== undefined &&
        !baseRuns.some((candidate) => candidate.id === input.newlyCreatedRun!.id)
          ? [...baseRuns, input.newlyCreatedRun]
          : baseRuns;
      const providerThreads =
        input.reloadThread === true
          ? (loaded?.providerThreads ?? [])
          : (input.providerThreads ?? loaded?.providerThreads ?? []);
      const providerTurns =
        input.reloadThread === true
          ? (loaded?.providerTurns ?? [])
          : (input.providerTurns ?? loaded?.providerTurns ?? []);
      const compactionItems = input.turnItems ?? loaded?.turnItems ?? [];
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const rolloverSettings =
        settings === undefined
          ? undefined
          : resolveCoordinatorRolloverSettings(settings, effectiveThread.projectId);
      return evaluateThreadContextGuard({
        thread: effectiveThread,
        runs,
        providerThreads,
        providerTurns,
        turnItems: compactionItems,
        ...(rolloverSettings === undefined ? {} : { rolloverSettings }),
        nowMs: input.nowMs ?? (yield* Clock.currentTimeMillis),
      });
    },
  );

  const computeThreadContextSignal = Effect.fn("OrchestratorMcpService.computeThreadContextSignal")(
    function* (
      input: Parameters<typeof computeThreadContextGuard>[0],
    ): Effect.fn.Return<OrchestratorMcpThreadContextSignal | undefined> {
      const evaluated = yield* computeThreadContextGuard(input);
      if (evaluated === undefined) return undefined;
      return shouldSurfaceThreadContextSignal(evaluated.signal) ? evaluated.signal : undefined;
    },
  );
  type TaskRead = "task_status" | "delegate_task" | "t3_thread_read";

  const acknowledgeTask = Effect.fn("OrchestratorMcpService.acknowledgeTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    source: TaskRead,
  ) {
    const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
    const observingRun = ThreadManagementService.latestActiveRun({
      runs: parentProjection.runs.filter(
        (run) => run.providerInstanceId === scope.thread.providerInstanceId,
      ),
    });
    const acknowledge = threadManagement.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: stableCommandId({
        scope,
        requestKey: yield* requestKey(undefined),
        operation:
          source === "t3_thread_read" ? "thread-read-acknowledge" : "task-status-acknowledge",
      }),
      parentThreadId: scope.thread.threadId,
      taskId,
      observedByRunId: observingRun?.id ?? null,
    });
    if (source === "task_status") {
      // Only the transport can tell us that the reply was written.
      if (scope.afterResponseSent === undefined) return;
      return yield* scope.afterResponseSent(
        acknowledge.pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            Effect.logWarning("orchestrator-mcp.task-status.acknowledge-failed", {
              taskId,
              reason: error._tag,
            }),
          ),
        ),
      );
    }
    yield* acknowledge.pipe(
      Effect.mapError((error) =>
        failure(
          "orchestration_error",
          `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
        ),
      ),
    );
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    source?: TaskRead,
    waitTimedOut = false,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (task === undefined || (task.childThreadId === null && task.remoteChild === undefined)) {
      return yield* taskNotFound(scope, taskId);
    }
    const currentHead = task.assignment?.review
      ? yield* loadCallerRecords(scope.thread.threadId, ["runs"]).pipe(
          Effect.flatMap(({ thread }) => reviewHead(thread.worktreePath)),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const reviewInfo = task.assignment?.review
      ? {
          reviewStatus: independentReviewState(task, currentHead),
          ...(currentHead ? { currentHead } : {}),
        }
      : {};
    if (task.childThreadId === null) {
      return {
        ...(yield* readRemoteTask(scope, task, waitTimedOut, source)),
        ...reviewInfo,
      };
    }
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        {
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          omitSettledSubagents: true,
          providerThreadsWithPendingBackgroundTasksOnly: true,
        },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const { childRun, progress, followupRuns, taskResultRun } = delegatedTaskWork(
      childControls,
      task,
    );
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForFollowUp =
      task.result === null &&
      taskWorkState === "result_available" &&
      (taskResultRun?.reportRepairOfRunId !== undefined ||
        (taskResultRun?.outputSchema?.title === "T3 strict report" && !taskResultRun.output) ||
        (yield* threadManagement
          .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
          .pipe(Effect.mapError(threadManagementFailure))));
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      heldForFollowUp ? taskResultRun : undefined,
    );
    const workState =
      task.result !== null ? "result_available" : heldForFollowUp ? "working" : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : workingTaskStatus(runStatus);
    // Fetch assistant transcript records only when deriving an unstored result or a distinct follow-up summary.
    const summaryRun =
      task.result === null && isTerminalTaskStatus(status) ? taskResultRun : undefined;
    const latestSummaryRun =
      canExposeTaskRunResult(terminalRun) &&
      terminalRun.id !== childRun?.id &&
      terminalRun.id !== summaryRun?.id
        ? terminalRun
        : undefined;
    const runsNeedingText = [summaryRun, latestSummaryRun].filter(
      (run): run is OrchestrationV2Run => run !== undefined,
    );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null &&
      taskResultRun !== undefined &&
      runsNeedingText.some((run) => run.id === taskResultRun.id)
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [...new Set([...runsNeedingText, ...reportRuns].map((run) => run.id))];
    const resultRecords =
      resultRunIds.length === 0
        ? { messages: [], turnItems: [] }
        : yield* threadManagement
            .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const resultForRun = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        {
          providerTurns: childControls.providerTurns,
          messages: [...childControls.messages, ...resultRecords.messages],
          turnItems: resultRecords.turnItems,
          runs: run.id === taskResultRun?.id ? reportRuns : [],
        },
        run,
      );
    const derivedSummary = summaryRun === undefined ? undefined : resultForRun(summaryRun);
    const derivedResult = summaryRun === undefined ? task.result : derivedSummary!.text;
    const derivedResultMessageId = task.resultMessageId ?? derivedSummary?.messageId ?? undefined;
    const latestTerminalSummary =
      latestSummaryRun === undefined ? null : resultForRun(latestSummaryRun).text;
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childControls, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const executedModel = runExecutedModel(childControls, executionRun);
    const modelOptions = modelSelection.options ?? [];
    const latestTerminalStatus =
      terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null;
    const distinctLatestTerminalSummary =
      latestTerminalSummary === derivedResult ? null : latestTerminalSummary;
    const distinctLatestTerminalResultContextTransferId =
      latestTerminalResultContextTransferId === resultContextTransferId
        ? null
        : latestTerminalResultContextTransferId;
    const pendingApproval =
      isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
        ? null
        : pendingTaskApproval(childControls, task.id, childRun);
    const contextSignal = yield* computeThreadContextSignal({
      thread: childControls.thread,
      runs: childControls.runs,
      providerThreads: childControls.providerThreads,
      providerTurns: childControls.providerTurns,
    });
    const result = {
      taskId: task.id,
      childThreadId: task.childThreadId,
      ...(task.assignment ? { assignment: task.assignment } : {}),
      ...reviewInfo,
      ...(task.report !== undefined
        ? { output: task.report }
        : executionRun?.output
          ? { output: executionRun.output.value }
          : {}),
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      ...(childRun === undefined ? {} : { childRunId: childRun.id }),
      status,
      workState,
      hasPendingChildRuns: hasPendingChildRuns(childControls, childRun),
      providerInstanceId: modelSelection.instanceId,
      ...(modelSelection.model === null ? {} : { model: modelSelection.model }),
      ...(executedModel === null ? {} : { executedModel }),
      ...(modelOptions.length === 0 ? {} : { options: modelOptions }),
      ...(derivedResult === null ? {} : { summary: derivedResult }),
      ...(derivedResultMessageId === undefined ? {} : { resultMessageId: derivedResultMessageId }),
      ...(resultContextTransferId === null ? {} : { resultContextTransferId }),
      ...(terminalRun === undefined ? {} : { latestTerminalRunId: terminalRun.id }),
      ...(latestTerminalStatus === null ? {} : { latestTerminalStatus }),
      ...(distinctLatestTerminalSummary === null
        ? {}
        : { latestTerminalSummary: distinctLatestTerminalSummary }),
      ...(distinctLatestTerminalResultContextTransferId === null
        ? {}
        : { latestTerminalResultContextTransferId: distinctLatestTerminalResultContextTransferId }),
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      ...(pendingApproval === null ? {} : { pendingApproval }),
      waitTimedOut,
      ...(task.isolationFallback === undefined
        ? {}
        : { isolationFallback: task.isolationFallback }),
      ...(contextSignal === undefined ? {} : { contextSignal }),
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) ||
      task.completionDelivery?.state === "disposed" ||
      (isQuietFollowup(task, childControls.thread) && !followupWakesParent(childControls, task))
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (
      source !== undefined &&
      isTerminalTaskStatus(status) &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      yield* acknowledgeTask(scope, taskId, source);
    }
    if (resultRunIds.length > 0) observe?.("taskResultLookup", resultRecords.turnItems);
    return response;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = threadManagement
      .dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: wakePolicyRequestKey,
          operation: "delegate-task-wake-policy",
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome:
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? "previously_rejected"
                : "dispatch_failed",
            error,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome: "defect",
            cause,
          }),
        ),
      );
    const delivered = (waited: Option.Option<OrchestratorMcpDelegateTaskResult>) =>
      Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
    // The finalizer runs uninterruptibly, and only the wait and the fallback read are
    // restored, so a cancel just before or after the wait still upgrades without the read
    // acknowledging a result the caller never receives.
    const waited = yield* restore(waitForTask(scope, taskId, timeoutMs)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(readTask(scope, taskId, "delegate_task", Option.isNone(waited)));
  });

  /**
   * A task that runs in a linked environment, answered from its row here:
   * the follower records its result once its thread there ends.
   */
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    source: TaskRead | undefined,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const liveRemoteSnapshot =
      task.result === null
        ? remoteDelegation.runSnapshot !== undefined
          ? yield* remoteDelegation.runSnapshot(scope, task)
          : {
              status: yield* remoteDelegation.runStatus(scope, task),
              contextSignal: undefined,
            }
        : undefined;
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? workingTaskStatus(
            liveRemoteSnapshot?.status ?? (task.status === "pending" ? "queued" : "running"),
          )
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const remoteContextSignal = task.contextSignal ?? liveRemoteSnapshot?.contextSignal;
    const terminal = isTerminalTaskStatus(status);
    if (
      source !== undefined &&
      terminal &&
      task.completionDelivery?.state !== "acknowledged" &&
      (task.completionDelivery?.state !== "disposed" || task.completionDelivery.sharedRemoteResult)
    ) {
      yield* acknowledgeTask(scope, task.id, source);
    }
    const next = openQuestionsText([task]).trimEnd();
    const modelOptions = task.modelSelection?.options ?? [];
    const result = {
      taskId: task.id,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      ...(task.model === null ? {} : { model: task.model }),
      ...(task.assignment ? { assignment: task.assignment } : {}),
      ...(task.executedModel == null ? {} : { executedModel: task.executedModel }),
      ...(modelOptions.length === 0 ? {} : { options: modelOptions }),
      ...(task.result === null ? {} : { summary: task.result }),
      ...(task.resultMessageId === undefined ? {} : { resultMessageId: task.resultMessageId }),
      ...(task.report === undefined ? {} : { output: task.report }),
      ...(terminal
        ? {
            latestTerminalStatus: status as NonNullable<
              OrchestratorMcpDelegateTaskResult["latestTerminalStatus"]
            >,
          }
        : {}),
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      waitTimedOut,
      ...(remoteContextSignal === undefined ? {} : { contextSignal: remoteContextSignal }),
      ...(next === "" ? {} : { next }),
    } satisfies OrchestratorMcpDelegateTaskResult;
    return endsTaskWait(result) || task.completionDelivery?.state === "disposed"
      ? result
      : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId, "delegate_task");
      if (endsTaskWait(initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.childThreadId ?? null;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => readTask(scope, taskId, "delegate_task")),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return {
      type: "worktree" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
      startFromOrigin: true,
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    },
  );

  const requireScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
  });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* requireScheduledTaskWithinLimits(task, limits);
    return task;
  });

  const prepareRemoteSend: OrchestratorMcpService["Service"]["prepareRemoteSend"] = Effect.fn(
    "OrchestratorMcpService.prepareRemoteSend",
  )(function* (scope, input, environmentId) {
    if (input.peerEnvelope !== undefined)
      return yield* failure("invalid_request", "Only the server can assemble a peer envelope.");
    const { parent } = yield* loadCaller(scope, []);
    const envelope = yield* envelopes.prepare(
      scope,
      input,
      { environmentId },
      parent?.thread.projectId,
      undefined,
      {
        checkRemoteProject: (s, envId, tid) =>
          remoteDelegation.checkProject(s, envId, tid, { wakeIfUnreachable: true }),
      },
    );
    return {
      threadId: input.threadId,
      clientRequestId: input.clientRequestId,
      message: envelope.text,
      mode: input.mode,
      providerInstanceId: input.providerInstanceId,
      model: input.model,
      tier: input.tier,
      options: input.options,
      cacheBreakReason: input.cacheBreakReason,
      freshContext: input.freshContext,
      outputSchema: envelope.outputSchema,
      peerEnvelope: envelope.peerEnvelope,
    };
  });
  return OrchestratorMcpService.of({
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(scope, parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3 thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      let modelSelection = parent?.thread.modelSelection;
      if (modelSelection === undefined) {
        modelSelection = yield* projectDefaultModelSelection(project);
        if (isAgentCaller(scope)) {
          modelSelection = agentStartedSelection(
            modelSelection,
            yield* providerRegistry.getProviders,
            project.workspaceRoot,
          );
        }
      }
      const derivedTitle = promptTitle(input.prompt);
      const title =
        firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      // Scope the idempotency key by provider session so two callers
      // reusing the same clientRequestId cannot collide on one task row.
      const commandId =
        input.clientRequestId === undefined
          ? undefined
          : stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "schedule-task",
            });
      const createdFrom = callerThread(scope);
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        ...(commandId === undefined ? {} : { commandId }),
      };
      // A replayed key rewrites the task it created, which its user may since have raised or
      // rebound: that is an edit of the task as it now stands.
      if (commandId !== undefined) {
        const replayedId = ScheduledTaskService.scheduledTaskIdForCommand(commandId);
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
            ),
          );
        const replayed = tasks.find((candidate) => candidate.id === replayedId);
        if (replayed !== undefined) yield* requireScheduledTaskWithinLimits(replayed, limits);
      }
      const { task } = yield* scheduledTasks
        .upsert(upsertInput)
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => {
              const summary = scheduledTaskSummary(task, false);
              if (input.scheduledTaskId !== undefined) return summary;
              const { prompt: _prompt, ...row } = summary;
              return row;
            }),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3 thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          title: firstLineTitle(input.title) ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          // Omitted keeps the stored mode, which may be one only Settings offers.
          ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
          modelSelection: existing.modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      if (
        input.fields !== undefined &&
        (input.value !== undefined || input.delivery === "secretRef")
      ) {
        return yield* failure(
          "invalid_request",
          '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
        );
      }
      const delivery = input.fields === undefined ? input.delivery : "file";
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file, note: SECRET_FILE_NOTE };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = (secretStatus: "pending" | "cancelled") =>
        threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(delivery === "file" ? { delivery: "file" as const } : {}),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      // Only this call can hand the agent its ref, so the card must not
      // outlive it: a timeout, a failed wait or an aborted call closes it as
      // cancelled.
      const closeCard = record("cancelled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a secret request card", { error: error.message }),
        ),
      );

      const answered = yield* Effect.acquireUseRelease(
        record("pending"),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(threadId, ["runs", "turnItems"], {
                  runIds: [runId],
                  turnItemTypes: ["secret_request"],
                  messageRoles: [],
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to read the secret request: ${errorMessage(error)}`,
                    ),
                  ),
                );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                if (item.secretStatus !== "cancelled") {
                  return { kind: "answered" as const, status: item.secretStatus };
                }
                return current !== undefined &&
                  !ThreadManagementService.isTerminalRunStatus(current.status) &&
                  current.rootNodeId === nodeId
                  ? { kind: "cancelled_in_run" as const }
                  : { kind: "cancelled" as const };
              }
              if (
                current === undefined ||
                ThreadManagementService.isTerminalRunStatus(current.status)
              ) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              // A steering restart replaced the run's root, so this request belonged to
              // the superseded attempt: its card can never be answered into that attempt,
              // and the call must stop blocking the agent's turn.
              if (current.rootNodeId !== nodeId) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
            }
          }).pipe(
            Effect.timeoutOption(
              Duration.millis(
                Math.min(
                  input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                  MAX_SECRET_REQUEST_TIMEOUT_MS,
                ),
              ),
            ),
          ),
        (_, exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard),
      );
      if (Option.isSome(answered) && answered.value.kind === "cancelled_in_run") {
        // Let fast steers reach the provider before returning cancelled; bounded so adapters
        // whose steer waits on tool return (ACP, Cursor) never stall.
        yield* threadManagement
          .awaitActiveSteerDelivery(threadId)
          .pipe(Effect.timeoutOption(Duration.millis(SECRET_REQUEST_STEER_DELIVERY_WAIT_MS)));
      }
      const status = Option.isSome(answered)
        ? answered.value.kind === "answered"
          ? answered.value.status
          : ("cancelled" as const)
        : yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" &&
                  (item.secretStatus === "saved" || item.secretStatus === "declined")
                  ? item.secretStatus
                  : ("timed_out" as const);
              }),
              Effect.orElseSucceed(() => "timed_out" as const),
            );
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved, note: SECRET_FILE_NOTE };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const enabledForCaller = (provider: ServerProvider) =>
        parent === undefined ||
        resolveProjectProviderInstanceEnabled(
          settings,
          parent.thread.projectId,
          provider.instanceId,
        );
      const providerInstances = yield* Effect.serviceOption(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
      );
      if (input.refresh === true) {
        yield* providerRegistry.invalidateModelCaches({ cwd, fresh: true });
        yield* providerRegistry.refresh();
        if (Option.isSome(providerInstances)) {
          const refreshedProviders = yield* loadProviders;
          const instances = yield* providerInstances.value.listInstances;
          yield* Effect.forEach(
            instances.filter(
              (instance) =>
                instance.refreshModels !== undefined &&
                refreshedProviders.some(
                  (provider) =>
                    provider.instanceId === instance.instanceId &&
                    provider.enabled &&
                    provider.installed,
                ),
            ),
            (instance) =>
              (instance.refreshModels?.() ?? Effect.void).pipe(
                Effect.ignore({ log: true }),
                Effect.andThen(providerRegistry.refreshInstance(instance.instanceId)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }
      }
      const cachedProviders = yield* loadProviders;
      // Periodic health checks need a client lease, so a headless or peer-driven host re-probes here.
      const unhealthy =
        input.refresh === true
          ? []
          : cachedProviders.filter(
              (provider) =>
                provider.enabled &&
                provider.installed &&
                (provider.status === "error" || provider.auth.status === "unauthenticated") &&
                enabledForCaller(provider) &&
                orchestrationCapableInstanceIds.has(provider.instanceId),
            );
      yield* Effect.forEach(
        unhealthy,
        (provider) => providerRegistry.refreshInstance(provider.instanceId),
        { concurrency: "unbounded", discard: true },
      );
      const machineProviders = unhealthy.length > 0 ? yield* loadProviders : cachedProviders;
      const toScan =
        cwd === undefined
          ? []
          : machineProviders.filter(
              (provider) =>
                provider.enabled &&
                (input.refresh === true ||
                  !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)),
            );
      if (cwd !== undefined && toScan.length > 0) {
        if (input.refresh === true) {
          // `fresh: true` drops sibling snapshots for `cwd`; run it once first so concurrent scans don't drop each other.
          const [first, ...rest] = toScan;
          if (first !== undefined) {
            yield* scanWorkspace(first.instanceId, cwd, { fresh: true });
          }
          if (rest.length > 0) {
            yield* Effect.forEach(rest, (provider) => scanWorkspace(provider.instanceId, cwd), {
              concurrency: "unbounded",
              discard: true,
            });
          }
        } else {
          yield* Effect.forEach(
            toScan,
            (provider) => scanWorkspace(provider.instanceId, cwd, { modelsOnly: true }),
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        }
      }
      const providers = withWorkspaceModels(
        toScan.length > 0 ? yield* loadProviders : machineProviders,
        cwd,
      );
      const inherited = parent?.thread.modelSelection;
      const effectiveSettings =
        parent === undefined
          ? settings
          : resolveProjectSettings(settings, parent.thread.projectId).settings;
      const defaultDelegate = effectiveSettings.defaultDelegateModelSelection;
      const defaultDelegateEnv = effectiveSettings.defaultDelegateEnvironment;
      const remoteDefaultEnvId =
        defaultDelegateEnv === null
          ? undefined
          : PeerForwarding.remoteTarget(scope, defaultDelegateEnv.environmentId);
      const defaultDelegateProvider =
        defaultDelegate === null
          ? undefined
          : providers.find((provider) => provider.instanceId === defaultDelegate.instanceId);
      const defaultDelegateDescriptors =
        defaultDelegate === null || defaultDelegateProvider === undefined
          ? undefined
          : advertisedModel(defaultDelegateProvider, defaultDelegate.model)?.capabilities
              ?.optionDescriptors;
      const hostDescriptor = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getDescriptor.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      let defaultDelegateTarget: OrchestratorMcpCapabilitiesResult["defaultDelegateTarget"] = null;
      let defaultEnvSeed:
        | { readonly environmentId: EnvironmentId; readonly label: string }
        | undefined;
      if (defaultDelegate !== null || defaultDelegateEnv !== null) {
        const envCheck =
          remoteDefaultEnvId === undefined
            ? null
            : yield* remoteDelegation.checkEnvironment(remoteDefaultEnvId);
        if (remoteDefaultEnvId !== undefined) {
          defaultEnvSeed = {
            environmentId: remoteDefaultEnvId,
            label: envCheck?.label ?? remoteDefaultEnvId,
          };
        }
        const options =
          defaultDelegate === null
            ? []
            : remoteDefaultEnvId === undefined
              ? (knownOptions(defaultDelegate.options, defaultDelegateDescriptors) ?? [])
              : [...(defaultDelegate.options ?? [])];
        defaultDelegateTarget = {
          providerInstanceId: defaultDelegate?.instanceId ?? null,
          model: defaultDelegate?.model ?? null,
          options,
          environmentId: remoteDefaultEnvId ?? null,
          ...(envCheck === null ? {} : { environmentLabel: envCheck.label }),
          environmentReachable: envCheck === null ? true : envCheck.reachable,
          ...(remoteDefaultEnvId !== undefined && defaultDelegateEnv?.projectId !== undefined
            ? { projectId: defaultDelegateEnv.projectId }
            : {}),
        };
      }
      const issuedEnvCodes =
        hostDescriptor !== undefined || defaultEnvSeed !== undefined
          ? yield* issueEnvironmentCodes(
              sql,
              hostDescriptor,
              defaultEnvSeed === undefined ? undefined : [defaultEnvSeed],
            ).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const environmentIdentity =
        hostDescriptor === undefined
          ? undefined
          : (() => {
              const shortCode =
                issuedEnvCodes?.get(hostDescriptor.environmentId)?.shortCode ??
                envCode(hostDescriptor.environmentId).slice(0, 6);
              return {
                environmentId: hostDescriptor.environmentId,
                label: hostDescriptor.label,
                shortCode,
                link: shortEnvLink(shortCode),
                platform: hostDescriptor.platform,
              };
            })();
      if (defaultDelegateTarget !== null && remoteDefaultEnvId !== undefined) {
        const remoteShortCode =
          issuedEnvCodes?.get(remoteDefaultEnvId)?.shortCode ??
          envCode(remoteDefaultEnvId).slice(0, 6);
        defaultDelegateTarget = {
          ...defaultDelegateTarget,
          environmentShortCode: remoteShortCode,
          environmentLink: shortEnvLink(remoteShortCode),
        };
      }
      const callerSettings = resolveProjectSettings(
        settings,
        parent?.thread.projectId ?? null,
      ).settings;
      const searchTerms = foldSearchText(input.search ?? "")
        .split(/\s+/)
        .filter(Boolean);
      const inspectedWorkspace =
        parent === undefined
          ? null
          : yield* threadLaunch.inspectProjectWorkspace(parent.thread.projectId);
      const workspace: OrchestratorMcpWorkspaceCapability | undefined =
        inspectedWorkspace === null
          ? undefined
          : {
              vcs: inspectedWorkspace.vcs,
              worktreeSupported: inspectedWorkspace.worktreeSupported,
              folders: inspectedWorkspace.folders.map((folder) => ({
                path: folder.path,
                name: folder.name,
                role: folder.role,
                vcs: folder.vcs,
                worktreeSupported: folder.worktreeSupported,
              })),
            };
      return {
        ...(environmentIdentity === undefined ? {} : { environment: environmentIdentity }),
        ...(scope.thread?.coordinator && parent
          ? {
              mcpServers: resolveAgentTools(settings, parent.thread.projectId).servers.map(
                (s) => s.name,
              ),
            }
          : {}),
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions:
          knownOptions(
            inherited?.options,
            providers
              .find((provider) => provider.instanceId === inherited?.instanceId)
              ?.models.find((model) => model.slug === inherited?.model)?.capabilities
              ?.optionDescriptors,
          ) ?? [],
        defaultDelegateTarget,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(workspace === undefined ? {} : { workspace }),
        ...(effectiveSettings.modelTiers.enabled
          ? {
              modelTiers: {
                enabled: true,
                version: effectiveSettings.modelTiers.version,
                tiers: [...listConfiguredModelTiers(effectiveSettings.modelTiers)],
              },
            }
          : {}),
        providers: providers.map((provider) => {
          // Snapshots list instances any project enables; delegate_task checks the caller's project.
          const constraints = providerConstraints(
            enabledForCaller(provider) ? provider : { ...provider, enabled: false },
            orchestrationCapableInstanceIds.has(provider.instanceId),
          );
          const isFavorite = (model: ServerProviderModel) =>
            (settings.favorites ?? []).some(
              (favorite) =>
                favorite.provider === provider.instanceId &&
                resolveModelFavoriteSlug([provider], favorite) === model.slug,
            );
          const { listed, omitted } = listCapabilityModels({
            provider,
            preferences: settings.providerModelPreferences?.[provider.instanceId],
            searchTerms,
            isPinned: (model) =>
              model.isCustom ||
              (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
              (defaultDelegate?.instanceId === provider.instanceId &&
                defaultDelegate.model === model.slug) ||
              isFavorite(model),
          });
          return {
            providerInstanceId: provider.instanceId,
            driverKind: provider.driver,
            displayName: provider.displayName ?? null,
            models: listed.map((model) => {
              const options = model.capabilities?.optionDescriptors ?? [];
              // The tier a child gets when its target names none, as resolveTarget picks it.
              const childOptions =
                inherited !== undefined && selectsModel(inherited, provider, model.slug)
                  ? inherited.options
                  : isAgentCaller(scope)
                    ? withoutUnrequestedFastTier(
                        savedModelOptions(callerSettings, provider, model.slug),
                        options,
                      )
                    : undefined;
              const serviceTier = childOptions?.find(
                ({ id }) => id === STANDARD_SERVICE_TIER.id,
              )?.value;
              return {
                id: model.slug,
                ...(model.name.toLowerCase() === model.slug.toLowerCase()
                  ? {}
                  : { label: model.name }),
                ...(options.length === 0
                  ? {}
                  : {
                      options: options.map((option) => capabilityModelOption(option, serviceTier)),
                    }),
                ...(isFavorite(model) ? { favorite: true as const } : {}),
              };
            }),
            ...(omitted === 0 ? {} : { omittedModels: omitted }),
            ...(provider.supportedRuntimeModes === undefined ||
            provider.supportedRuntimeModes.length === 0
              ? {}
              : { runtimeModes: [...provider.supportedRuntimeModes] }),
            canRunChildTask: constraints.length === 0,
            canRunCrossProviderChildTask: constraints.length === 0,
            constraints: [...constraints],
          };
        }),
        features: {
          appOwnedSubagents: true,
          maxDelegationDepth: 2,
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: true,
          threadManagement: true,
          incrementalThreadRead: true,
          scheduledTasks: true,
          maxBatchThreads: 20,
        },
      };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      const title = firstLineTitle(input.title);
      const hasExplicitEnvironment = input.target?.environmentId !== undefined;
      const explicitRemoteEnvId = hasExplicitEnvironment
        ? PeerForwarding.remoteTarget(callerScope, input.target?.environmentId)
        : undefined;
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
      yield* guardDelegation(parent.thread, scope.thread.coordinator === true, input);
      const nested = isTopicCoordinator(parent.thread);
      const review = nested && input.role === "review";
      if (input.topic || review) input = { ...input, isolation: "worktree" };
      if (input.mcpServers?.length && !scope.thread.coordinator)
        return yield* failure("invalid_request", "Only a Coordinator may request mcpServers.");
      // Replay an already accepted remote delegation before checking reachability or falling back locally.
      if (input.clientRequestId !== undefined) {
        const remoteCommandId = stableCommandId({
          scope,
          requestKey: input.clientRequestId,
          operation: "remote-delegate",
        });
        if (yield* threadManagement.hasReceipt(remoteCommandId)) {
          const remoteTaskId = IdAllocator.derive.delegatedTaskNode({
            commandId: remoteCommandId,
          });
          const legacyRemoteTaskId = IdAllocator.deriveLegacyDelegatedTaskNode({
            commandId: remoteCommandId,
          });
          const candidateTaskIds =
            legacyRemoteTaskId === remoteTaskId
              ? [remoteTaskId]
              : [remoteTaskId, legacyRemoteTaskId];
          const existingRemoteTask = (yield* loadTasks(
            scope.thread.threadId,
            candidateTaskIds,
          )).find(
            (task) =>
              (task.id === remoteTaskId || task.id === legacyRemoteTaskId) &&
              task.origin === "app_owned" &&
              task.threadId === scope.thread.threadId &&
              task.remoteChild !== undefined,
          );
          if (existingRemoteTask !== undefined) {
            return yield* input.mode === "wait"
              ? awaitTask(scope, existingRemoteTask.id, existingRemoteTask.id, input.timeoutMs)
              : readTask(scope, existingRemoteTask.id, "delegate_task");
          }
        }
      }
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const effectiveSettings = resolveProjectSettings(settings, parent.thread.projectId).settings;
      const defaultDelegateEnv = effectiveSettings.defaultDelegateEnvironment;
      const defaultRemoteEnvId =
        !nested && !hasExplicitEnvironment && defaultDelegateEnv !== null
          ? PeerForwarding.remoteTarget(callerScope, defaultDelegateEnv.environmentId)
          : undefined;

      const requestedRemoteTier = input.target?.tier ?? input.tier;
      const remotePolicyVersion =
        input.target?.policyVersion ??
        (effectiveSettings.modelTiers.enabled &&
        input.target?.model === undefined &&
        requestedRemoteTier !== undefined
          ? effectiveSettings.modelTiers.version
          : undefined);

      if (explicitRemoteEnvId !== undefined) {
        const effectiveProjectId =
          input.target?.projectId ??
          (defaultDelegateEnv !== null && explicitRemoteEnvId === defaultDelegateEnv.environmentId
            ? defaultDelegateEnv.projectId
            : undefined);
        // The task's child runs as an ordinary thread there; this thread keeps the task.
        const { taskId, warning: remoteWarning } = yield* remoteDelegation.delegate(scope, {
          ...input,
          ...(review
            ? { reviewCommit: yield* resolveReviewCommit(parent.thread.worktreePath) }
            : {}),
          ...(title === undefined ? {} : { title }),
          target: {
            ...input.target,
            environmentId: explicitRemoteEnvId,
            ...(effectiveProjectId === undefined ? {} : { projectId: effectiveProjectId }),
            ...(requestedRemoteTier === undefined ? {} : { tier: requestedRemoteTier }),
            ...(remotePolicyVersion === undefined ? {} : { policyVersion: remotePolicyVersion }),
          },
          defaultModelSelection: effectiveSettings.defaultDelegateModelSelection,
        });
        const taskResult = yield* input.mode === "wait"
          ? awaitTask(scope, taskId, taskId, input.timeoutMs)
          : readTask(scope, taskId, "delegate_task");
        return remoteWarning === undefined ? taskResult : { ...taskResult, warning: remoteWarning };
      }

      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({
        scope,
        requestKey: key,
        operation: "delegate-task",
      });
      const isRetryOfAcceptedDelegation = yield* threadManagement.hasReceipt(commandId);
      if (isRetryOfAcceptedDelegation && (nested || input.topic)) {
        const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
        return yield* input.mode === "wait"
          ? awaitTask(scope, taskId, taskId, input.timeoutMs)
          : readTask(scope, taskId, "delegate_task");
      }
      const callerIsFenced =
        parent.thread.linkOrigin !== undefined && linkOriginIsFenced(parent.thread.linkOrigin);

      let environmentFallbackWarning: string | undefined;
      if (defaultRemoteEnvId !== undefined && !isRetryOfAcceptedDelegation && !callerIsFenced) {
        if (input.isolation === "worktree") {
          environmentFallbackWarning = `Default delegate environment ${defaultRemoteEnvId} does not support worktree isolation; fell back to local execution.`;
        } else {
          const reachability = yield* remoteDelegation
            .ensureReachable(defaultRemoteEnvId)
            .pipe(Effect.result);
          if (Result.isFailure(reachability)) {
            environmentFallbackWarning = `Default delegate environment ${defaultRemoteEnvId} is unavailable (${reachability.failure.message}); fell back to local execution.`;
            yield* Effect.logWarning(
              "orchestrator-mcp.delegate-task.default-environment-fallback",
              {
                defaultEnvironmentId: defaultRemoteEnvId,
                code: reachability.failure.code,
              },
            );
          } else {
            const effectiveProjectId = input.target?.projectId ?? defaultDelegateEnv?.projectId;
            const { taskId, warning: remoteWarning } = yield* remoteDelegation.delegate(scope, {
              ...input,
              ...(title === undefined ? {} : { title }),
              target: {
                ...input.target,
                environmentId: defaultRemoteEnvId,
                ...(effectiveProjectId === undefined ? {} : { projectId: effectiveProjectId }),
                ...(requestedRemoteTier === undefined ? {} : { tier: requestedRemoteTier }),
                ...(remotePolicyVersion === undefined
                  ? {}
                  : { policyVersion: remotePolicyVersion }),
              },
              defaultModelSelection: effectiveSettings.defaultDelegateModelSelection,
              alreadyReachable: true,
            });
            const taskResult = yield* input.mode === "wait"
              ? awaitTask(scope, taskId, taskId, input.timeoutMs)
              : readTask(scope, taskId, "delegate_task");
            return remoteWarning === undefined
              ? taskResult
              : { ...taskResult, warning: remoteWarning };
          }
        }
      }

      if (!isRetryOfAcceptedDelegation) {
        const problem = workerServerProblem(effectiveSettings, input.mcpServers);
        if (problem) return yield* problem;
      }
      if (
        input.target?.projectId !== undefined &&
        input.target.projectId !== parent.thread.projectId
      ) {
        return yield* failure(
          "invalid_request",
          "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
        );
      }
      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Delegated tasks require an active run owned by this MCP provider session.",
        );
      }
      const providers = yield* loadProviders;
      const {
        target,
        warning: targetWarning,
        modelTierRoute,
      } = yield* resolveDelegateTarget({
        parent,
        target: input.target,
        tier: input.tier,
        providers,
        cwd: yield* parentWorkspaceCwd(parent),
        skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
        skipAgentModeRefusal: isRetryOfAcceptedDelegation,
        skipAdvertisedModelCheck: isRetryOfAcceptedDelegation,
      });
      const targetProvider = providers.find(
        (p) => p.instanceId === target.modelSelection.instanceId,
      );
      if (
        (nested || input.topic) &&
        (!targetProvider || !supportsDelegationLock(targetProvider.driver))
      ) {
        return yield* failure(
          "provider_unavailable",
          "This provider cannot enforce the L2 subagent limit. Select Codex, Claude Agent or Antigravity.",
        );
      }
      if (
        review &&
        (targetWarning ||
          !independentModels(parent.thread.modelSelection, target.modelSelection) ||
          !targetProvider ||
          !advertisedModel(targetProvider, target.modelSelection.model))
      ) {
        return yield* failure(
          "model_unavailable",
          "Independent review requires an available, explicitly selected model from a different family and provider. No fallback is allowed.",
        );
      }
      const binding = review
        ? {
            commitSha: yield* resolveReviewCommit(parent.thread.worktreePath),
            implementer: parent.thread.modelSelection,
            reviewer: target.modelSelection,
          }
        : undefined;
      const assignment = childAssignment(
        parent.thread,
        scope.environmentId,
        input.topic === true,
        binding,
      );
      const combinedWarning =
        [environmentFallbackWarning, targetWarning].filter(Boolean).join(" ") || undefined;
      const runtimeMode = yield* resolveRuntimeMode(
        parent.thread.runtimeMode,
        input.runtimeMode,
        target,
      );
      const interactionMode = yield* resolveInteractionMode(
        parent.thread.interactionMode,
        input.interactionMode,
      );
      let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
      let isolationFallback: OrchestratorMcpIsolationFallback | undefined;
      const childRepositories = Effect.fn("OrchestratorMcpService.childRepositories")(function* () {
        const repositories = yield* threadLaunch
          .childWorktreeRepositories({
            projectId: parent.thread.projectId,
            parentWorktreePath: parent.thread.worktreePath,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "invalid_request",
                `${error.detail} Use isolation "shared" to work in the parent's folder.`,
              ),
            ),
          );
        if (repositories === undefined) return {};
        // At the project root these are every repository, picked because the agent cannot name
        // them; a parent's task folder holds ones someone chose.
        return parent.thread.worktreePath === null
          ? { repositories, discoveredOptional: true }
          : { repositories };
      });
      if (binding && !isRetryOfAcceptedDelegation) {
        workspaceStrategy = {
          type: "worktree",
          baseRef: binding.commitSha,
          startFromOrigin: false,
        };
        yield* threadLaunch
          .checkWorktreeBase({ projectId: parent.thread.projectId, workspaceStrategy })
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                "The review checkout cannot resolve the topic commit. No review was started.",
              ),
            ),
          );
      } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
        const project = yield* requireProject(parent.thread.projectId);
        const inspectedWorkspace = yield* threadLaunch.inspectProjectWorkspace(
          parent.thread.projectId,
        );
        const folders = inspectedWorkspace?.folders ?? [];
        const rootFolder = folders.find((folder) => folder.role === "root");
        const trackedGitFolders = folders.filter(
          (folder) => folder.role === "tracked" && folder.vcs === "git",
        );
        const trackedUnusableGitFolders = folders.filter(
          (folder) => folder.role === "tracked" && folder.vcsUnusable === true,
        );

        const resolveDirectWorktree = Effect.fn("OrchestratorMcpService.resolveDirectWorktree")(
          function* (targetRepoRoot: string, isRootRepo: boolean) {
            if (isRootRepo) {
              const base = yield* gitDriver
                .resolveCommit({
                  cwd: parent.thread.worktreePath ?? project.workspaceRoot,
                  revision: "HEAD",
                })
                .pipe(
                  Effect.mapError(() =>
                    failure("invalid_request", "Unable to resolve the parent checkout commit."),
                  ),
                );
              // Launch preparation creates the worktree from the project root, so a
              // parent checkout in another repository (such as a Git folder inside
              // Scratch) would hand it a commit it cannot find.
              if (parent.thread.worktreePath !== null) {
                yield* gitDriver
                  .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                  .pipe(
                    Effect.mapError(() =>
                      failure(
                        "invalid_request",
                        `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                      ),
                    ),
                  );
              }
              // Other repositories in the project can only match a branch name, so name the
              // parent's branch when it still points at the parent's commit.
              const branch = parent.thread.branch;
              const branchAtBase =
                branch !== null &&
                (yield* gitDriver
                  .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
                  .pipe(
                    Effect.map((resolved) => resolved.commitSha === base.commitSha),
                    Effect.orElseSucceed(() => false),
                  ));
              return {
                type: "worktree" as const,
                baseRef: branchAtBase ? branch : base.commitSha,
                startFromOrigin: false,
                // Past its cap the launch's default selection takes no nested repository. A parent in a
                // worktree keeps the launch default: its saved selection may name untracked folders.
                ...(parent.thread.worktreePath === null ? yield* childRepositories() : {}),
              } satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
            }
            // Creating a worktree directly in a tracked Git repository folder (including cross-drive).
            const parentCommitInRepo =
              parent.thread.worktreePath === null
                ? null
                : yield* gitDriver
                    .resolveCommit({ cwd: parent.thread.worktreePath, revision: "HEAD" })
                    .pipe(
                      Effect.tap((parentHead) =>
                        gitDriver.resolveCommit({
                          cwd: targetRepoRoot,
                          revision: parentHead.commitSha,
                        }),
                      ),
                      Effect.orElseSucceed(() => null),
                    );
            const base =
              parentCommitInRepo ??
              (yield* gitDriver
                .resolveCommit({ cwd: targetRepoRoot, revision: "HEAD" })
                .pipe(
                  Effect.mapError(() =>
                    failure(
                      "invalid_request",
                      `Unable to resolve the HEAD commit in repository "${targetRepoRoot}".`,
                    ),
                  ),
                ));
            const branch = parent.thread.branch;
            const branchAtBase =
              branch !== null &&
              (yield* gitDriver
                .resolveCommit({ cwd: targetRepoRoot, revision: `refs/heads/${branch}` })
                .pipe(
                  Effect.map((resolved) => resolved.commitSha === base.commitSha),
                  Effect.orElseSucceed(() => false),
                ));
            return {
              type: "worktree" as const,
              baseRef: branchAtBase ? branch : base.commitSha,
              startFromOrigin: false,
              repositoryRoot: targetRepoRoot,
            } satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
          },
        );

        if (input.workspaceFolder !== undefined) {
          const requestedFolder = input.workspaceFolder;
          const requestedNormalized = normalizeProjectPathForComparison(requestedFolder);
          const candidateFolders =
            folders.length > 0
              ? folders
              : [
                  {
                    path: project.workspaceRoot,
                    name: project.title,
                    role: "root" as const,
                    vcs: null,
                    worktreeSupported: false,
                  },
                ];
          const pathMatch = candidateFolders.find(
            (folder) => normalizeProjectPathForComparison(folder.path) === requestedNormalized,
          );
          const exactNameMatches =
            pathMatch !== undefined
              ? [pathMatch]
              : candidateFolders.filter((folder) => folder.name === requestedFolder);
          const ciNameMatches =
            exactNameMatches.length > 0
              ? exactNameMatches
              : candidateFolders.filter(
                  (folder) => folder.name.toLowerCase() === requestedFolder.toLowerCase(),
                );
          if (ciNameMatches.length === 0) {
            const available = candidateFolders
              .map((folder) => `${folder.name} (${folder.path})`)
              .join(", ");
            return yield* failure(
              "invalid_request",
              `Workspace folder "${requestedFolder}" was not found in project "${project.title}". Available folders: ${available}.`,
            );
          }
          if (ciNameMatches.length > 1) {
            const matches = ciNameMatches.map((folder) => folder.path).join(", ");
            return yield* failure(
              "invalid_request",
              `Workspace folder "${requestedFolder}" matches multiple folders (${matches}). Pass the full folder path.`,
            );
          }
          const selected = ciNameMatches[0]!;
          if (selected.vcsUnusable === true) {
            // Real Git error (corrupt/unreadable repository): do not swallow into fallback.
            workspaceStrategy = yield* resolveDirectWorktree(
              selected.path,
              selected.role === "root",
            );
          } else if (selected.vcs === "git") {
            workspaceStrategy = yield* resolveDirectWorktree(
              selected.path,
              selected.role === "root",
            );
          } else {
            const allGitFolders = candidateFolders.filter((folder) => folder.vcs === "git");
            isolationFallback = {
              requested: "worktree",
              applied: "shared",
              reason: `Workspace folder "${selected.path}" is not a Git repository (no VCS driver resolved). Running in shared mode; ask the user whether to initialize a Git repository or choose a Git folder.`,
              suggestion:
                allGitFolders.length > 0 ? "specify-workspace-folder" : "ask-user-init-git",
              ...(allGitFolders.length > 0
                ? {
                    candidates: allGitFolders.map((folder) => ({
                      name: folder.name,
                      path: folder.path,
                    })),
                  }
                : {}),
            };
          }
        } else {
          const rootIsNonGit =
            rootFolder !== undefined
              ? rootFolder.vcs === null && rootFolder.vcsUnusable !== true
              : yield* threadLaunch.isNonGitProject(parent.thread.projectId);
          if (rootIsNonGit) {
            // Preserve multi-repo TaskFolder delegation when the parent is already in a TaskFolder.
            if (parent.thread.worktreePath !== null) {
              const repositories = yield* threadLaunch
                .childWorktreeRepositories({
                  projectId: parent.thread.projectId,
                  parentWorktreePath: parent.thread.worktreePath,
                })
                .pipe(Effect.orElseSucceed(() => undefined));
              if (repositories !== undefined && repositories.length > 0) {
                workspaceStrategy = {
                  type: "worktree",
                  baseRef: parent.thread.branch ?? "HEAD",
                  repositories,
                };
              }
            }
            if (workspaceStrategy === undefined) {
              if (trackedGitFolders.length === 1) {
                workspaceStrategy = yield* resolveDirectWorktree(trackedGitFolders[0]!.path, false);
              } else if (trackedGitFolders.length > 1) {
                isolationFallback = {
                  requested: "worktree",
                  applied: "shared",
                  reason: `Project root "${project.workspaceRoot}" is not a Git repository and multiple Git folders are attached (${trackedGitFolders.map((folder) => `${folder.name} (${folder.path})`).join(", ")}). Running in shared mode; pass \`workspaceFolder\` to create a worktree for a specific repository.`,
                  suggestion: "specify-workspace-folder",
                  candidates: trackedGitFolders.map((folder) => ({
                    name: folder.name,
                    path: folder.path,
                  })),
                };
              } else if (trackedUnusableGitFolders.length > 0) {
                // Real Git error (corrupt/unreadable repository): do not swallow into fallback.
                workspaceStrategy = yield* resolveDirectWorktree(
                  trackedUnusableGitFolders[0]!.path,
                  false,
                );
              } else {
                const nestedRepositories = yield* childRepositories();
                if (
                  "repositories" in nestedRepositories &&
                  nestedRepositories.repositories.length > 0
                ) {
                  // A plain umbrella folder with nested Git repos (discovered by TaskFolders) can
                  // still launch a multi-repo worktree without an explicit workspaceFolder.
                  workspaceStrategy = {
                    type: "worktree",
                    baseRef: parent.thread.branch ?? "HEAD",
                    ...nestedRepositories,
                  };
                } else {
                  isolationFallback = {
                    requested: "worktree",
                    applied: "shared",
                    reason: `Project directory "${project.workspaceRoot}" is not a Git repository (no VCS driver resolved). Running in shared mode in the original folder; ask the user whether to initialize a Git repository or point to the real repository.`,
                    suggestion: "ask-user-init-git",
                  };
                }
              }
            }
          } else {
            workspaceStrategy = yield* resolveDirectWorktree(project.workspaceRoot, true);
          }
        }
      }
      if (
        input.topic &&
        !isRetryOfAcceptedDelegation &&
        (!workspaceStrategy || isolationFallback)
      ) {
        return yield* failure(
          "invalid_request",
          "A topic requires a separate Git worktree. Choose a Git workspaceFolder.",
        );
      }
      const envelope = binding
        ? {
            text: independentReviewPrompt(binding.commitSha),
            outputSchema: independentReviewSchema(),
            context: undefined,
            attachments: [],
          }
        : yield* envelopes.prepare(
            scope,
            input,
            { threadId: IdAllocator.derive.delegatedTaskThread({ commandId }) },
            parent.thread.projectId,
            undefined,
            {
              checkRemoteProject: (s, envId, tid) =>
                remoteDelegation.checkProject(s, envId, tid, { wakeIfUnreachable: true }),
            },
          );
      const parentNodeId = parentRun.rootNodeId;
      // The command commits the child's preparing run, which only this call
      // prepares, so a caller that goes away must not stop it in between.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // ThreadManagementService.dispatch is the chokepoint for this command
          // type's own enablement check, using the same command id and its
          // receipt-replay exemption, so no separate assert runs here.
          const result = yield* threadManagement
            .dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: input.task,
              assignment,
              role: input.role,
              ...(modelTierRoute === undefined ? {} : { modelTier: modelTierRoute.requestedTier }),
              icon: delegatedTaskIcon(input),
              childPrompt: envelope.text,
              childContext: envelope.context,
              childAttachments: envelope.attachments,
              ...(scope.thread.coordinator || nested
                ? { workerMcpServers: input.mcpServers ?? [] }
                : {}),
              childOutputSchema: envelope.outputSchema,
              ...(title === undefined ? {} : { title }),
              modelSelection: target.modelSelection,
              runtimeMode,
              interactionMode,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(isolationFallback === undefined ? {} : { isolationFallback }),
              // Async delegations wake the parent on every child terminal; wait
              // delegations deliver through the blocking tool call until `awaitTask`
              // gives up the wait (timeout, cancelled call) and upgrades the wake.
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "ThreadManagementProviderInstanceDisabledError"
                  ? threadManagementFailure(error)
                  : failure(
                      "orchestration_error",
                      `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
              ),
            );
          const taskEvent = result.storedEvents.find(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.origin === "app_owned",
          );
          if (taskEvent?.event.type !== "subagent.updated") {
            return yield* failure(
              "orchestration_error",
              "Delegated task command did not produce a task projection.",
            );
          }
          const taskId = taskEvent.event.payload.id;
          const childThreadId = taskEvent.event.payload.childThreadId;
          const childRunEvent = result.storedEvents.find(
            (stored) =>
              stored.event.type === "run.created" && stored.event.threadId === childThreadId,
          );
          if (
            childThreadId !== null &&
            childRunEvent?.event.type === "run.created" &&
            childRunEvent.event.payload.workspacePreparation !== undefined
          ) {
            yield* threadLaunch.prepareRun({
              commandId,
              threadId: childThreadId,
              runId: childRunEvent.event.payload.id,
            });
          }
          const taskResult = yield* input.mode === "wait"
            ? awaitTask(scope, taskId, key, input.timeoutMs, restore)
            : restore(readTask(scope, taskId, "delegate_task"));
          const withFallback =
            isolationFallback === undefined || taskResult.isolationFallback !== undefined
              ? taskResult
              : { ...taskResult, isolationFallback };
          const withTier =
            modelTierRoute === undefined ? withFallback : { ...withFallback, modelTierRoute };
          return combinedWarning === undefined
            ? withTier
            : { ...withTier, warning: combinedWarning };
        }),
      );
    }),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      return yield* readTask(scope, taskId, "task_status");
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      const current = yield* readTask(scope, input.taskId);
      const childThreadId = current.childThreadId ?? null;
      if (childThreadId === null) {
        // The task runs in a linked environment: its thread there is stopped through the link.
        const subagents = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const remoteTask = subagents.find(
          (task) =>
            task.id === input.taskId &&
            task.origin === "app_owned" &&
            task.remoteChild !== undefined,
        );
        if (remoteTask === undefined) {
          return yield* taskNotFound(scope, input.taskId);
        }
        return yield* remoteDelegation.cancel(scope, remoteTask, input);
      }
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      yield* assertStoppable(childThreadId);
      const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
        (task) => task.id === input.taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      // An answer to the open original task's question starts a run without a task id.
      const isTaskRun = (
        child: Pick<OrchestrationV2ThreadProjection, "thread">,
        run: OrchestrationV2Run,
      ) =>
        run.delegatedTaskId === input.taskId ||
        run.id === current.childRunId ||
        (!isTerminalTaskStatus(current.status) &&
          run.delegatedTaskId === undefined &&
          run.userMessageId.startsWith("async-answer:") &&
          child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === input.taskId);
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
          stoppedBy: { threadId: scope.thread.threadId },
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                stoppedBy: command.stoppedBy,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"], { runStatuses: ["queued"] })
          .pipe(Effect.mapError(threadManagementFailure));
        if (stopped.runs.length === 0) return;
        const { messages } = yield* threadManagement
          .getThreadRecords(childThreadId, ["messages"], {
            messageIds: stopped.runs.map((run) => run.userMessageId),
            messageRoles: ["user"],
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentMessageIds = new Set(
          messages
            .filter((message) => message.senderThreadId === scope.thread.threadId)
            .map((message) => message.id),
        );
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (!isTaskRun(stopped, run) && !parentMessageIds.has(run.userMessageId))
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove its queued turns, including the parent's follow-ups and held ones.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId: input.taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"], {
        runStatuses: [...ThreadManagementService.ACTIVE_RUN_STATUSES, "queued"],
      });
      if (
        !current.hasPendingQuestion &&
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some((run) => run.status === "queued" && isTaskRun(child, run))
      ) {
        if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
      return {
        taskId: input.taskId,
        status: "cancel_requested",
      };
    }),
    createThreads: Effect.fn("OrchestratorMcpService.createThreads")(
      function* (callerScope, input) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "create_threads");
        if (delegationDepth(parent.thread) !== 0) return yield* depthDenied;
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const providers = yield* loadProviders;
        const cwd = yield* parentWorkspaceCwd(parent);
        const key = yield* requestKey(input.clientRequestId);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const commandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const isRetryOfAcceptedCreation =
                yield* threadManagement.hasAcceptedReceipt(commandId);
              const target = isRetryOfAcceptedCreation
                ? undefined
                : yield* resolveTargetRechecking({
                    parent,
                    target: request.target,
                    providers,
                    cwd,
                  });
              const runtimeMode = yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                request.runtimeMode,
                target,
              );
              const interactionMode = yield* resolveInteractionMode(
                parent.thread.interactionMode,
                request.interactionMode,
              );
              if (target !== undefined) {
                yield* assertTargetEnabledForProject(parent, commandId, target);
              }
              const modelSelection =
                target?.modelSelection ??
                (yield* loadThreadRecords(threadId, [])).thread.modelSelection;
              const title = threadTitle({
                parentTitle: parent.thread.title,
                prompt: request.prompt,
                title: request.title,
                index,
              });
              const initialMessage =
                request.prompt === undefined
                  ? undefined
                  : {
                      senderThreadId: scope.thread.threadId,
                      messageId: stableMessageId({
                        scope,
                        requestKey: key,
                        index,
                      }),
                      text: request.prompt,
                      attachments: [],
                    };
              const created = yield* SpawnGroup.besideLinkedLaunches(
                threadManagement,
                scope.thread.threadId,
                threadManagement.dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  threadId,
                  projectId: parent.thread.projectId,
                  title,
                  ...(request.title?.trim() ? { titleRenamed: true } : {}),
                  modelSelection,
                  runtimeMode,
                  interactionMode,
                  branch: parent.thread.branch,
                  worktreePath: parent.thread.worktreePath,
                  ...(parent.thread.toolOverrides === undefined
                    ? {}
                    : { toolOverrides: parent.thread.toolOverrides }),
                  ...(parent.thread.linkOrigin === undefined
                    ? {}
                    : { linkOrigin: parent.thread.linkOrigin }),
                  launchedFrom: { threadId: scope.thread.threadId },
                  ...(initialMessage === undefined ? {} : { initialMessage }),
                }),
                (result) =>
                  result.storedEvents
                    .map(({ event }) => event)
                    .find((event) => event.type === "thread.created")?.payload.group,
              ).pipe(
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
              // A replayed creation that carried no prompt has no run yet.
              if (
                initialMessage !== undefined &&
                !created.storedEvents.some(({ event }) => event.type === "run.created")
              ) {
                const dispatchCommandId = stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "dispatch-thread",
                  index,
                });
                // A receipt can appear after target resolution. Start only the committed selection.
                const resolvedModelSelection = (yield* loadThreadRecords(threadId, [])).thread
                  .modelSelection;
                if (!(yield* threadManagement.hasAcceptedReceipt(dispatchCommandId))) {
                  const dispatchTarget = yield* resolveTargetRechecking({
                    parent,
                    // Naming the saved model would refuse an inherited one the catalog no longer lists.
                    target: {
                      ...request.target,
                      providerInstanceId: resolvedModelSelection.instanceId,
                    },
                    providers,
                    cwd,
                    skipProjectEnablementFilter: true,
                    skipAgentModeRefusal: true,
                  });
                  yield* resolveRuntimeMode(
                    parent.thread.runtimeMode,
                    request.runtimeMode,
                    dispatchTarget,
                  );
                }
                const currentParent = (yield* loadThreadRecords(scope.thread.threadId, [])).thread;
                const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
                yield* threadManagement
                  .dispatch({
                    ...initialMessage,
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: dispatchCommandId,
                    threadId,
                    modelSelection: resolvedModelSelection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.provideService(DispatchModeLimit, {
                      runtimeMode: currentParent.runtimeMode,
                      interactionMode: currentParent.interactionMode,
                      refused,
                    }),
                    Effect.mapError((error) =>
                      error._tag === "ThreadManagementProviderInstanceDisabledError"
                        ? threadManagementFailure(error)
                        : failure(
                            "orchestration_error",
                            `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                          ),
                    ),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's.`,
                              ),
                        ),
                      ),
                    ),
                  );
              }
              const projection = yield* loadThreadRecords(threadId, ["runs"]);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              return {
                threadId,
                link: formatThreadLink(
                  { environmentId: scope.environmentId, threadId },
                  projection.thread.title,
                ),
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: projection.thread.modelSelection.instanceId,
                model: projection.thread.modelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        return { threads: created };
      },
    ),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId =
        input.allProjects && !parent
          ? null
          : yield* resolveProjectTarget(
              scope,
              parent,
              input.projectId,
              failure(
                "target_required",
                "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
              ),
            );
      if (parent && projectId !== parent.thread.projectId) return yield* peerProjectDenied;
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const archived = input.archived === true;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const threadId =
        input.clientRequestId === undefined
          ? undefined
          : ThreadId.make(
              yield* launchCommandId(scope.requestNamespace, input.clientRequestId).pipe(
                Effect.provideService(Digest.Digest, digest),
              ),
            );
      const liveCandidatesOnly =
        !archived &&
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status));
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      const excludeLocalSubagents = input.excludeLocalSubagents === true;
      const canPageFromIndex =
        threadId === undefined &&
        input.includeSubagents !== false &&
        input.titleContains === undefined &&
        input.settled === undefined &&
        statuses === null &&
        input.snoozed === undefined;
      const nowMs = yield* Clock.currentTimeMillis;
      // Shells are the costly part, so build them only for the threads the page needs.
      const readShells = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed(Effect.succeed([]))
          : threadManagement
              .readShellSnapshot({
                location: archived ? "archive" : "active",
                threadIds: threads.map(({ id }) => id),
              })
              .pipe(
                Effect.map(
                  Effect.map((snapshot) =>
                    archived ? snapshot.archivedThreads : snapshot.threads,
                  ),
                ),
              );
      const readPage = Effect.gen(function* () {
        if (canPageFromIndex) {
          const listing = yield* threadManagement.listActiveThreadPage({
            projectId,
            archived,
            cursor,
            limit,
            excludeLocalSubagents,
          });
          return {
            total: listing.total,
            counted: listing.threads,
            decided: [],
            decodeShells: yield* readShells(listing.threads),
          };
        }
        const listing = yield* threadManagement.listProjectThreads({
          threadId,
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
          excludeLocalSubagents,
          archived,
          // The index can rule out inactive threads. Shells still determine the exact status.
          liveCandidatesOnly,
          statuses: statuses === null || liveCandidatesOnly ? undefined : [...statuses],
        });
        const titleContains =
          input.titleContains === undefined ? undefined : foldSearchText(input.titleContains);
        // Only a snooze that ends later can hold.
        const maySnooze = ({ snoozedUntil }: ActiveThreadListEntry) =>
          snoozedUntil != null && DateTime.toEpochMillis(snoozedUntil) > nowMs;
        const candidates = listing
          .filter(
            (thread) =>
              input.settled === undefined || threadSettlement(thread).settled === input.settled,
          )
          .filter(
            (thread) =>
              titleContains === undefined || foldSearchText(thread.title).includes(titleContains),
          )
          .filter((thread) => input.snoozed !== true || maySnooze(thread))
          .filter(
            ({ knownStatus }) =>
              statuses === null || knownStatus === undefined || statuses.has(knownStatus),
          );
        // Status and snooze state are derived from the shell where the listing cannot settle them.
        const undecided = candidates.filter(
          (thread) =>
            (statuses !== null && thread.knownStatus === undefined) ||
            (input.snoozed !== undefined && maySnooze(thread)),
        );
        const undecidedIds = new Set(undecided.map(({ id }) => id));
        const decided = (yield* Effect.flatten(readShells(undecided)))
          .filter((thread) => statuses === null || statuses.has(threadStatus(thread)))
          .filter(
            (thread) => input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed,
          );
        const decidedIds = new Set(decided.map(({ id }) => id));
        const matches = candidates.filter(({ id }) => !undecidedIds.has(id) || decidedIds.has(id));
        const counted = matches.slice(cursor, cursor + limit);
        return {
          total: matches.length,
          counted,
          decided,
          decodeShells: yield* readShells(counted.filter(({ id }) => !decidedIds.has(id))),
        };
      });
      // One snapshot for every read, so a run that starts meanwhile cannot make a row contradict
      // the filter or the total. `cursor` counts `counted`, which includes threads with no shell.
      const { total, counted, decided, decodeShells } = yield* sql
        .withTransaction(readPage)
        .pipe(NodeSqliteClient.readOnly, Effect.mapError(listFailure));
      const shells = new Map(
        [...decided, ...(yield* decodeShells.pipe(Effect.mapError(listFailure)))].map((shell) => [
          shell.id,
          shell,
        ]),
      );
      const page = counted.flatMap(({ id }) => shells.get(id) ?? []);
      const currentThreadId = parent?.thread.id ?? null;
      const rows = page.map((shell) =>
        threadListRowFor(scope, projectId, listItemFromShell(scope, shell, nowMs)),
      );
      const kept = threadListRowsWithinBudget({ projectId, currentThreadId, total }, rows);
      // A page cut short for size resumes at the first thread left out.
      const leftOut = page.at(kept);
      const resumeAt =
        leftOut === undefined
          ? cursor + limit
          : cursor + counted.findIndex(({ id }) => id === leftOut.id);
      return {
        projectId,
        currentThreadId,
        threads: rows.slice(0, kept),
        nextCursor: resumeAt < total ? resumeAt : null,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      if (input.messageId !== undefined && input.itemId !== undefined) {
        return yield* failure("invalid_request", "Pass either messageId or itemId, not both.");
      }
      const exactLookup = input.itemId !== undefined || input.messageId !== undefined;
      const requestedRunLimit =
        input.runLimit ??
        (exactLookup || input.afterPosition !== undefined ? 0 : DEFAULT_THREAD_RUN_LIMIT);
      const { parent, target, shell, runCount, runsSliced } = yield* loadReadableThread(
        scope,
        input.threadId,
        requestedRunLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const queryTerms =
        input.query === undefined || exactLookup
          ? []
          : input.query.normalize("NFD").toLowerCase().split(/\s+/).filter(Boolean);
      let timeline: {
        readonly items: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]>;
        readonly totalItems: number;
        readonly hasMore: boolean;
        readonly hasEarlier: boolean;
        readonly scannedEarlierPosition?: number;
        readonly scannedNextPosition?: number;
      };
      if (queryTerms.length === 0) {
        timeline = yield* threadManagement
          .getTimelinePage(shell.id, {
            ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
            ...(newestFirst
              ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
              : {}),
            limit,
            view,
            ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
            ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
          })
          .pipe(Effect.mapError(threadManagementFailure));
      } else {
        const matched: Array<OrchestrationV2ThreadProjection["visibleTurnItems"][number]> = [];
        let totalItems = 0;
        let scanned = 0;
        let cursorBefore = input.beforePosition ?? Number.POSITIVE_INFINITY;
        let cursorAfter = input.afterPosition;
        let hasMore = false;
        let hasEarlier = false;
        let firstBatch = true;
        let scanCapReached = false;
        while (matched.length < limit && scanned < THREAD_READ_QUERY_MAX_SCAN_ITEMS) {
          const batch = yield* threadManagement
            .getTimelinePage(shell.id, {
              ...(cursorAfter === undefined ? {} : { afterPosition: cursorAfter }),
              ...(newestFirst ? { beforePosition: cursorBefore } : {}),
              limit: THREAD_READ_QUERY_BATCH_LIMIT,
              view,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          totalItems = batch.totalItems;
          if (batch.items.length === 0) {
            if (firstBatch) {
              hasMore = batch.hasMore;
              hasEarlier = batch.hasEarlier;
            } else if (newestFirst) {
              hasEarlier = false;
            } else {
              hasMore = false;
            }
            break;
          }
          if (firstBatch) {
            if (newestFirst) {
              hasMore = input.beforePosition !== undefined && batch.hasMore;
            } else {
              hasEarlier = input.afterPosition !== undefined && batch.hasEarlier;
            }
            firstBatch = false;
          }
          scanned += batch.items.length;
          if (newestFirst) {
            let exhaustedInBatch = false;
            for (let idx = batch.items.length - 1; idx >= 0; idx -= 1) {
              const row = batch.items[idx]!;
              if (!matchesThreadReadQuery(row, queryTerms)) continue;
              matched.unshift(row);
              if (matched.length >= limit) {
                hasEarlier = idx > 0 || batch.hasEarlier;
                exhaustedInBatch = true;
                break;
              }
            }
            if (exhaustedInBatch) break;
            if (!batch.hasEarlier) {
              hasEarlier = false;
              break;
            }
            cursorBefore = batch.items[0]!.position;
            hasEarlier = true;
            if (scanned >= THREAD_READ_QUERY_MAX_SCAN_ITEMS) {
              scanCapReached = true;
            }
          } else {
            let exhaustedInBatch = false;
            for (let idx = 0; idx < batch.items.length; idx += 1) {
              const row = batch.items[idx]!;
              if (!matchesThreadReadQuery(row, queryTerms)) continue;
              matched.push(row);
              if (matched.length >= limit) {
                hasMore = idx + 1 < batch.items.length || batch.hasMore;
                exhaustedInBatch = true;
                break;
              }
            }
            if (exhaustedInBatch) break;
            if (!batch.hasMore) {
              hasMore = false;
              break;
            }
            cursorAfter = batch.items.at(-1)!.position;
            hasMore = true;
            if (scanned >= THREAD_READ_QUERY_MAX_SCAN_ITEMS) {
              scanCapReached = true;
            }
          }
        }
        timeline = {
          items: matched,
          totalItems,
          hasMore,
          hasEarlier,
          ...(scanCapReached && newestFirst && Number.isSafeInteger(cursorBefore)
            ? { scannedEarlierPosition: cursorBefore }
            : {}),
          ...(scanCapReached && !newestFirst && cursorAfter !== undefined && cursorAfter >= 0
            ? { scannedNextPosition: cursorAfter }
            : {}),
        };
      }
      const exactActivityItemId =
        input.itemId ??
        (input.messageId === undefined
          ? undefined
          : IdAllocator.derive.userTurnItem({ messageId: input.messageId }));
      const exactActivity = view === "activity" && exactActivityItemId !== undefined;
      if (
        exactActivity &&
        timeline.items.length === 0 &&
        sideChatContextThreadId(target.thread.lineage) !== null &&
        target.thread.forkedFrom?.type === "run"
      ) {
        const { contextHandoffs } = yield* threadManagement
          .getThreadRecords(shell.id, ["contextHandoffs"], {
            fullHandoffOmittingItemId: exactActivityItemId,
          })
          .pipe(Effect.mapError(threadRecordFailure("timeline")));
        // The handoff records fork-time visibility. Live timelines hide side chat prefixes
        // and runs the source later rewound, even when a descendant inherited them.
        if (contextHandoffs.length > 0) {
          const seen = new Set([shell.id]);
          let current = target.thread;
          while (current.forkedFrom?.type === "run" && !seen.has(current.forkedFrom.threadId)) {
            const { threadId } = current.forkedFrom;
            seen.add(threadId);
            const source: Pick<OrchestrationV2ThreadProjection, "thread" | "turnItems"> | null =
              yield* loadTargetThread(scope, threadId, exactActivityItemId).pipe(
                Effect.catchIf(
                  (error) => error.code === "thread_not_found",
                  () => Effect.succeed(null),
                ),
              );
            if (source === null) break;
            const item: OrchestrationV2TurnItem | undefined = source.turnItems[0];
            if (item?.id === exactActivityItemId) {
              const row = {
                sourceThreadId: threadId,
                sourceItemId: exactActivityItemId,
                position: item.ordinal,
                item,
              };
              timeline = { ...timeline, items: [{ ...row, visibility: "inherited" }] };
              break;
            }
            current = source.thread;
          }
        }
      }
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadRecordFailure("messages")),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const firstPage =
        input.afterPosition === undefined &&
        !exactLookup &&
        (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems);
      const nowMs = yield* Clock.currentTimeMillis;
      const contextSignal = firstPage
        ? yield* computeThreadContextSignal({
            thread: target.thread,
            runs: target.runs,
            runsSliced,
            providerTurns: target.providerTurns,
            nowMs,
          })
        : undefined;
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        nowMs,
        firstPage,
        contextSignal,
      );
      const effectiveRunLimit = input.runLimit ?? (firstPage ? DEFAULT_THREAD_RUN_LIMIT : 0);
      const recentRuns =
        effectiveRunLimit === 0
          ? []
          : target.runs
              .toSorted((left, right) => right.ordinal - left.ordinal)
              .slice(0, effectiveRunLimit)
              .map((run) => threadRun(target, run));
      const pageFor = (read: OrchestratorMcpThreadReadResult) =>
        threadReadPageFor(scope, input, read);
      const { items, start } = timelineItemsWithinBudget(
        {
          thread,
          recentRuns,
          nextPosition: null,
          hasMore: timeline.hasMore,
          ...(timeline.hasEarlier ? { earlierPosition: 0 } : {}),
          note: THREAD_READ_TRUNCATED_NOTE,
        },
        timeline.items.map((row) => ({
          row,
          maxChars,
          messagesByThreadId,
          pastedTextSources:
            exactActivity && row.item.type === "user_message"
              ? ContextHandoffService.pastedTextSources(row.item, attachmentsDir)
              : "",
          ...(exactLookup ? { textOffset: input.textOffset ?? 0 } : {}),
        })),
        newestFirst,
        pageFor,
      );
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === target.thread.id).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined ||
        target.thread.lineage.parentThreadId !== parent.thread.id ||
        target.thread.lineage.relationshipToParent !== "subagent"
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ).pipe(Effect.mapError((error) => ToolFailures.atStage(error, "acknowledge"))),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          if (transfer === undefined) continue;
          const run =
            transfer.sourcePoint.runId === undefined
              ? delegatedTaskRun(target, task)
              : target.runs.find((run) => run.id === transfer.sourcePoint.runId);
          if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) continue;
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: [run.id],
              turnItemRunIds: [run.id],
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadRecordFailure("acknowledge")));
          if (
            pageIncludesTerminalTaskResult({
              items,
              run,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(scope as McpThreadInvocationScope, task.id, "t3_thread_read").pipe(
              Effect.mapError((error) => ToolFailures.atStage(error, "acknowledge")),
            );
          }
        }
      }
      const earlierPosition =
        start > 0
          ? (items[0]?.position ?? null)
          : timeline.hasEarlier
            ? (timeline.scannedEarlierPosition ?? items[0]?.position ?? null)
            : null;
      const nextPosition =
        !newestFirst && items.length < timeline.items.length
          ? (items.at(-1)?.position ?? null)
          : (timeline.scannedNextPosition ?? items.at(-1)?.position ?? null);
      if (!readPastEnd) observe?.(view === "messages" ? "agentMessages" : "agentActivity", page);
      return pageFor({
        thread,
        ...(input.peerCursor === undefined
          ? {}
          : yield* remoteDelegation.peers.updates(scope, target.thread, input.peerCursor)),
        recentRuns,
        items,
        nextPosition,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        ...(earlierPosition === null ? {} : { earlierPosition }),
        ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
      });
    }),
    remoteSend: Effect.fn("OrchestratorMcpService.remoteSend")(
      function* (scope, input, environmentId, forward) {
        const { parent } = yield* loadCaller(scope, []);
        // A legacy linked worker can reply over its existing one-way channel to its owner.
        // Stamped workers and subagents still need the normal topic/child authorization.
        const replyingToOwner =
          parent &&
          !scope.thread?.subagent &&
          !delegationAssignment(parent.thread) &&
          parent.thread.delegatedFrom?.environmentId === environmentId &&
          parent.thread.delegatedFrom.threadId === input.threadId;
        if (
          parent &&
          !replyingToOwner &&
          (scope.thread?.subagent || delegationDepth(parent.thread) !== 0)
        ) {
          if (!isTopicCoordinator(parent.thread)) return yield* depthDenied;
          const { subagents } = yield* loadThreadRecords(parent.thread.id, ["subagents"], {
            subagentRemoteChild: { environmentId, threadId: input.threadId },
          });
          if (
            !subagents.some(
              (task) =>
                task.origin === "app_owned" &&
                task.threadId === parent.thread.id &&
                task.remoteChild?.environmentId === environmentId &&
                task.remoteChild.threadId === input.threadId &&
                task.role !== "review" &&
                validAssignment(parent.thread, scope.environmentId, task.assignment, undefined),
            )
          )
            return yield* depthDenied;
        }
        const owns = parent
          ? yield* remoteDelegation.checkProject(scope, environmentId, input.threadId, {
              wakeIfUnreachable: true,
            })
          : false;
        const deliver = (suffix: string) =>
          prepareRemoteSend(scope, input, environmentId).pipe(
            Effect.flatMap((prepared) =>
              forward({ ...prepared, message: prepared.message + suffix }),
            ),
          );
        if (!parent) return yield* deliver("");
        if (owns) {
          const sent = yield* deliver("");
          return yield* remoteDelegation.followUp(scope, environmentId, input, sent);
        }
        const request = yield* requestKey(input.clientRequestId);
        return yield* remoteDelegation.peers.send(
          scope,
          parent.thread,
          input.threadId,
          environmentId,
          request,
          input.message,
          deliver,
        );
      },
    ),
    prepareRemoteSend,
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      if (parent && parent.thread.projectId !== target.thread.projectId)
        return yield* peerProjectDenied;
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      yield* assertSendableThread(target.thread, parent?.thread, scope);

      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-send" });
      const deliver = Effect.fn("OrchestratorMcpService.deliver")(function* (text: string) {
        const changesSelection =
          input.providerInstanceId !== undefined ||
          input.model !== undefined ||
          input.tier !== undefined ||
          input.options !== undefined;
        const selection = changesSelection
          ? yield* resolveSendSelection(target, input, commandId)
          : undefined;
        const operation =
          (changesSelection || input.freshContext === true) && input.clientRequestId !== undefined
            ? yield* sendSelectionOperation(input)
            : "thread-send";
        const messageId = stableOperationMessageId({ scope, requestKey: key, operation });
        const envelope = yield* envelopes.prepare(
          scope,
          input,
          { threadId: input.threadId, messageId },
          parent?.thread.projectId ?? target.thread.projectId,
          undefined,
          {
            checkRemoteProject: (s, envId, tid) =>
              remoteDelegation.checkProject(s, envId, tid, { wakeIfUnreachable: true }),
          },
        );
        const mode = input.mode ?? "auto";
        const result = yield* threadManagement
          .sendToThread({
            projectId: target.thread.projectId,
            commandId,
            threadId: input.threadId,
            ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
            // A linked environment's agent has no thread here; the link names it.
            ...(parent === undefined && scope.client?.senderThread !== undefined
              ? { linkedSender: scope.client.senderThread }
              : {}),
            messageId,
            text: envelope.text + text,
            context: envelope.context,
            attachments: envelope.attachments,
            mode: changesSelection && mode === "auto" ? "queue" : mode,
            ...(selection === undefined
              ? {}
              : {
                  modelSelection: selection,
                  expectedModelSelection: target.thread.modelSelection,
                }),
            ...(input.freshContext ? { freshContext: true } : {}),
            ...(envelope.outputSchema === undefined ? {} : { outputSchema: envelope.outputSchema }),
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // A projection read can fail after commit. Never remove files a stored send owns.
            Effect.tapError((error) => {
              const release = envelope.release;
              if (!release) return Effect.void;
              if (
                error._tag === "OrchestratorCommandIdConflictError" ||
                error._tag === "ThreadManagementSendConflictError" ||
                error._tag === "ThreadManagementRunOutputRejectedError"
              )
                return release;
              return threadManagement
                .hasAcceptedReceipt(commandId)
                .pipe(Effect.flatMap((accepted) => (accepted === false ? release : Effect.void)));
            }),
            Effect.tap((sent) =>
              sent.dispatch.replayed ? (envelope.release ?? Effect.void) : Effect.void,
            ),
            Effect.mapError((error) =>
              isThreadManagementError(error)
                ? threadManagementFailure(error)
                : error._tag === "OrchestratorSteerBlockedByQuestionError" ||
                    error._tag === "OrchestratorSubagentThreadReadOnlyError"
                  ? failure("thread_not_sendable", error.message)
                  : failure(
                      "orchestration_error",
                      `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
            ),
          );
        // The key alone names the send, so a replay under it would drop a different message unseen.
        // Compare with what the first send stored, not the message a user may since have edited;
        // with its events pruned, the replay stands.
        const sent = result.dispatch.storedEvents.find(
          ({ event }) => event.type === "message.updated" && event.payload.id === messageId,
        )?.event;
        if (
          result.dispatch.replayed === true &&
          sent?.type === "message.updated" &&
          sent.payload.text !== envelope.text + text
        ) {
          return yield* failure(
            "invalid_request",
            `clientRequestId ${input.clientRequestId} was already used for a different message, so this message was not sent. Use a new clientRequestId.`,
          );
        }
        // Compute contextSignal AFTER send so steers and idempotent retries never fabricate an extra run.
        const createdNewRun =
          input.freshContext !== true &&
          result.delivery !== "steered" &&
          result.dispatch.replayed !== true;
        const postSendContextSignal =
          input.freshContext === true
            ? undefined
            : yield* computeThreadContextSignal({
                thread: target.thread,
                reloadThread: true,
                ...(createdNewRun ? { newlyCreatedRun: result.run } : {}),
              });
        const isOwnedChildThread =
          parent !== undefined &&
          target.thread.lineage.parentThreadId === parent.thread.id &&
          target.thread.lineage.relationshipToParent === "subagent";
        const trackedTaskId = isOwnedChildThread
          ? (result.run.delegatedTaskId ??
            (target.thread.forkedFrom?.type === "node"
              ? target.thread.forkedFrom.nodeId
              : undefined))
          : undefined;
        const wakesCaller =
          parent !== undefined &&
          trackedTaskId !== undefined &&
          !isTerminalTaskStatus(taskStatusForRun(result.run)) &&
          (result.run.delegatedTaskId !== undefined ||
            (yield* loadTasks(parent.thread.id, [trackedTaskId])).some(
              (task) =>
                task.id === trackedTaskId &&
                task.origin === "app_owned" &&
                task.threadId === parent.thread.id &&
                task.childThreadId === input.threadId &&
                task.result === null &&
                task.completionDelivery?.state !== "disposed",
            ));
        const driverKind =
          changesSelection || scope.client?.linked === true
            ? (yield* loadProviders).find(
                (provider) => provider.instanceId === result.run.providerInstanceId,
              )?.driver
            : undefined;
        return {
          threadId: input.threadId,
          ...(target.thread.title.trim().length > 0 ? { threadTitle: target.thread.title } : {}),
          link: threadLinkFor(scope, input.threadId, target.thread.title),
          messageId,
          runId: result.run.id,
          ...(result.run.delegatedTaskId === undefined
            ? {}
            : { taskId: result.run.delegatedTaskId }),
          status: result.run.status,
          delivery: result.delivery,
          ...(changesSelection || driverKind !== undefined
            ? { modelSelection: result.run.modelSelection }
            : {}),
          ...(driverKind === undefined ? {} : { driverKind }),
          ...(result.read === undefined ? {} : { read: result.read }),
          ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
          // Fresh and result-asking sends always wait for their own turn, so nothing can deliver them sooner.
          ...(input.mode === "queue" &&
          !input.freshContext &&
          input.outputSchema === undefined &&
          input.threadId !== parent?.thread.id
            ? {
                next: orchestratorMcpQueueSendNext(result.delivery, {
                  ...(scope.client?.linked === true ? { environmentId: scope.environmentId } : {}),
                  threadId: input.threadId,
                  queuedRunId: result.run.id,
                }),
              }
            : {}),

          ...(postSendContextSignal === undefined ? {} : { contextSignal: postSendContextSignal }),
        } satisfies OrchestratorMcpThreadSendResult;
      });
      if (
        !parent ||
        parent.thread.id === target.thread.id ||
        (target.thread.lineage.relationshipToParent === "subagent" &&
          target.thread.lineage.parentThreadId === parent.thread.id)
      )
        return yield* deliver("");
      return yield* remoteDelegation.peers.send(
        scope,
        parent.thread,
        input.threadId,
        "",
        key,
        input.message,
        deliver,
      );
    }),
    assertRemoteThreadWaitAllowed: Effect.fn(
      "OrchestratorMcpService.assertRemoteThreadWaitAllowed",
    )(function* (scope, environmentId, input) {
      if (input.untilOutput === true || scope.thread === undefined) return;
      const parent = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["subagents"], {
          omitSettledSubagents: true,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (parent === undefined) return;
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const coordinator =
        scope.thread.coordinator === true ||
        isCoordinatorThread(
          parent.thread,
          settings?.providerInstances[parent.thread.modelSelection.instanceId]?.displayName,
        );
      if (!coordinator) return;
      const tracked = RemoteDelegation.matchOpenRemoteTask(
        parent.subagents,
        environmentId,
        input.threadId,
        {
          targetRunId: input.runId,
          allowLatestWithoutRunId: true,
        },
      );
      // Without a persisted runId we cannot confirm which remote run is targeted (it could be
      // historical or require structured output); runs with `outputSchema` are always waitable.
      if (
        tracked?.remoteChild?.runId === undefined ||
        tracked.remoteChild.hasOutputSchema === true
      ) {
        return;
      }
      const remoteStatus = yield* remoteDelegation.runStatus(
        scope as McpThreadInvocationScope,
        tracked,
        input.runId === undefined ? { requireLatest: true } : undefined,
      );
      // Only block when the target run is confirmed still active remotely; allow already-finished
      // runs whose local completion callback is lagging behind, and unconfirmed/historical targets.
      if (remoteStatus === null || ThreadManagementService.isTerminalRunStatus(remoteStatus)) {
        return;
      }
      return yield* failure(
        "invalid_request",
        `Do not call t3_thread_wait on tracked delegated task ${tracked.id} (thread ${input.threadId}): completion, questions, and approvals automatically wake this Coordinator thread. Continue other work, and end your turn when none is left.`,
      );
    }),
    decorateRemoteThreadWaitResult: Effect.fn(
      "OrchestratorMcpService.decorateRemoteThreadWaitResult",
    )(function* (scope, environmentId, input, waited) {
      if (
        !waited.timedOut ||
        waited.next !== undefined ||
        input.untilOutput === true ||
        waited.output !== undefined ||
        scope.thread === undefined ||
        (waited.pendingQuestionRequestIds?.length ?? 0) > 0 ||
        (waited.pendingApprovals?.length ?? 0) > 0
      ) {
        return waited;
      }
      const targetRunId = waited.runId ?? input.runId;
      if (targetRunId === undefined) {
        return waited;
      }
      const parent = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["subagents"], {
          omitSettledSubagents: true,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const tracked = RemoteDelegation.matchOpenRemoteTask(
        parent?.subagents,
        environmentId,
        input.threadId,
        { targetRunId },
      );
      return tracked !== undefined && tracked.remoteChild?.hasOutputSchema !== true
        ? { ...waited, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }
        : waited;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      if (parent && parent.thread.projectId !== target.thread.projectId)
        return yield* peerProjectDenied;
      if (input.untilOutput !== true && parent !== undefined) {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const coordinator =
          scope.thread?.coordinator === true ||
          isCoordinatorThread(
            parent.thread,
            settings?.providerInstances[parent.thread.modelSelection.instanceId]?.displayName,
          );
        if (coordinator) {
          const targetRuns = (yield* threadManagement
            .getThreadRecords(input.threadId, ["runs"])
            .pipe(Effect.mapError(threadManagementFailure))).runs;
          const selectedRun =
            input.runId === undefined
              ? (latestUnheldRun(targetRuns) ?? undefined)
              : targetRuns.find((candidate) => candidate.id === input.runId);
          const canWaitWithoutOutput =
            selectedRun !== undefined &&
            selectedRun.outputSchema === undefined &&
            (!ThreadManagementService.isTerminalRunStatus(selectedRun.status) ||
              input.untilDelegatedWorkSettled === true);
          if (canWaitWithoutOutput) {
            const trackedTaskId =
              selectedRun.delegatedTaskId ??
              (target.thread.forkedFrom?.type === "node"
                ? target.thread.forkedFrom.nodeId
                : undefined);
            if (trackedTaskId !== undefined) {
              const tracked = (yield* loadTasks(parent.thread.id, [trackedTaskId])).find(
                (task) =>
                  task.id === trackedTaskId &&
                  task.origin === "app_owned" &&
                  task.threadId === parent.thread.id &&
                  task.childThreadId === input.threadId &&
                  task.completionDelivery?.state !== "disposed" &&
                  (selectedRun.delegatedTaskId !== undefined || task.result === null) &&
                  (!ThreadManagementService.isTerminalRunStatus(selectedRun.status) ||
                    task.result === null),
              );
              if (tracked !== undefined) {
                return yield* failure(
                  "invalid_request",
                  `Do not call t3_thread_wait on tracked delegated task ${tracked.id} (thread ${input.threadId}): completion, questions, and approvals automatically wake this Coordinator thread. Continue other work, and end your turn when none is left.`,
                );
              }
            }
          }
        }
      }
      // Older linked peers send 50 s wait slices and treat invalid_request as terminal.
      const timeoutMs =
        scope.client?.linked === true
          ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))
          : yield* validateThreadWaitTimeoutMs(input.timeoutMs);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(scope.questionTriage !== undefined ? { questionTriage: scope.questionTriage } : {}),
          ...(scope.questionCursor !== undefined ? { questionCursor: scope.questionCursor } : {}),
          ...(scope.approvalCursor !== undefined ? { approvalCursor: scope.approvalCursor } : {}),
          timeoutMs,
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const timedOutTask =
        result.timedOut && status !== "waiting" && parent !== undefined && taskId !== undefined
          ? (yield* loadTasks(parent.thread.id, [taskId])).find(
              (task) =>
                task.id === taskId &&
                task.origin === "app_owned" &&
                task.threadId === parent.thread.id &&
                task.childThreadId === input.threadId &&
                task.completionDelivery?.state !== "disposed" &&
                (result.run?.delegatedTaskId !== undefined || task.result === null),
            )
          : undefined;
      const ownedTask =
        timedOutTask !== undefined &&
        isQuietFollowup(timedOutTask, target.thread) &&
        !followupWakesParent(
          yield* threadManagement
            .getThreadRecords(input.threadId, ["runs", "messages"], { messageRoles: ["user"] })
            .pipe(Effect.mapError(threadManagementFailure)),
          timedOutTask,
        )
          ? undefined
          : timedOutTask;
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"], {
              runtimeRequestStatuses: ["pending"],
            })
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      let wakesCaller =
        ownedTask !== undefined &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      const waitContextSignal =
        !result.timedOut &&
        (status === "completed" ||
          status === "failed" ||
          status === "cancelled" ||
          status === "interrupted" ||
          status === "rolled_back" ||
          status === "idle")
          ? yield* computeThreadContextSignal({
              thread: target.thread,
              reloadThread: true,
            })
          : undefined;
      const reviewStatus =
        input.untilDelegatedWorkSettled &&
        !result.timedOut &&
        isTopicCoordinator(target.thread) &&
        status === "completed"
          ? topicDelivery(
              target.thread,
              yield* threadManagement
                .getThreadRecords(input.threadId, ["runs", "subagents"])
                .pipe(Effect.mapError(threadManagementFailure)),
              yield* reviewHead(target.thread.worktreePath),
            )
          : undefined;
      // A question answered by message blocks the task only once a restart cancelled the run that
      // asked it, which can be a later run than the one this wait names.
      if (
        wakesCaller &&
        ownedTask !== undefined &&
        childRequests.some(
          (request) => request.status === "pending" && request.kind === "user_input",
        )
      ) {
        const child = yield* threadManagement
          .getThreadRecords(
            input.threadId,
            ["runs", "messages", "contextTransfers", "subagents", "providerThreads"],
            {
              messageRoles: ["user"],
              omitSettledSubagents: true,
              providerThreadsWithPendingBackgroundTasksOnly: true,
            },
          )
          .pipe(Effect.mapError(threadManagementFailure));
        const { taskResultRun } = delegatedTaskWork(child, ownedTask);
        wakesCaller =
          taskResultRun === undefined ||
          !(yield* threadManagement
            .recoveredQuestionPending(input.threadId, taskResultRun, childRequests)
            .pipe(Effect.mapError(threadManagementFailure)));
      }
      return {
        threadId: input.threadId,
        ...(result.threadTitle !== undefined && result.threadTitle.trim().length > 0
          ? { threadTitle: result.threadTitle }
          : {}),
        ...(reviewStatus ? { reviewStatus } : {}),
        runId: result.run?.id ?? null,
        status,
        ...(result.questionTriage === undefined ? {} : { questionTriage: result.questionTriage }),
        ...(result.pendingQuestionRequestIds === undefined
          ? {}
          : { pendingQuestionRequestIds: result.pendingQuestionRequestIds }),
        ...(result.pendingNonBlockingQuestionRequestIds === undefined
          ? {}
          : {
              pendingNonBlockingQuestionRequestIds: result.pendingNonBlockingQuestionRequestIds,
            }),
        ...(result.pendingApprovals === undefined
          ? {}
          : { pendingApprovals: result.pendingApprovals }),
        ...(result.watchdog === undefined ? {} : { watchdog: result.watchdog }),
        timedOut: result.timedOut,
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
        ...(waitContextSignal === undefined ? {} : { contextSignal: waitContextSignal }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const key = yield* requestKey(input.clientRequestId);
      const stoppedBy = callerThread(scope);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const stopped = yield* Effect.gen(function* () {
          const stopped = yield* threadManagement.dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            // Descendants are stopped below, under the same mode limit, not by the orchestrator.
            stopDelegatedTasks: false,
            reason,
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
          });
          // A retry with the same clientRequestId repeats only the stops that failed.
          yield* threadManagement.stopDelegatedTasks({
            threadId: input.threadId,
            commandId,
            reason,
            stoppedBy,
          });
          return stopped;
        }).pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              refusal === undefined
                ? stopFailed(error)
                : Effect.fail(
                    failure(
                      refusal.mode === "runtime"
                        ? "runtime_mode_escalation_denied"
                        : "interaction_mode_escalation_denied",
                      `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
                    ),
                  ),
            ),
          ),
        );
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const interrupt = (followRestart: boolean) =>
        threadManagement.interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            // A refused first stop leaves its command id rejected.
            operation: followRestart ? "thread-interrupt-restarted" : "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          followRestart,
          reason: agentStopReason(input.reason),
          ...(stoppedBy === undefined ? {} : { stoppedBy }),
        });
      const result = yield* interrupt(false).pipe(
        // A run that a restart cut off is stopped where it continues, as its wait follows it.
        Effect.filterOrElse(
          (stopped) => input.runId === undefined || stopped.type !== "already_terminal",
          () => interrupt(true),
        ),
        Effect.mapError((error) =>
          isThreadManagementError(error)
            ? threadManagementFailure(error)
            : failure(
                "orchestration_error",
                `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
        ),
      );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
    forceStopThread: Effect.fn("OrchestratorMcpService.forceStopThread")(function* (scope, input) {
      if (scope.thread !== undefined) {
        return yield* failure("capability_denied", "Force stop requires an external MCP client.");
      }
      const { limits, target } = yield* loadScopedThread(scope, input.threadId, []);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      return yield* threadManagement
        .forceStopThread({ threadId: input.threadId, runId: input.runId })
        .pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.gen(function* () {
              const refusal = yield* Ref.get(refused);
              if (refusal !== undefined) {
                yield* assertTargetWithinLimits(
                  limits,
                  { ...refusal, id: refusal.threadId },
                  scope.client,
                );
              }
              return yield* failure(
                error.reason === "superseded" ? "thread_not_interruptible" : "orchestration_error",
                error.message,
              );
            }),
          ),
        );
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | ServerConfig.ServerConfig
  | SecureRandom.SecureRandom
  | Digest.Digest
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
  | SqlClient.SqlClient
> = Layer.effect(OrchestratorMcpService, make);
