import type { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorContextStatus } from "@t3tools/contracts/coordinatorRollover";
import {
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_IDLE_COMPACTION_IDLE_MINUTES,
  DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  COMPACTION_SUGGESTION_MIN_TOKENS,
  resumeCompactionAvailableAtMs,
} from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { isActiveRun } from "./CommandPolicy.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import { latestContextUsage, type LatestContextUsage } from "./ContextUsage.ts";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CACHE_EXPIRY_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const CACHE_EXPIRY_LEAD_MS = 2 * 60_000;

// Idle-threshold compaction waits for the user/server configured idle duration
// (`idleCompactionIdleMinutes`), strictly decoupled from process idle release timeouts.
const IDLE_THRESHOLD_MIN_TOKENS = DEFAULT_IDLE_COMPACTION_MIN_TOKENS;
const IDLE_THRESHOLD_CONTEXT_RATIO = 0.6;
const IDLE_THRESHOLD_AUTOCOMPACT_RATIO = 0.75;
const IDLE_THRESHOLD_DEFAULT_WAIT_MS = DEFAULT_IDLE_COMPACTION_IDLE_MINUTES * 60_000;
const DEFAULT_RESUMABLE_SESSION_IDLE_TIMEOUT_MS = 2 * 60_000;
/** Shared with AntigravityAdapter so runtime release and idle-compact never drift apart. */
export const ANTIGRAVITY_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const IDLE_THRESHOLD_WINDOW_MS = 10 * 60_000;

const CLAUDE_SESSION_CRON_TASK_PREFIX = "claude-session-cron:";

// ScheduleWakeup and session crons live only in the Claude process without
// blocking process replacement. An owed subagent wake is a background_task too; owed command
// and monitor wakes keep their kind, so IdleCompactionService asks the live session.
function blocksIdleCompaction(
  task: Pick<OrchestrationV2PendingBackgroundTask, "taskId" | "kind">,
): boolean {
  return (
    task.kind === "background_task" ||
    (task.kind === "command" && task.taskId.startsWith(CLAUDE_SESSION_CRON_TASK_PREFIX))
  );
}

function latestTokenUsage(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
) {
  return providerTurns
    .filter((turn) => turn.providerThreadId === providerThreadId && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
}

/**
 * A request served fully from cache creates no cache entry and reports no TTL, but it still
 * refreshes the cache. That expiry is unknown, so it is null.
 */
function promptCacheEndMs(usage: ReturnType<typeof latestTokenUsage>): number | null {
  const endMs = Date.parse(usage?.promptCacheExpiresAt ?? "");
  return Number.isFinite(endMs) ? endMs : null;
}

export function isPromptCacheWarm(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
  nowMs: number,
): boolean {
  const endMs = promptCacheEndMs(latestTokenUsage(providerTurns, providerThreadId));
  return endMs !== null && nowMs < endMs;
}

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

export interface IdleCompactionWindowOptions {
  /**
   * Active runtime idle timeout for non-native ACP processes (used only as an upper bound so
   * we never cold-start an exited ACP process; never pulls the idle wait earlier).
   */
  readonly sessionIdleTimeoutMs?: number | undefined;
  readonly minThresholdTokens?: number | undefined;
  readonly minThresholdRatio?: number | undefined;
  /** Idle wait duration before idle-threshold compaction fires (decoupled from sessionIdleTimeoutMs). */
  readonly idleWaitMs?: number | undefined;
  /** Allows cache-TTL providers (e.g. Claude) at 50k–199k tokens to compact after idleWaitMs. */
  readonly crossProviderIdleThreshold?: boolean | undefined;
}

/** Shared options builder so IdleCompactionService and Orchestrator apply identical eligibility. */
export function idleCompactionOptionsFromSettings(
  settings: Pick<ServerSettings, "idleCompactionMinTokens" | "idleCompactionIdleMinutes">,
  options?: { readonly sessionIdleTimeoutMs?: number | undefined },
): IdleCompactionWindowOptions {
  return {
    ...(options?.sessionIdleTimeoutMs === undefined
      ? {}
      : { sessionIdleTimeoutMs: options.sessionIdleTimeoutMs }),
    minThresholdTokens: settings.idleCompactionMinTokens,
    idleWaitMs: settings.idleCompactionIdleMinutes * 60_000,
    crossProviderIdleThreshold: true,
  };
}

export interface IdleCompactionWindow {
  readonly hasNativeBackgroundWork: boolean;
  readonly runId: IdleCompactionRecords["runs"][number]["id"];
  readonly startMs: number;
  readonly endMs: number;
  readonly reason: "beforeCacheExpires" | "idleThreshold";
}

export function defaultSessionIdleTimeoutMs(driver: ProviderDriverKind | string): number {
  return driver === "antigravity"
    ? ANTIGRAVITY_SESSION_IDLE_TIMEOUT_MS
    : DEFAULT_RESUMABLE_SESSION_IDLE_TIMEOUT_MS;
}

export function driverSupportsNativeCompactionFallback(driver: string | undefined): boolean {
  return driver === "claudeAgent" || driver === "codex";
}

export function providerAdvertisesCompact(
  provider: Pick<ServerProvider, "slashCommands" | "workspaceSnapshots"> | undefined,
): boolean {
  if (provider === undefined) return false;
  if (provider.slashCommands.some((command) => command.name.trim().toLowerCase() === "compact")) {
    return true;
  }
  return (
    provider.workspaceSnapshots?.some((snapshot) =>
      snapshot.slashCommands.some((command) => command.name.trim().toLowerCase() === "compact"),
    ) ?? false
  );
}

/**
 * Coordinator threads with Rollover enabled defer to CoordinatorRolloverService once the cache
 * is already cold or a rollover trigger (manual / hard_limit / cold_cache_threshold) is active.
 */
export function shouldDeferIdleCompactionToRollover(
  status: Pick<
    CoordinatorContextStatus,
    "isCoordinator" | "effectiveSettings" | "rolloverReason" | "cacheState"
  > | null,
): boolean {
  return (
    status !== null &&
    status.isCoordinator &&
    status.effectiveSettings.enabled &&
    (status.rolloverReason !== null || status.cacheState === "cold")
  );
}

/**
 * Resolves the idle-threshold token floor: explicit `minThresholdTokens` takes priority over native
 * `autoCompactThreshold`, optional `minThresholdRatio` can tighten it, and omitted config defaults
 * to `DEFAULT_IDLE_COMPACTION_MIN_TOKENS` capped by smaller native limits.
 */
export function resolveIdleCompactionThresholdTokens(
  usage: LatestContextUsage,
  options?: IdleCompactionWindowOptions,
): number {
  const explicitMinTokens =
    options?.minThresholdTokens !== undefined &&
    Number.isFinite(options.minThresholdTokens) &&
    options.minThresholdTokens > 0
      ? Math.round(options.minThresholdTokens)
      : undefined;
  const explicitRatio =
    options?.minThresholdRatio !== undefined &&
    Number.isFinite(options.minThresholdRatio) &&
    options.minThresholdRatio > 0
      ? options.minThresholdRatio
      : undefined;

  if (explicitMinTokens !== undefined) {
    if (explicitRatio !== undefined && usage.maxTokens !== null) {
      return Math.min(explicitMinTokens, Math.floor(usage.maxTokens * explicitRatio));
    }
    return explicitMinTokens;
  }

  let threshold = IDLE_THRESHOLD_MIN_TOKENS;
  if (usage.autoCompactThreshold !== null) {
    threshold = Math.min(
      threshold,
      Math.floor(usage.autoCompactThreshold * IDLE_THRESHOLD_AUTOCOMPACT_RATIO),
    );
  }
  const ratio = explicitRatio ?? IDLE_THRESHOLD_CONTEXT_RATIO;
  if (usage.maxTokens !== null) {
    threshold = Math.min(threshold, Math.floor(usage.maxTokens * ratio));
  }
  return threshold;
}

function exceedsIdleThreshold(
  usage: LatestContextUsage,
  options?: IdleCompactionWindowOptions,
): boolean {
  if (usage.usedTokens === null) return false;
  return usage.usedTokens >= resolveIdleCompactionThresholdTokens(usage, options);
}

/**
 * Returns when an idle thread should compact, or null: before `promptCacheExpiresAt` for
 * cache-TTL providers (Claude), or after an idle wait shorter than the session idle timeout.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  options?: IdleCompactionWindowOptions,
): IdleCompactionWindow | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (
    thread.lineage.sideChat === true ||
    thread.lineage.workflowStep === true ||
    isProviderNativeSubagentThread(thread)
  )
    return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  // A completed run that lost awaited background work waits for its restart-continuation note.
  if (latestRun === null || runOutcome(latestRun) !== "completed" || latestRun.completedAt === null)
    return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  // Delegated children report later as their own message, so they never count as native work.
  const pendingNativeBackgroundWork = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems: turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
    activeProviderThreadId: thread.activeProviderThreadId,
  });
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    pendingNativeBackgroundWork.some(blocksIdleCompaction)
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this provider session.
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;

  const usage = latestContextUsage(providerThread, providerTurns);
  if (usage.usedTokens === null) return null;

  const completedMs = DateTime.toEpochMillis(latestRun.completedAt);
  const configuredWaitMs =
    options?.idleWaitMs !== undefined &&
    Number.isFinite(options.idleWaitMs) &&
    options.idleWaitMs > 0
      ? options.idleWaitMs
      : IDLE_THRESHOLD_DEFAULT_WAIT_MS;

  if (providerThread.driver === "claudeAgent" || usage.promptCacheExpiresAt !== null) {
    const expiresAt = usage.promptCacheExpiresAt;
    const endMs = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
    const hasFutureExpiry = Number.isFinite(endMs) && nowMs < endMs;
    if (usage.usedTokens >= MIN_CACHE_EXPIRY_CONTEXT_TOKENS) {
      // A request served fully from cache creates no cache entry and reports no
      // TTL, but it still refreshes the cache. Treat it as unknown unless cross-provider fallback is enabled.
      if (hasFutureExpiry) {
        return {
          runId: latestRun.id,
          hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
          startMs: endMs - CACHE_EXPIRY_LEAD_MS,
          endMs,
          reason: "beforeCacheExpires",
        };
      }
      if (options?.crossProviderIdleThreshold !== true) return null;
    } else if (options?.crossProviderIdleThreshold !== true) {
      return null;
    } else if (!exceedsIdleThreshold(usage, options)) {
      return null;
    } else if (hasFutureExpiry && endMs - completedMs >= configuredWaitMs) {
      // Long prompt caches (e.g. 1h) stay warm past the idle wait; compact right before expiry.
      return {
        runId: latestRun.id,
        hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
        startMs: endMs - CACHE_EXPIRY_LEAD_MS,
        endMs,
        reason: "beforeCacheExpires",
      };
    }

    const startMs = completedMs + configuredWaitMs;
    const fallbackEndMs = startMs + IDLE_THRESHOLD_WINDOW_MS;
    if (nowMs >= fallbackEndMs) return null;
    return {
      runId: latestRun.id,
      hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
      startMs,
      endMs: fallbackEndMs,
      reason: "idleThreshold",
    };
  }

  if (!exceedsIdleThreshold(usage, options)) return null;
  const startMs = completedMs + configuredWaitMs;
  const defaultEndMs = startMs + IDLE_THRESHOLD_WINDOW_MS;
  // Native resumable drivers (Claude, Codex) compact cleanly across process idle release, so
  // their idle compaction wait is completely independent of process idle timeouts. Non-native
  // ACP runtimes (e.g. Antigravity) still never pull `startMs` earlier, and cap `endMs` at the
  // process idle timeout so an already-exited ACP process is never cold-started just to compact.
  if (driverSupportsNativeCompactionFallback(providerThread.driver)) {
    if (nowMs >= defaultEndMs) return null;
    return {
      runId: latestRun.id,
      hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
      startMs,
      endMs: defaultEndMs,
      reason: "idleThreshold",
    };
  }
  const sessionIdleTimeoutMs =
    options?.sessionIdleTimeoutMs ?? defaultSessionIdleTimeoutMs(providerThread.driver);
  if (!Number.isFinite(sessionIdleTimeoutMs) || sessionIdleTimeoutMs <= 0) return null;
  const endMs = Math.min(defaultEndMs, completedMs + sessionIdleTimeoutMs);
  if (startMs >= endMs || nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
    startMs,
    endMs,
    reason: "idleThreshold",
  };
}

/**
 * Whether a client's "When you return" compaction came from a copy of the thread that is behind:
 * the thread is busy, or the run that ended last left a conversation that is small or still
 * cached, so an up-to-date client would have sent the message as is. Reads only that run, which a
 * dispatch always loads; a run without usage, such as a failed compaction, proves nothing.
 */
export function isStaleReturnCompaction(
  {
    thread,
    runs,
    attempts,
    providerTurns,
  }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts" | "providerTurns">,
  nowMs: number,
): boolean {
  if (runs.some((run) => run.status === "queued" || isActiveRun(run))) return true;
  const latestRun = runs
    .filter((run) => run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || runRanAfter(run, latest) ? run : latest),
      null,
    );
  // A rewound run's usage describes context the conversation dropped.
  if (latestRun === null || latestRun.status === "rolled_back") return false;
  const attemptIds = new Set(
    attempts.filter((attempt) => attempt.runId === latestRun.id).map((attempt) => attempt.id),
  );
  const usage = providerTurns
    .filter(
      (turn) =>
        turn.providerThreadId === thread.activeProviderThreadId &&
        turn.runAttemptId !== null &&
        attemptIds.has(turn.runAttemptId),
    )
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .reduce<(typeof providerTurns)[number]["tokenUsage"]>(
      (latest, candidate) =>
        latest === undefined || Date.parse(candidate.updatedAt) >= Date.parse(latest.updatedAt)
          ? candidate
          : latest,
      undefined,
    );
  if (usage === undefined) return false;
  if (usage.usedTokens < MIN_CACHE_EXPIRY_CONTEXT_TOKENS) return true;
  const availableAt = resumeCompactionAvailableAtMs({ provider: "claudeAgent", ...usage });
  return availableAt !== null && nowMs < availableAt;
}
