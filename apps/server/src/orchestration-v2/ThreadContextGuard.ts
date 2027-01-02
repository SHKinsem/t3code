import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
  type CoordinatorRolloverSettings,
} from "@t3tools/contracts/coordinatorRollover";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ThreadContextCacheState,
  ThreadContextRolloverReason,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadContextSignal } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import { latestContextUsage } from "./ContextUsage.ts";
import { resolveCoordinatorCacheTtlMs } from "./CoordinatorRollover.ts";

export const HOT_THREAD_RUN_COUNT_THRESHOLD = 5;

const WARM_TO_COLD_THRESHOLD_RATIO = 0.8;
const LARGE_WINDOW_FLOOR_RATIO = 0.25;
const SMALL_WINDOW_CEILING_RATIO = 0.7;
const MIN_DYNAMIC_THRESHOLD_TOKENS = 5_000;

export interface ThreadContextThresholds {
  readonly warmLargeContextTokens: number;
  readonly coldLargeContextTokens: number;
  readonly maxTokens: number | null;
}

/**
 * Computes dynamic high-context thresholds from:
 * 1. Effective global/project `coordinatorRollover` (`softThresholdTokens`, `hardThresholdRatio`),
 * 2. Model real context window `maxTokens` (and `autoCompactThreshold`) floor/ceiling bounds,
 * 3. Safe fallback to `coordinatorRollover.softThresholdTokens` when `maxTokens` is unknown.
 */
export function resolveThreadContextThresholds(input: {
  readonly maxTokens?: number | null | undefined;
  readonly autoCompactThreshold?: number | null | undefined;
  readonly rolloverSettings?: CoordinatorRolloverSettings | undefined;
}): ThreadContextThresholds {
  const settings = input.rolloverSettings ?? DEFAULT_COORDINATOR_ROLLOVER_SETTINGS;
  const softBase = Math.max(MIN_DYNAMIC_THRESHOLD_TOKENS, Math.round(settings.softThresholdTokens));
  const rawMax =
    input.maxTokens != null && Number.isFinite(input.maxTokens) && input.maxTokens > 0
      ? Math.round(input.maxTokens)
      : null;
  const rawAutoCompact =
    input.autoCompactThreshold != null &&
    Number.isFinite(input.autoCompactThreshold) &&
    input.autoCompactThreshold > 0
      ? Math.round(input.autoCompactThreshold)
      : null;

  const effectiveWindow =
    rawMax !== null && rawAutoCompact !== null
      ? Math.min(rawMax, rawAutoCompact)
      : (rawMax ?? rawAutoCompact);

  let coldLargeContextTokens = softBase;
  if (effectiveWindow !== null) {
    const ceilingRatio = Math.min(settings.hardThresholdRatio, SMALL_WINDOW_CEILING_RATIO);
    const windowCeiling = Math.max(
      MIN_DYNAMIC_THRESHOLD_TOKENS,
      Math.floor(effectiveWindow * ceilingRatio),
    );
    const windowFloor = Math.min(
      windowCeiling,
      Math.max(
        MIN_DYNAMIC_THRESHOLD_TOKENS,
        Math.floor(effectiveWindow * LARGE_WINDOW_FLOOR_RATIO),
      ),
    );
    coldLargeContextTokens = Math.min(windowCeiling, Math.max(windowFloor, softBase));
  }

  const warmLargeContextTokens = Math.max(
    MIN_DYNAMIC_THRESHOLD_TOKENS,
    Math.floor(coldLargeContextTokens * WARM_TO_COLD_THRESHOLD_RATIO),
  );

  return {
    warmLargeContextTokens,
    coldLargeContextTokens,
    maxTokens: rawMax,
  };
}

/**
 * Resolves the prompt-cache warm TTL window in milliseconds, unifying ThreadContextGuard
 * with CoordinatorRollover: explicit provider telemetry TTL first, otherwise
 * `resolveCoordinatorCacheTtlMs(driver, rolloverSettings)`.
 */
export function resolveThreadContextWarmWindowMs(input: {
  readonly driver: ProviderDriverKind | null | undefined;
  readonly promptCacheTtlMs?: number | null | undefined;
  readonly rolloverSettings?: CoordinatorRolloverSettings | undefined;
}): number {
  if (
    input.promptCacheTtlMs != null &&
    Number.isFinite(input.promptCacheTtlMs) &&
    input.promptCacheTtlMs > 0
  ) {
    return Math.round(input.promptCacheTtlMs);
  }
  return resolveCoordinatorCacheTtlMs(
    input.driver,
    input.rolloverSettings ?? DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
  );
}

function isTerminalStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return `${tokens}`;
}

function formatCompactIdle(idleSeconds: number): string {
  if (idleSeconds >= 3600) {
    const hours = Math.floor(idleSeconds / 3600);
    const minutes = Math.floor((idleSeconds % 3600) / 60);
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  if (idleSeconds >= 60) {
    return `${Math.floor(idleSeconds / 60)}m`;
  }
  return `${idleSeconds}s`;
}

export interface ThreadContextGuardInput {
  readonly thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "activeProviderThreadId" | "providerInstanceId"
  >;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
  /** Effective global/project coordinatorRollover settings for dynamic thresholds and cache TTL. */
  readonly rolloverSettings?: CoordinatorRolloverSettings | undefined;
  /**
   * Optional authoritative ordinal of the latest valid completed compaction run on the active
   * provider session (used when `runs` is a tail slice that omits older runs).
   */
  readonly lastCompactionRunOrdinal?: number | undefined;
  /**
   * Optional authoritative count of executed, non-rolled-back runs on the active provider session
   * after the latest valid compaction (takes precedence over counting `runs` directly).
   */
  readonly sessionRunCount?: number | undefined;
  /** True ONLY when evaluating immediately for a genuinely new run (never for steer or retry). */
  readonly includeUpcomingRun?: boolean | undefined;
  readonly nowMs: number;
}

export interface ThreadContextGuardEvaluation {
  readonly signal: OrchestratorMcpThreadContextSignal;
  readonly thresholds: ThreadContextThresholds;
}

/**
 * Counts actual executed runs (excluding rolled-back and never-started cancelled runs) on the
 * active provider session after the latest valid completed compaction.
 */
export function countRunsSinceLastCompaction(input: {
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
  readonly lastCompactionRunOrdinal?: number | undefined;
}): {
  readonly effectiveStartOrdinal: number;
  readonly sessionRuns: ReadonlyArray<OrchestrationV2Run>;
} {
  const sessionStartOrdinal = input.activeProviderThread?.firstRunOrdinal ?? 1;
  const runOrdinalById = new Map<string, number>();
  for (const run of input.runs) {
    if (run.status !== "rolled_back" && (run.status !== "cancelled" || run.startedAt !== null)) {
      runOrdinalById.set(run.id, run.ordinal);
    }
  }

  let lastCompactionOrdinal =
    input.lastCompactionRunOrdinal !== undefined &&
    input.lastCompactionRunOrdinal >= sessionStartOrdinal
      ? input.lastCompactionRunOrdinal
      : 0;
  if (input.turnItems !== undefined) {
    for (const item of input.turnItems) {
      if (item.type !== "compaction" || item.status !== "completed" || item.runId === null) {
        continue;
      }
      if (
        input.activeProviderThread !== undefined &&
        item.providerThreadId !== input.activeProviderThread.id
      ) {
        continue;
      }
      const ordinal = runOrdinalById.get(item.runId);
      if (
        ordinal !== undefined &&
        ordinal >= sessionStartOrdinal &&
        ordinal > lastCompactionOrdinal
      ) {
        lastCompactionOrdinal = ordinal;
      }
    }
  }

  const effectiveStartOrdinal =
    lastCompactionOrdinal >= sessionStartOrdinal ? lastCompactionOrdinal + 1 : sessionStartOrdinal;

  const sessionRuns = input.runs.filter(
    (run) =>
      run.ordinal >= effectiveStartOrdinal &&
      run.status !== "rolled_back" &&
      (run.status !== "cancelled" || run.startedAt !== null) &&
      (input.activeProviderThread === undefined ||
        run.providerThreadId === null ||
        run.providerThreadId === input.activeProviderThread.id),
  );
  return { effectiveStartOrdinal, sessionRuns };
}

/**
 * Evaluates context-load signals along with the dynamic thresholds applied for this thread.
 */
export function evaluateThreadContextGuard(
  input: ThreadContextGuardInput,
): ThreadContextGuardEvaluation {
  const activeProviderThread =
    input.thread.activeProviderThreadId === null
      ? undefined
      : input.providerThreads.find(
          (candidate) => candidate.id === input.thread.activeProviderThreadId,
        );

  const { sessionRuns } = countRunsSinceLastCompaction({
    activeProviderThread,
    runs: input.runs,
    turnItems: input.turnItems,
    lastCompactionRunOrdinal: input.lastCompactionRunOrdinal,
  });

  const baseRunsOnSession =
    input.sessionRunCount !== undefined
      ? Math.max(0, Math.round(input.sessionRunCount))
      : sessionRuns.length;
  const runsOnSession = baseRunsOnSession + (input.includeUpcomingRun === true ? 1 : 0);

  const telemetry = latestContextUsage(activeProviderThread, input.providerTurns);
  const usedTokens = telemetry.usedTokens;
  const thresholds = resolveThreadContextThresholds({
    maxTokens: telemetry.maxTokens,
    autoCompactThreshold: telemetry.autoCompactThreshold,
    rolloverSettings: input.rolloverSettings,
  });

  const hasActiveRun = sessionRuns.some((run) => !isTerminalStatus(run.status));
  let latestCompletedMs: number | null = null;
  for (const run of sessionRuns) {
    if (run.status !== "completed" || run.completedAt === null) continue;
    const completedMs = DateTime.toEpochMillis(run.completedAt);
    if (latestCompletedMs === null || completedMs > latestCompletedMs) {
      latestCompletedMs = completedMs;
    }
  }

  const idleSeconds = hasActiveRun
    ? 0
    : latestCompletedMs === null
      ? null
      : Math.max(0, Math.floor((input.nowMs - latestCompletedMs) / 1000));

  let cacheState: ThreadContextCacheState = "unknown";
  if (telemetry.promptCacheExpiresAt !== null) {
    const expiresMs = Date.parse(telemetry.promptCacheExpiresAt);
    if (Number.isFinite(expiresMs)) {
      cacheState = input.nowMs >= expiresMs ? "cold" : "warm";
    }
  } else if (hasActiveRun) {
    cacheState = runsOnSession > 0 ? "warm" : "unknown";
  } else if (idleSeconds !== null) {
    const warmWindowMs = resolveThreadContextWarmWindowMs({
      driver: activeProviderThread?.driver,
      promptCacheTtlMs: telemetry.promptCacheTtlMs,
      rolloverSettings: input.rolloverSettings,
    });
    cacheState = idleSeconds * 1000 >= warmWindowMs ? "cold" : "warm";
  }

  const rolloverReasons: Array<ThreadContextRolloverReason> = [];
  if (
    cacheState === "cold" &&
    usedTokens !== null &&
    usedTokens >= thresholds.coldLargeContextTokens
  ) {
    rolloverReasons.push("cold_large_context");
  }
  if (usedTokens !== null && usedTokens >= thresholds.warmLargeContextTokens) {
    rolloverReasons.push("large_context");
  }
  if (runsOnSession >= HOT_THREAD_RUN_COUNT_THRESHOLD) {
    rolloverReasons.push("hot_run_count");
  }

  const formatContextDetail = (tokens: number) =>
    thresholds.maxTokens !== null && thresholds.maxTokens > 0
      ? `${formatCompactTokens(tokens)}/${formatCompactTokens(thresholds.maxTokens)} (${Math.round((tokens / thresholds.maxTokens) * 100)}%)`
      : `${formatCompactTokens(tokens)} tokens`;

  let advisory: string | undefined;
  if (rolloverReasons.includes("cold_large_context") && usedTokens !== null) {
    const idlePart = idleSeconds === null ? "" : `, idle ${formatCompactIdle(idleSeconds)}`;
    advisory = `Cold large context (~${formatContextDetail(usedTokens)}${idlePart}, ${runsOnSession} runs on session): summarize handoff and pass freshContext: true or start a new delegate_task instead of cold-rereading.`;
  } else if (rolloverReasons.length > 0) {
    const tokenPart = usedTokens === null ? "" : `, ~${formatContextDetail(usedTokens)} ctx`;
    advisory = `Baton-pass suggested (${runsOnSession} runs on session${tokenPart}): summarize handoff and continue with freshContext: true or start a new delegate_task to prevent prefix snowballing.`;
  }

  return {
    thresholds,
    signal: {
      runsOnSession: NonNegativeInt.make(runsOnSession),
      usedTokens: usedTokens === null ? null : NonNegativeInt.make(usedTokens),
      idleSeconds: idleSeconds === null ? null : NonNegativeInt.make(idleSeconds),
      cacheState,
      rolloverReasons,
      ...(advisory === undefined ? {} : { advisory }),
    },
  };
}

/**
 * Computes compact context-load and baton-pass signals for a thread's current uncompacted session.
 * Purely advisory: never blocks calls; guards against warm/cold prefix snowballing.
 */
export function evaluateThreadContextSignal(
  input: ThreadContextGuardInput,
): OrchestratorMcpThreadContextSignal {
  return evaluateThreadContextGuard(input).signal;
}

/** True when a thread's context load is non-trivial enough to surface on MCP read/send/status results. */
export function shouldSurfaceThreadContextSignal(
  signal: OrchestratorMcpThreadContextSignal,
): boolean {
  return (
    signal.rolloverReasons.length > 0 || signal.usedTokens !== null || signal.runsOnSession >= 2
  );
}

/** Compact one-line guardrail suffix for delegated task completion wakes when a threshold trips. */
export function formatThreadContextGuardrailNote(
  signal: OrchestratorMcpThreadContextSignal,
): string | undefined {
  if (signal.rolloverReasons.length === 0) return undefined;
  const parts = [`${signal.runsOnSession} runs`];
  if (signal.usedTokens !== null) parts.push(`~${formatCompactTokens(signal.usedTokens)} ctx`);
  if (signal.idleSeconds !== null && signal.idleSeconds > 0) {
    parts.push(`idle ${formatCompactIdle(signal.idleSeconds)}`);
  }
  if (signal.cacheState !== "unknown") parts.push(`${signal.cacheState} cache`);
  return `[Context guardrail: ${parts.join(", ")}. Summarize and use freshContext: true or a new delegate_task for follow-ups]`;
}
