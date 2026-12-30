import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  COLD_LARGE_CONTEXT_TOKENS_THRESHOLD,
  HOT_THREAD_RUN_COUNT_THRESHOLD,
  LARGE_CONTEXT_TOKENS_THRESHOLD,
  evaluateThreadContextSignal,
  formatThreadContextGuardrailNote,
  shouldSurfaceThreadContextSignal,
} from "./ThreadContextGuard.ts";

const NOW_MS = Date.parse("2026-12-25T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW_MS + offsetMs);

const THREAD_ID = ThreadId.make("thread-guard-1");
const INSTANCE_ID = ProviderInstanceId.make("antigravity");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-1");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "gemini-4-neon" };

function makeRuns(
  count: number,
  options?: {
    readonly completedOffsetMs?: number;
    readonly startOrdinal?: number;
    readonly activeLast?: boolean;
    readonly providerThreadId?: ProviderThreadId;
  },
): Array<OrchestrationV2Run> {
  const start = options?.startOrdinal ?? 1;
  const ptId = options?.providerThreadId ?? PROVIDER_THREAD_ID;
  const completedOffset = options?.completedOffsetMs ?? -MINUTE_MS;
  return Array.from({ length: count }, (_, index) => {
    const ordinal = start + index;
    const isLast = index === count - 1;
    const active = isLast && options?.activeLast === true;
    return {
      id: RunId.make(`run-${ordinal}`),
      threadId: THREAD_ID,
      ordinal,
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
      providerThreadId: ptId,
      userMessageId: MessageId.make(`msg-${ordinal}`),
      rootNodeId: NodeId.make(`node-${ordinal}`),
      activeAttemptId: null,
      status: active ? "running" : "completed",
      requestedAt: at(completedOffset - (count - index) * MINUTE_MS),
      startedAt: at(completedOffset - (count - index) * MINUTE_MS),
      completedAt: active ? null : at(completedOffset - (count - 1 - index) * 10_000),
      checkpointId: null,
      contextHandoffId: null,
    };
  });
}

function makeProviderThread(
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread {
  return {
    id: PROVIDER_THREAD_ID,
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: INSTANCE_ID,
    providerSessionId: null,
    appThreadId: THREAD_ID,
    ownerNodeId: NodeId.make("node-1"),
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    createdAt: at(-10 * MINUTE_MS),
    updatedAt: at(-MINUTE_MS),
    ...overrides,
  };
}

describe("ThreadContextGuard", () => {
  it("stays quiet on fresh small warm threads", () => {
    const signal = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs: makeRuns(1, { completedOffsetMs: -30_000 }),
      providerThreads: [makeProviderThread()],
      providerTurns: [],
      nowMs: NOW_MS,
    });
    expect(signal).toEqual({
      runsOnSession: 1,
      usedTokens: null,
      idleSeconds: 30,
      cacheState: "warm",
      rolloverReasons: [],
    });
    expect(shouldSurfaceThreadContextSignal(signal)).toBe(false);
    expect(formatThreadContextGuardrailNote(signal)).toBeUndefined();
  });

  it("triggers hot_run_count baton-pass advisory at >= 5 warm runs even with modest context", () => {
    const signal = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs: makeRuns(HOT_THREAD_RUN_COUNT_THRESHOLD, { completedOffsetMs: -45_000 }),
      providerThreads: [
        makeProviderThread({ contextUsage: { usedTokens: 60_000, maxTokens: 1_000_000 } }),
      ],
      providerTurns: [],
      nowMs: NOW_MS,
    });
    expect(signal.runsOnSession).toBe(5);
    expect(signal.cacheState).toBe("warm");
    expect(signal.rolloverReasons).toEqual(["hot_run_count"]);
    expect(signal.advisory).toContain("freshContext: true");
    expect(shouldSurfaceThreadContextSignal(signal)).toBe(true);
    expect(formatThreadContextGuardrailNote(signal)).toContain("5 runs");
  });

  it("triggers large_context on warm threads at >= 120k tokens and cold_large_context at >= 150k when cold", () => {
    const warmLarge = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs: makeRuns(2, { completedOffsetMs: -60_000 }),
      providerThreads: [
        makeProviderThread({
          contextUsage: { usedTokens: LARGE_CONTEXT_TOKENS_THRESHOLD, maxTokens: 1_000_000 },
        }),
      ],
      providerTurns: [],
      nowMs: NOW_MS,
    });
    expect(warmLarge.cacheState).toBe("warm");
    expect(warmLarge.rolloverReasons).toEqual(["large_context"]);
    expect(warmLarge.advisory).toContain("Baton-pass suggested");

    const coldLarge = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs: makeRuns(3, { completedOffsetMs: -12 * MINUTE_MS }),
      providerThreads: [
        makeProviderThread({
          contextUsage: { usedTokens: COLD_LARGE_CONTEXT_TOKENS_THRESHOLD, maxTokens: 1_000_000 },
        }),
      ],
      providerTurns: [],
      nowMs: NOW_MS,
    });
    expect(coldLarge.cacheState).toBe("cold");
    expect(coldLarge.idleSeconds).toBe(720);
    expect(coldLarge.rolloverReasons).toEqual(["cold_large_context", "large_context"]);
    expect(coldLarge.advisory).toContain("Cold large context");
  });

  it("resets runsOnSession after a freshContext session boundary or completed compaction", () => {
    const runs = makeRuns(8, { completedOffsetMs: -MINUTE_MS });
    const compactionItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-compact-6"),
      threadId: THREAD_ID,
      runId: RunId.make("run-6"),
      nodeId: NodeId.make("node-6"),
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId: ProviderTurnId.make("turn-6"),
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "compaction",
      driver: ProviderDriverKind.make("antigravity"),
      status: "completed",
      title: "Context compacted",
      beforeTokenCount: 160_000,
      afterTokenCount: 24_000,
      startedAt: at(-3 * MINUTE_MS),
      completedAt: at(-3 * MINUTE_MS),
      updatedAt: at(-3 * MINUTE_MS),
    };
    const afterCompact = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs,
      providerThreads: [makeProviderThread({ contextUsage: { usedTokens: 35_000 } })],
      providerTurns: [],
      turnItems: [compactionItem],
      nowMs: NOW_MS,
    });
    expect(afterCompact.runsOnSession).toBe(2);
    expect(afterCompact.rolloverReasons).toEqual([]);

    const freshPtId = ProviderThreadId.make("pt-fresh");
    const afterFresh = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: freshPtId, providerInstanceId: INSTANCE_ID },
      runs: [
        ...makeRuns(6, { completedOffsetMs: -5 * MINUTE_MS }),
        ...makeRuns(2, {
          startOrdinal: 7,
          completedOffsetMs: -20_000,
          providerThreadId: freshPtId,
        }),
      ],
      providerThreads: [
        makeProviderThread({ id: freshPtId, firstRunOrdinal: 7, lastRunOrdinal: 8 }),
      ],
      providerTurns: [],
      nowMs: NOW_MS,
    });
    expect(afterFresh.runsOnSession).toBe(2);
    expect(afterFresh.rolloverReasons).toEqual([]);
  });

  it("uses explicit Claude promptCacheExpiresAt and supports includeUpcomingRun on pre-send checks", () => {
    const claudeTurn: OrchestrationV2ProviderTurn = {
      id: ProviderTurnId.make("claude-turn-4"),
      providerThreadId: PROVIDER_THREAD_ID,
      nodeId: NodeId.make("node-4"),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 4,
      status: "completed",
      startedAt: at(-6 * MINUTE_MS),
      completedAt: at(-6 * MINUTE_MS),
      tokenUsage: {
        usedTokens: 170_000,
        promptCacheExpiresAt: DateTime.formatIso(at(-MINUTE_MS)),
        updatedAt: DateTime.formatIso(at(-6 * MINUTE_MS)),
      },
    };
    const preSend = evaluateThreadContextSignal({
      thread: {
        activeProviderThreadId: PROVIDER_THREAD_ID,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      },
      runs: makeRuns(4, { completedOffsetMs: -6 * MINUTE_MS }),
      providerThreads: [makeProviderThread({ driver: ProviderDriverKind.make("claudeAgent") })],
      providerTurns: [claudeTurn],
      includeUpcomingRun: true,
      nowMs: NOW_MS,
    });
    expect(preSend.runsOnSession).toBe(5);
    expect(preSend.cacheState).toBe("cold");
    expect(preSend.rolloverReasons).toEqual([
      "cold_large_context",
      "large_context",
      "hot_run_count",
    ]);
  });

  it("reports 1 run after 6 runs with compaction on run 5 across full, tail-sliced, and callback inputs while excluding rolled-back and unstarted cancelled runs", () => {
    const runs = [
      ...makeRuns(6, { completedOffsetMs: -30_000 }),
      {
        ...makeRuns(1, { startOrdinal: 7, completedOffsetMs: -20_000 })[0]!,
        status: "rolled_back" as const,
      },
      {
        ...makeRuns(1, { startOrdinal: 8, completedOffsetMs: -10_000 })[0]!,
        status: "cancelled" as const,
        startedAt: null,
        completedAt: null,
      },
    ];
    const compactionOnRun5: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-compact-5"),
      threadId: THREAD_ID,
      runId: RunId.make("run-5"),
      nodeId: NodeId.make("node-5"),
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId: ProviderTurnId.make("turn-5"),
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "compaction",
      driver: ProviderDriverKind.make("antigravity"),
      status: "completed",
      title: "Context compacted",
      beforeTokenCount: 150_000,
      afterTokenCount: 25_000,
      startedAt: at(-2 * MINUTE_MS),
      completedAt: at(-2 * MINUTE_MS),
      updatedAt: at(-2 * MINUTE_MS),
    };
    const pt = makeProviderThread({ contextUsage: { usedTokens: 32_000 } });

    const fullSignal = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs,
      providerThreads: [pt],
      providerTurns: [],
      turnItems: [compactionOnRun5],
      nowMs: NOW_MS,
    });
    expect(fullSignal.runsOnSession).toBe(1);
    expect(fullSignal.rolloverReasons).toEqual([]);
    expect(formatThreadContextGuardrailNote(fullSignal)).toBeUndefined();

    // Tail slice containing only run 6..8 with authoritative lastCompactionRunOrdinal=5 also reports 1.
    const tailSignal = evaluateThreadContextSignal({
      thread: { activeProviderThreadId: PROVIDER_THREAD_ID, providerInstanceId: INSTANCE_ID },
      runs: runs.slice(5),
      providerThreads: [pt],
      providerTurns: [],
      lastCompactionRunOrdinal: 5,
      nowMs: NOW_MS,
    });
    expect(tailSignal.runsOnSession).toBe(1);
    expect(tailSignal.rolloverReasons).toEqual([]);
  });
});
