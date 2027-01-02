import { IsoDateTime, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelTiersConfig } from "@t3tools/contracts/modelTiers";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderQuotaPaceSnapshot } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  classifyHardLimitScope,
  isTierHandoffCommandId,
  planModelTierHardLimitHandoff,
} from "./ModelTierHandoff.ts";
import {
  autoDowngradeOnQuotaPressureFromSettings,
  resolveModelTierCandidate,
} from "./ModelTierResolution.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);

const NOW_ISO = "2026-12-28T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const primary = ProviderInstanceId.make("codex");
const backup = ProviderInstanceId.make("claudeAgent");
const lite = ProviderInstanceId.make("antigravity");

function makeProvider(
  instanceId: ProviderInstanceId,
  driver: string,
  models: ReadonlyArray<string>,
  patch: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW_ISO,
    slashCommands: [],
    skills: [],
    models: models.map((slug) => ({ name: slug, slug, isCustom: false, capabilities: null })),
    ...patch,
  };
}

const sampleModelTiers: ModelTiersConfig = {
  enabled: true,
  version: 2,
  tiers: {
    T1: {
      name: "Top",
      scenario: "Architecture & hard bugs",
      candidates: [
        { id: "c-codex", cost: "high", selection: { instanceId: primary, model: "gpt-6.1-sol" } },
        {
          id: "c-claude",
          cost: "high",
          selection: { instanceId: backup, model: "claude-opus-5-5" },
        },
      ],
      minRemainingPercent: 10,
      onExhausted: "downgrade",
    },
    T2: {
      name: "Ask",
      scenario: "Ask before downgrade",
      candidates: [
        { id: "c-only", cost: "high", selection: { instanceId: primary, model: "gpt-6.1-sol" } },
      ],
      minRemainingPercent: 10,
      onExhausted: "ask",
    },
    T3: {
      name: "Lite",
      scenario: "Last tier",
      candidates: [
        { id: "c-lite", cost: "low", selection: { instanceId: lite, model: "gemini-4-helium" } },
      ],
      minRemainingPercent: 10,
      onExhausted: "downgrade",
    },
  },
};

const providers = [
  makeProvider(primary, "codex", ["gpt-6.1-sol"]),
  makeProvider(backup, "claudeAgent", ["claude-opus-5-5"]),
  makeProvider(lite, "antigravity", ["gemini-4-helium"]),
];

describe("ModelTierResolution (#59)", () => {
  it.effect(
    "resolves two projects with different per-project order on the same pool and skips disabled candidates",
    () =>
      Effect.gen(function* () {
        const projectA = ProjectId.make("project-a");
        const projectB = ProjectId.make("project-b");
        const settings = decodeServerSettings({
          modelTiers: sampleModelTiers,
          projectSettingsOverrides: {
            [projectA]: { modelTierOverrides: { T1: { order: ["c-codex", "c-claude"] } } },
            [projectB]: {
              modelTierOverrides: {
                T1: { order: ["c-claude", "c-codex"], disabled: ["c-codex"] },
              },
            },
          },
        });

        const resA = yield* resolveModelTierCandidate({
          projectId: projectA,
          tier: "T1",
          settings,
          providers,
          nowMs: NOW_MS,
        });
        expect(resA.selection).toEqual({ instanceId: primary, model: "gpt-6.1-sol" });
        expect(resA.route.candidateId).toBe("c-codex");

        const resB = yield* resolveModelTierCandidate({
          projectId: projectB,
          tier: "T1",
          settings,
          providers,
          nowMs: NOW_MS,
        });
        expect(resB.selection).toEqual({ instanceId: backup, model: "claude-opus-5-5" });
        expect(resB.route.candidateId).toBe("c-claude");
      }),
  );

  it.effect("rejects unknown tier with available list and rejects policy version mismatch", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-err");
      const settings = decodeServerSettings({ modelTiers: sampleModelTiers });

      const unknownErr = yield* Effect.flip(
        resolveModelTierCandidate({
          projectId,
          tier: "T9",
          settings,
          providers,
          nowMs: NOW_MS,
        }),
      );
      expect(unknownErr.code).toBe("invalid_request");
      expect(unknownErr.message).toContain("T1");
      expect(unknownErr.message).toContain("T2");

      const versionErr = yield* Effect.flip(
        resolveModelTierCandidate({
          projectId,
          tier: "T1",
          policyVersion: 1,
          settings,
          providers,
          nowMs: NOW_MS,
        }),
      );
      expect(versionErr.code).toBe("invalid_request");
      expect(versionErr.message).toContain("mismatch");

      const disabledErr = yield* Effect.flip(
        resolveModelTierCandidate({
          projectId,
          tier: "T1",
          settings: decodeServerSettings({
            modelTiers: { ...sampleModelTiers, enabled: false },
          }),
          providers,
          nowMs: NOW_MS,
        }),
      );
      expect(disabledErr.code).toBe("invalid_request");
      expect(disabledErr.message).toContain("disabled");
    }),
  );

  it.effect(
    "auto-downgrades ask-policy tiers only under Auto Pace + auto_downgrade and only for quota exhaustion or low quota",
    () =>
      Effect.gen(function* () {
        const projectAdvisory = ProjectId.make("project-advisory");
        const projectAutoDowngrade = ProjectId.make("project-auto-downgrade");
        const baseSettings = decodeServerSettings({
          modelTiers: sampleModelTiers,
          coordinatorProfileId: "auto",
          quotaPacingActionMode: "advisory",
          providerInstances: {
            [lite]: { driver: "antigravity", enabled: true },
          },
          projectSettingsOverrides: {
            [projectAutoDowngrade]: { quotaPacingActionMode: "auto_downgrade" },
          },
        });

        expect(autoDowngradeOnQuotaPressureFromSettings(baseSettings, projectAdvisory)).toBe(false);
        expect(autoDowngradeOnQuotaPressureFromSettings(baseSettings, projectAutoDowngrade)).toBe(
          true,
        );

        // 1. Advisory mode: T2 (onExhausted: "ask") stays blocked on quota exhaustion.
        const advisoryErr = yield* Effect.flip(
          resolveModelTierCandidate({
            projectId: projectAdvisory,
            tier: "T2",
            settings: baseSettings,
            providers,
            quotaBlocks: [[primary, null]],
            nowMs: NOW_MS,
          }),
        );
        expect(advisoryErr.code).toBe("model_unavailable");
        expect(advisoryErr.message).toContain("(ask)");

        // 2. Auto Pace + auto_downgrade: T2 auto-downgrades to T3 on quota_exhausted.
        const downgradedExhausted = yield* resolveModelTierCandidate({
          projectId: projectAutoDowngrade,
          tier: "T2",
          settings: baseSettings,
          providers,
          quotaBlocks: [[primary, null]],
          nowMs: NOW_MS,
        });
        expect(downgradedExhausted.route.requestedTier).toBe("T2");
        expect(downgradedExhausted.route.resolvedTier).toBe("T3");
        expect(downgradedExhausted.route.downgraded).toBe(true);
        expect(downgradedExhausted.selection).toEqual({
          instanceId: lite,
          model: "gemini-4-helium",
        });

        // 3. Auto Pace + auto_downgrade: T2 auto-downgrades to T3 on low_quota (critical pace bucket).
        const criticalBucket = {
          bucketId: "default",
          label: "default",
          tier: "critical" as const,
          deltaPercent: -45,
          longWindow: null,
          shortWindow: null,
          shortWindowCapped: false,
          resetsAt: IsoDateTime.make("2026-12-28T15:00:00.000Z"),
          reason: "5h 余 5%",
        };
        const criticalSnapshot: ProviderQuotaPaceSnapshot = {
          providerInstanceId: primary,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          tier: "critical",
          primaryBucket: criticalBucket,
          buckets: [criticalBucket],
          tighterSubBuckets: [],
          checkedAt: IsoDateTime.make(NOW_ISO),
        };
        const downgradedLowQuota = yield* resolveModelTierCandidate({
          projectId: projectAutoDowngrade,
          tier: "T2",
          settings: baseSettings,
          providers,
          quotaPaceSnapshots: [criticalSnapshot],
          nowMs: NOW_MS,
        });
        expect(downgradedLowQuota.route.resolvedTier).toBe("T3");
        expect(downgradedLowQuota.route.downgraded).toBe(true);

        // 4. Non-quota skips (provider_unavailable, disabled, instance_mismatch) NEVER auto-downgrade an ask tier.
        const unavailableProviders = [
          makeProvider(primary, "codex", ["gpt-6.1-sol"], { installed: false }),
          makeProvider(backup, "claudeAgent", ["claude-opus-5-5"]),
          makeProvider(lite, "antigravity", ["gemini-4-helium"]),
        ];
        const unavailableErr = yield* Effect.flip(
          resolveModelTierCandidate({
            projectId: projectAutoDowngrade,
            tier: "T2",
            settings: baseSettings,
            providers: unavailableProviders,
            nowMs: NOW_MS,
          }),
        );
        expect(unavailableErr.code).toBe("model_unavailable");
        expect(unavailableErr.message).toContain("(ask)");

        const mismatchErr = yield* Effect.flip(
          resolveModelTierCandidate({
            projectId: projectAutoDowngrade,
            tier: "T2",
            providerInstanceId: backup,
            settings: baseSettings,
            providers,
            nowMs: NOW_MS,
          }),
        );
        expect(mismatchErr.code).toBe("model_unavailable");
        expect(mismatchErr.message).toContain("(ask)");

        // 5. Non-Auto profile (e.g. Balanced) ignores quotaPacingActionMode: "auto_downgrade".
        const balancedSettings = decodeServerSettings({
          modelTiers: sampleModelTiers,
          coordinatorProfileId: "balanced",
          quotaPacingActionMode: "auto_downgrade",
          providerInstances: {
            [lite]: { driver: "antigravity", enabled: true },
          },
        });
        expect(autoDowngradeOnQuotaPressureFromSettings(balancedSettings, projectAdvisory)).toBe(
          false,
        );
        const balancedErr = yield* Effect.flip(
          resolveModelTierCandidate({
            projectId: projectAdvisory,
            tier: "T2",
            settings: balancedSettings,
            providers,
            quotaBlocks: [[primary, null]],
            nowMs: NOW_MS,
          }),
        );
        expect(balancedErr.code).toBe("model_unavailable");
        expect(balancedErr.message).toContain("(ask)");
      }),
  );
});

describe("ModelTierHandoff (#59)", () => {
  it("keeps warm threads locked on transient 429 / overload and distinguishes model vs account hard limits", () => {
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "429",
          message: "Too many requests, retry in a moment.",
          retryable: true,
          resetAt: null,
        },
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "429",
          message: "Too many requests, retry shortly.",
          retryable: true,
          resetAt: "2026-12-28T12:00:45.000Z", // 45s transient window
        },
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "serverOverloaded",
          message: "Temporary capacity pressure.",
          retryable: true,
          resetAt: "2026-12-28T12:02:00.000Z", // 2m transient window
        },
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "429",
          message: "Rate limited until window resets.",
          retryable: false,
          resetAt: "2026-12-28T14:00:00.000Z", // 2h hard reset
        },
        NOW_MS,
      ),
    ).toBe("account");
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "quota_exceeded",
          message: "Weekly Claude Opus model quota reached.",
          retryable: false,
          resetAt: "2026-12-29T00:00:00.000Z",
        },
        NOW_MS,
      ),
    ).toBe("model");
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "seven_day_sonnet",
          message: "seven_day_sonnet limit reached.",
          retryable: false,
          resetAt: "2026-12-29T00:00:00.000Z",
        },
        NOW_MS,
      ),
    ).toBe("model");
    expect(
      classifyHardLimitScope(
        {
          class: "usage_limit",
          code: "quota_exceeded",
          message: "gemini-4-neon quota exhausted.",
          retryable: false,
          resetAt: "2026-12-29T00:00:00.000Z",
        },
        NOW_MS,
      ),
    ).toBe("model");
    // Generic brand names without specific sub-model identifiers must classify as account-scoped.
    for (const msg of [
      "Claude usage limit reached.",
      "Gemini quota reached.",
      "GPT usage limit reached.",
      "You have reached your usage limit.",
    ]) {
      expect(
        classifyHardLimitScope(
          {
            class: "usage_limit",
            code: "quota_exceeded",
            message: msg,
            retryable: false,
            resetAt: "2026-12-29T00:00:00.000Z",
          },
          NOW_MS,
        ),
      ).toBe("account");
    }
  });

  it("plans a single-shot idempotent hard-limit handoff command with anti-replay instructions", () => {
    const threadId = ThreadId.make("thread-tier-1");
    const failedRunId = RunId.make("run-failed-1");
    const failure = {
      class: "usage_limit" as const,
      code: "quota_exceeded",
      message: "You have reached your usage limit.",
      retryable: false,
      resetAt: "2026-12-29T00:00:00.000Z",
    };

    const plan = planModelTierHardLimitHandoff({
      threadId,
      failedRunId,
      modelTier: "T1",
      currentSelection: { instanceId: primary, model: "gpt-6.1-sol" },
      failure,
      alreadyHandedOff: false,
      modelTiers: sampleModelTiers,
      providers,
      nowMs: NOW_MS,
    });
    expect(plan.action).toBe("handoff");
    if (plan.action !== "handoff") return;
    expect(plan.toSelection).toEqual({ instanceId: backup, model: "claude-opus-5-5" });
    expect(plan.resolvedTier).toBe("T1");
    expect(plan.downgraded).toBe(false);
    expect(isTierHandoffCommandId(plan.command.commandId)).toBe(true);
    expect(plan.command.modelTierHandoffOfRunId).toBe(failedRunId);
    expect(plan.command.usageLimitContinuationOfRunId).toBeUndefined();
    expect(plan.command.text).toContain("NEVER replay side-effecting tool calls");

    // Second failure on same thread after already handing off once => stops (single-shot).
    const second = planModelTierHardLimitHandoff({
      threadId,
      failedRunId: RunId.make("run-failed-2"),
      modelTier: "T1",
      currentSelection: plan.toSelection,
      failure,
      alreadyHandedOff: true,
      modelTiers: sampleModelTiers,
      providers,
      nowMs: NOW_MS,
    });
    expect(second.action).toBe("none");
  });

  it("blocks with ask or exhausted (with retryAt) when policy forbids automatic downgrade", () => {
    const threadId = ThreadId.make("thread-tier-ask");
    const failedRunId = RunId.make("run-failed-ask");
    const failure = {
      class: "usage_limit" as const,
      code: "quota_exceeded",
      message: "Usage limit reached.",
      retryable: false,
      resetAt: "2026-12-29T00:00:00.000Z",
    };

    const askPlan = planModelTierHardLimitHandoff({
      threadId,
      failedRunId,
      modelTier: "T2",
      currentSelection: { instanceId: primary, model: "gpt-6.1-sol" },
      failure,
      alreadyHandedOff: false,
      modelTiers: sampleModelTiers,
      providers,
      nowMs: NOW_MS,
    });
    expect(askPlan.action).toBe("blocked");
    if (askPlan.action === "blocked") {
      expect(askPlan.reason).toBe("ask");
    }

    // With Auto Pace + auto_downgrade enabled, hard-limit recovery on T2 downgrades to T3.
    const autoDowngradePlan = planModelTierHardLimitHandoff({
      threadId,
      failedRunId,
      modelTier: "T2",
      currentSelection: { instanceId: primary, model: "gpt-6.1-sol" },
      failure,
      alreadyHandedOff: false,
      modelTiers: sampleModelTiers,
      autoDowngradeOnQuotaPressure: true,
      providers,
      nowMs: NOW_MS,
    });
    expect(autoDowngradePlan.action).toBe("handoff");
    if (autoDowngradePlan.action === "handoff") {
      expect(autoDowngradePlan.requestedTier).toBe("T2");
      expect(autoDowngradePlan.resolvedTier).toBe("T3");
      expect(autoDowngradePlan.downgraded).toBe(true);
      expect(autoDowngradePlan.toSelection).toEqual({
        instanceId: lite,
        model: "gemini-4-helium",
      });
    }

    const exhaustedPlan = planModelTierHardLimitHandoff({
      threadId,
      failedRunId,
      modelTier: "T3",
      currentSelection: { instanceId: lite, model: "gemini-4-helium" },
      failure,
      alreadyHandedOff: false,
      modelTiers: sampleModelTiers,
      providers,
      nowMs: NOW_MS,
    });
    expect(exhaustedPlan.action).toBe("blocked");
    if (exhaustedPlan.action === "blocked") {
      expect(exhaustedPlan.reason).toBe("exhausted");
    }
  });
});
