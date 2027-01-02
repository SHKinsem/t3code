import { IsoDateTime, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_COORDINATOR_PROMPTS } from "@t3tools/contracts/coordinatorProfiles";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderQuotaPaceSnapshot } from "@t3tools/contracts/quotaPacing";
import { COORDINATOR_SESSION_PROMPT } from "@t3tools/provider-core/server/coordinatorReadOnly";
import { formatQuotaPacingPromptBlock, quotaPacingSignature } from "@t3tools/shared/quotaPacing";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import { prepareCoordinatorPrompt, prepareQuotaPacingPrompt } from "./CoordinatorPrompt.ts";
import { manualActionContext } from "./ProjectManualActions.ts";

function makePaceSnapshot(
  instanceId: string,
  tier: ProviderQuotaPaceSnapshot["tier"],
  deltaPercent: number | null,
): ProviderQuotaPaceSnapshot {
  const bucket =
    tier === "unmeasured"
      ? {
          bucketId: "default",
          label: instanceId,
          tier,
          deltaPercent: null,
          longWindow: null,
          shortWindow: null,
          shortWindowCapped: false,
          resetsAt: null,
          reason: "no_usage_limits",
        }
      : {
          bucketId: "default",
          label: instanceId,
          tier,
          deltaPercent,
          longWindow: {
            id: "weekly",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: 50,
            remainingQuotaPercent: 50,
            remainingTimePercent: 50,
            deltaPercent: deltaPercent ?? 0,
            resetsAt: IsoDateTime.make("2026-12-31T00:00:00.000Z"),
            windowDurationMins: 10080,
          },
          shortWindow: null,
          shortWindowCapped: false,
          resetsAt: IsoDateTime.make("2026-12-31T00:00:00.000Z"),
          reason: `long_window_${tier}`,
        };
  return {
    providerInstanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(instanceId === "codex" ? "codex" : "antigravity"),
    displayName: instanceId === "codex" ? "Codex" : "Antigravity",
    tier,
    primaryBucket: bucket,
    buckets: [bucket],
    tighterSubBuckets: [],
    checkedAt: IsoDateTime.make("2026-12-28T12:00:00.000Z"),
  };
}

describe("CoordinatorPrompt zero-cache-break quota pacing (#80)", () => {
  it("keeps static COORDINATOR_SESSION_PROMPT free of dynamic quota pacing or hardcoded 120k thresholds", () => {
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("<quota_pacing>");
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("120k");
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("12 万");
    for (const prompt of Object.values(DEFAULT_COORDINATOR_PROMPTS)) {
      expect(prompt).not.toContain("12 万");
      expect(prompt).not.toContain("120k");
    }
  });

  it("injects <quota_pacing> only on turn 1, tier transitions, rebuilds, and manual->auto return", () => {
    const snapBalanced = [makePaceSnapshot("codex", "balanced", 0)];
    const sigBalanced = quotaPacingSignature("auto", snapBalanced);
    const blockBalanced = formatQuotaPacingPromptBlock(snapBalanced);

    // Turn 1: injects baseline.
    const t1 = prepareQuotaPacingPrompt({
      prior: undefined,
      rebuilt: false,
      mode: "auto",
      signature: sigBalanced,
      block: blockBalanced,
    });
    expect(t1.text).toContain("<quota_pacing");
    expect(t1.text).toContain("codex: balanced");

    // Turn 2: steady state with identical tier signature -> ZERO injection.
    const t2 = prepareQuotaPacingPrompt({
      prior: t1.state,
      rebuilt: false,
      mode: "auto",
      signature: sigBalanced,
      block: blockBalanced,
    });
    expect(t2.text).toBe("");

    // Turn 3: discrete tier transition balanced -> tight -> injects once.
    const snapTight = [makePaceSnapshot("codex", "tight", -22)];
    const sigTight = quotaPacingSignature("auto", snapTight);
    const blockTight = formatQuotaPacingPromptBlock(snapTight);
    const t3 = prepareQuotaPacingPrompt({
      prior: t2.state,
      rebuilt: false,
      mode: "auto",
      signature: sigTight,
      block: blockTight,
    });
    expect(t3.text).toContain("<quota_pacing");
    expect(t3.text).toContain("codex: tight");

    // Turn 4: rollover/compaction rebuild -> re-injects even with unchanged signature.
    const t4 = prepareQuotaPacingPrompt({
      prior: t3.state,
      rebuilt: true,
      mode: "auto",
      signature: sigTight,
      block: blockTight,
    });
    expect(t4.text).toContain("<quota_pacing");

    // Turn 5: manual preset overrides auto pace -> suppresses <quota_pacing> and labels override clearly.
    const t5Pacing = prepareQuotaPacingPrompt({
      prior: t4.state,
      rebuilt: false,
      mode: "manual",
      signature: sigTight,
      block: blockTight,
    });
    expect(t5Pacing.text).toBe("");
    const t5Strategy = prepareCoordinatorPrompt({
      guide: null,
      prior: { rules: [], strategy: "prev-auto-digest" },
      rebuilt: false,
      recentTurnsToKeep: 0,
      strategy: DEFAULT_COORDINATOR_PROMPTS.turbo,
      overridesAutoPace: true,
    });
    expect(t5Strategy.text).toContain("调度策略（手动覆盖当前自动配速）：");

    // Turn 6: switching back from manual -> auto re-injects <quota_pacing>.
    const t6 = prepareQuotaPacingPrompt({
      prior: t5Pacing.state,
      rebuilt: false,
      mode: "auto",
      signature: sigTight,
      block: blockTight,
    });
    expect(t6.text).toContain("<quota_pacing");
    expect(t6.text).toContain("codex: tight");
  });

  it.effect("persists quotaPacing state in ProjectContextService anchor across turns", () =>
    Effect.gen(function* () {
      const service = yield* ProjectContextService.ProjectContextService;
      const projectId = ProjectId.make("project-pacing-anchor");
      const key1 = "native-pacing-1:attempt-1";
      const key2 = "native-pacing-1:attempt-2";
      const key3 = "native-pacing-1:attempt-3";

      const snap1 = [makePaceSnapshot("codex", "turbo", 30)];
      const delivery1 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: key1,
        coordinator: {
          guide: null,
          strategy: DEFAULT_COORDINATOR_PROMPTS.auto,
          recentTurnsToKeep: 4,
          priorDeliveryKeys: [],
          quotaPacing: {
            mode: "auto",
            signature: quotaPacingSignature("auto", snap1),
            block: formatQuotaPacingPromptBlock(snap1),
          },
        },
      });
      expect(delivery1.quotaPacingUpdate).toContain("<quota_pacing");
      expect(delivery1.quotaPacingUpdate).toContain("codex: turbo");
      yield* service.recordPromptContextDelivery(delivery1.watermark);

      // Same tier on follow-up turn => empty tail update (zero cache break).
      const delivery2 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: key2,
        priorDeliveryKeys: [key1],
        coordinator: {
          guide: null,
          strategy: DEFAULT_COORDINATOR_PROMPTS.auto,
          recentTurnsToKeep: 4,
          priorDeliveryKeys: [key1],
          quotaPacing: {
            mode: "auto",
            signature: quotaPacingSignature("auto", snap1),
            block: formatQuotaPacingPromptBlock(snap1),
          },
        },
      });
      expect(delivery2.quotaPacingUpdate).toBe("");
      yield* service.recordPromptContextDelivery(delivery2.watermark);

      // Discrete tier jump => emits tail <quota_pacing>.
      const snap2 = [makePaceSnapshot("codex", "critical", -40)];
      const delivery3 = yield* service.preparePromptContextDelivery({
        projectId,
        deliveryKey: key3,
        priorDeliveryKeys: [key2, key1],
        coordinator: {
          guide: null,
          strategy: DEFAULT_COORDINATOR_PROMPTS.auto,
          recentTurnsToKeep: 4,
          priorDeliveryKeys: [key2, key1],
          quotaPacing: {
            mode: "auto",
            signature: quotaPacingSignature("auto", snap2),
            block: formatQuotaPacingPromptBlock(snap2),
          },
        },
      });
      expect(delivery3.quotaPacingUpdate).toContain("<quota_pacing");
      expect(delivery3.quotaPacingUpdate).toContain("codex: critical");
      yield* service.recordPromptContextDelivery(delivery3.watermark);
    }).pipe(
      Effect.provide(
        ProjectContextService.layer.pipe(
          Layer.provideMerge(
            Layer.effectDiscard(runMigrations()).pipe(
              Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        ),
      ),
    ),
  );
});

describe("ProjectManualActions model_tiers coalescing (#59)", () => {
  it("coalesces repeated model_tiers edits between turns into one single compact notice", () => {
    const baseMs = Date.parse("2026-12-28T12:00:00.000Z");
    const notice = (
      ordinal: number,
      action: "model_tiers" | "instructions",
      message: string,
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(`notice-${ordinal}`),
      threadId: ThreadId.make("thread-1"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: DateTime.makeUnsafe(baseMs + ordinal * 1000),
      completedAt: DateTime.makeUnsafe(baseMs + ordinal * 1000),
      updatedAt: DateTime.makeUnsafe(baseMs + ordinal * 1000),
      type: "system_notice",
      message,
      manualAction: action,
    });

    const xml = manualActionContext(
      [
        notice(1, "model_tiers", "项目模型分层配置已更新"),
        notice(2, "instructions", "Updated project instructions"),
        notice(3, "model_tiers", "项目模型分层配置已更新"),
        notice(4, "model_tiers", "项目模型分层配置已更新"),
      ],
      baseMs,
    );
    expect(xml).toContain("<project_manual_actions>");
    const jsonLine = xml.split("\n")[2]!;
    const parsed = JSON.parse(jsonLine) as Array<{ category: string; change: string }>;
    expect(parsed).toEqual([
      { category: "instructions", change: "Updated project instructions" },
      { category: "model_tiers", change: "项目模型分层配置已更新" },
    ]);
  });
});
