import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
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

export const HOT_THREAD_RUN_COUNT_THRESHOLD = 5;
export const LARGE_CONTEXT_TOKENS_THRESHOLD = 120_000;
export const COLD_LARGE_CONTEXT_TOKENS_THRESHOLD = 150_000;

const DEFAULT_CACHE_WARM_WINDOW_MS = 5 * 60_000;
const EXTENDED_CACHE_WARM_WINDOW_MS = 10 * 60_000;

function defaultCacheWarmWindowMs(driver: ProviderDriverKind | string | null | undefined): number {
  return driver === "antigravity" || driver === "codex"
    ? EXTENDED_CACHE_WARM_WINDOW_MS
    : DEFAULT_CACHE_WARM_WINDOW_MS;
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
 * Computes compact context-load and baton-pass signals for a thread's current uncompacted session.
 * Purely advisory: never blocks calls; guards against 15–20 run warm/cold prefix snowballing.
 */
export function evaluateThreadContextSignal(
  input: ThreadContextGuardInput,
): OrchestratorMcpThreadContextSignal {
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
    cacheState =
      idleSeconds * 1000 >= defaultCacheWarmWindowMs(activeProviderThread?.driver)
        ? "cold"
        : "warm";
  }

  const rolloverReasons: Array<ThreadContextRolloverReason> = [];
  if (
    cacheState === "cold" &&
    usedTokens !== null &&
    usedTokens >= COLD_LARGE_CONTEXT_TOKENS_THRESHOLD
  ) {
    rolloverReasons.push("cold_large_context");
  }
  if (usedTokens !== null && usedTokens >= LARGE_CONTEXT_TOKENS_THRESHOLD) {
    rolloverReasons.push("large_context");
  }
  if (runsOnSession >= HOT_THREAD_RUN_COUNT_THRESHOLD) {
    rolloverReasons.push("hot_run_count");
  }

  let advisory: string | undefined;
  if (rolloverReasons.includes("cold_large_context") && usedTokens !== null) {
    const idlePart = idleSeconds === null ? "" : `, idle ${formatCompactIdle(idleSeconds)}`;
    advisory = `Cold large context (~${formatCompactTokens(usedTokens)} tokens${idlePart}, ${runsOnSession} runs on session): summarize handoff and pass freshContext: true or start a new delegate_task instead of cold-rereading.`;
  } else if (rolloverReasons.length > 0) {
    const tokenPart = usedTokens === null ? "" : `, ~${formatCompactTokens(usedTokens)} ctx`;
    advisory = `Baton-pass suggested (${runsOnSession} runs on session${tokenPart}): summarize handoff and continue with freshContext: true or start a new delegate_task to prevent prefix snowballing.`;
  }

  return {
    runsOnSession: NonNegativeInt.make(runsOnSession),
    usedTokens: usedTokens === null ? null : NonNegativeInt.make(usedTokens),
    idleSeconds: idleSeconds === null ? null : NonNegativeInt.make(idleSeconds),
    cacheState,
    rolloverReasons,
    ...(advisory === undefined ? {} : { advisory }),
  };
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
