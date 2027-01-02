import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { QuotaPaceTier } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS,
  evaluateBucketQuotaPace,
  evaluateProviderQuotaPace,
  formatQuotaPacingPromptBlock,
  quotaPaceBucketForModel,
  quotaPaceBucketKey,
  quotaPacingSignature,
} from "./quotaPacing.ts";

const NOW_MS = Date.parse("2027-01-02T12:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const iso = (ms: number) => IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId" | "driver"> & {
    readonly instanceId: string;
    readonly driver: string;
  },
): ServerProvider {
  const { instanceId, driver, ...rest } = overrides;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: iso(NOW_MS),
    models: [],
    slashCommands: [],
    skills: [],
    ...rest,
  };
}

describe("quotaPacing", () => {
  it("computes turbo when 7d weekly surplus >= +15% and 5h session window is healthy", () => {
    const provider = makeProvider({
      instanceId: "codex",
      driver: "codex",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 20, // 80% remaining
            resetsAt: iso(NOW_MS + 3 * HOUR_MS), // 60% time remaining -> delta +20%
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 20, // 80% remaining
            resetsAt: iso(NOW_MS + 3.5 * DAY_MS), // 50% time remaining -> delta +30%
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    });
    const snapshot = evaluateProviderQuotaPace({ provider, nowMs: NOW_MS });
    expect(snapshot.tier).toBe("turbo");
    expect(snapshot.primaryBucket?.shortWindowCapped).toBe(false);
    expect(snapshot.primaryBucket?.deltaPercent).toBe(30);
  });

  it("caps turbo down to tight/critical when 5h short window approaches 429 exhaustion", () => {
    const tightShort = makeProvider({
      instanceId: "codex",
      driver: "codex",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 84, // 16% remaining <= 20%
            resetsAt: iso(NOW_MS + 2 * HOUR_MS), // 40% time remaining -> delta -24%
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 15, // 85% remaining
            resetsAt: iso(NOW_MS + 3.5 * DAY_MS), // 50% time remaining -> delta +35%
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    });
    const tightSnapshot = evaluateProviderQuotaPace({ provider: tightShort, nowMs: NOW_MS });
    expect(tightSnapshot.tier).toBe("tight");
    expect(tightSnapshot.primaryBucket?.shortWindowCapped).toBe(true);

    const criticalShort = makeProvider({
      instanceId: "codex",
      driver: "codex",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 95, // 5% remaining <= 8%
            resetsAt: iso(NOW_MS + HOUR_MS),
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 10,
            resetsAt: iso(NOW_MS + 3 * DAY_MS),
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    });
    const criticalSnapshot = evaluateProviderQuotaPace({ provider: criticalShort, nowMs: NOW_MS });
    expect(criticalSnapshot.tier).toBe("critical");
    expect(criticalSnapshot.primaryBucket?.shortWindowCapped).toBe(true);
  });

  it("does not false-alarm when 5h short window resets imminently with > 8% remaining", () => {
    const bucket = evaluateBucketQuotaPace({
      bucketId: "default",
      label: "default",
      nowMs: NOW_MS,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 85, // 15% remaining, but resets in 3 minutes
          resetsAt: iso(NOW_MS + 3 * MINUTE_MS),
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: iso(NOW_MS + 3.5 * DAY_MS),
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    });
    expect(bucket.tier).toBe("turbo");
    expect(bucket.shortWindowCapped).toBe(false);
  });

  it("applies hysteresis bands to prevent boundary flapping across turbo/tight/critical", () => {
    const makeWeekly = (usedPercent: number) => ({
      id: "secondary",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent,
      resetsAt: iso(NOW_MS + 3.5 * DAY_MS), // 50% time remaining
      windowDurationMins: 7 * 24 * 60,
    });

    // Turbo enter requires delta >= +15% (used <= 35%). At delta = +12% (used = 38%):
    // from balanced -> stays balanced; from turbo -> stays turbo (exit < +10%).
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(38)],
        nowMs: NOW_MS,
        previousTier: "balanced",
      }).tier,
    ).toBe("balanced");
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(38)],
        nowMs: NOW_MS,
        previousTier: "turbo",
      }).tier,
    ).toBe("turbo");
    // Drop below +10% (delta = +8%, used = 42%) -> exits turbo to balanced.
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(42)],
        nowMs: NOW_MS,
        previousTier: "turbo",
      }).tier,
    ).toBe("balanced");

    // Critical enter <= 8% remaining (used >= 92%). Recovering to 12% (used = 88%) stays critical until >= 15%.
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(88)],
        nowMs: NOW_MS,
        previousTier: "critical",
      }).tier,
    ).toBe("critical");
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(84)], // 16% remaining -> exits critical into tight
        nowMs: NOW_MS,
        previousTier: "critical",
      }).tier,
    ).toBe("tight");

    // Tight enter delta <= -15% (used >= 65%). At delta = -12% (used = 62%):
    // from tight -> stays tight (exit > -10%); from balanced -> stays balanced.
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(62)],
        nowMs: NOW_MS,
        previousTier: "tight",
      }).tier,
    ).toBe("tight");
    expect(
      evaluateBucketQuotaPace({
        bucketId: "default",
        label: "default",
        windows: [makeWeekly(62)],
        nowMs: NOW_MS,
        previousTier: "balanced",
      }).tier,
    ).toBe("balanced");
  });

  it("handles Antigravity Gemini vs 3P dual buckets and untouched buckets omitting resetsAt", () => {
    const provider = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      usageLimits: {
        checkedAt: iso(NOW_MS - 2 * MINUTE_MS),
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 30,
            resetsAt: iso(NOW_MS + 3 * HOUR_MS),
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 45,
            resetsAt: iso(NOW_MS + 3.5 * DAY_MS),
            windowDurationMins: 7 * 24 * 60,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 86, // 14% remaining -> tight
            resetsAt: iso(NOW_MS + 3 * HOUR_MS),
            windowDurationMins: 300,
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude and GPT weekly",
            usedPercent: 0,
            // Untouched bucket omits resetsAt
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    });
    const snapshot = evaluateProviderQuotaPace({ provider, nowMs: NOW_MS });
    expect(snapshot.tier).toBe("balanced");
    expect(snapshot.primaryBucket?.bucketId).toBe("gemini");
    expect(snapshot.tighterSubBuckets).toEqual([{ bucketId: "3p", label: "3P", tier: "tight" }]);
    expect(quotaPaceBucketForModel(snapshot, "gemini-4-neon")?.bucketId).toBe("gemini");
    expect(quotaPaceBucketForModel(snapshot, "claude-opus-4-6")?.bucketId).toBe("3p");

    // Completely untouched bucket without resetsAt -> unmeasured.
    const untouched = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      usageLimits: {
        checkedAt: iso(NOW_MS),
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ],
      },
    });
    expect(evaluateProviderQuotaPace({ provider: untouched, nowMs: NOW_MS }).tier).toBe(
      "unmeasured",
    );
  });

  it("evaluates monthly-only providers (Cursor/Copilot) by monthly surplus without short-window cap", () => {
    const cursor = makeProvider({
      instanceId: "cursor",
      driver: "cursor",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "totalPercentUsed",
            kind: "monthly",
            label: "Overall",
            usedPercent: 25, // 75% remaining
            resetsAt: iso(NOW_MS + 15 * DAY_MS), // 50% time remaining -> delta +25%
            windowDurationMins: 30 * 24 * 60,
          },
        ],
      },
    });
    const snapshot = evaluateProviderQuotaPace({ provider: cursor, nowMs: NOW_MS });
    expect(snapshot.tier).toBe("turbo");
    expect(snapshot.primaryBucket?.shortWindow).toBeNull();
    expect(snapshot.primaryBucket?.shortWindowCapped).toBe(false);
  });

  it("returns unmeasured for needsUsageAccess, unavailable, stale, or no-usage providers", () => {
    const cases: Array<ServerProviderUsageLimits | undefined> = [
      undefined,
      { checkedAt: iso(NOW_MS), windows: [], needsUsageAccess: true },
      {
        checkedAt: iso(NOW_MS),
        windows: [],
        unavailable: { reason: "unsupported" },
      },
      {
        checkedAt: iso(NOW_MS),
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
      {
        checkedAt: iso(NOW_MS - DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS - MINUTE_MS),
        windows: [
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 95,
            resetsAt: iso(NOW_MS + DAY_MS),
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    ];
    for (const usageLimits of cases) {
      const provider = makeProvider({
        instanceId: "pi",
        driver: "pi",
        ...(usageLimits ? { usageLimits } : {}),
      });
      expect(evaluateProviderQuotaPace({ provider, nowMs: NOW_MS }).tier).toBe("unmeasured");
    }
  });

  it("formats <quota_pacing> block omitting unmeasured providers and keeps discrete signatures stable", () => {
    const previous = new Map<string, QuotaPaceTier>([
      [quotaPaceBucketKey("codex", "default"), "turbo"],
    ]);
    const codexA = evaluateProviderQuotaPace({
      provider: makeProvider({
        instanceId: "codex",
        driver: "codex",
        usageLimits: {
          checkedAt: iso(NOW_MS),
          windows: [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 22,
              resetsAt: iso(NOW_MS + 3.5 * DAY_MS),
              windowDurationMins: 7 * 24 * 60,
            },
          ],
        },
      }),
      nowMs: NOW_MS,
      previousBucketTiers: previous,
    });
    const codexB = evaluateProviderQuotaPace({
      provider: makeProvider({
        instanceId: "codex",
        driver: "codex",
        usageLimits: {
          checkedAt: iso(NOW_MS),
          windows: [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 24, // 2% jitter still inside turbo
              resetsAt: iso(NOW_MS + 3.5 * DAY_MS),
              windowDurationMins: 7 * 24 * 60,
            },
          ],
        },
      }),
      nowMs: NOW_MS,
      previousBucketTiers: previous,
    });
    const unmeasured = evaluateProviderQuotaPace({
      provider: makeProvider({ instanceId: "kiro", driver: "kiro" }),
      nowMs: NOW_MS,
    });

    expect(quotaPacingSignature("auto", [codexA, unmeasured])).toBe(
      quotaPacingSignature("auto", [codexB, unmeasured]),
    );
    const block = formatQuotaPacingPromptBlock([codexA, unmeasured], "auto");
    expect(block).toContain('<quota_pacing mode="auto">');
    expect(block).toContain("codex: turbo");
    expect(block).toContain("清积压先提议不越权");
    expect(block).not.toContain("kiro");
    expect(formatQuotaPacingPromptBlock([unmeasured], "auto")).toBe("");
  });

  it("splits Cursor auto/api buckets so auto exhaustion does not taint healthy api models", () => {
    const cursor = makeProvider({
      instanceId: "cursor",
      driver: "cursor",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "totalPercentUsed",
            kind: "monthly",
            label: "Overall",
            usedPercent: 60,
            resetsAt: iso(NOW_MS + 15 * DAY_MS),
            windowDurationMins: 30 * 24 * 60,
          },
          {
            id: "autoPercentUsed",
            kind: "monthly",
            label: "Cursor Models",
            usedPercent: 100, // critical
            resetsAt: iso(NOW_MS + 15 * DAY_MS),
            windowDurationMins: 30 * 24 * 60,
          },
          {
            id: "apiPercentUsed",
            kind: "monthly",
            label: "Other Models",
            usedPercent: 20, // 80% remaining vs 50% time -> turbo
            resetsAt: iso(NOW_MS + 15 * DAY_MS),
            windowDurationMins: 30 * 24 * 60,
          },
        ],
      },
    });
    const snapshot = evaluateProviderQuotaPace({ provider: cursor, nowMs: NOW_MS });
    expect(snapshot.tier).toBe("turbo");
    expect(snapshot.primaryBucket?.bucketId).toBe("api");
    expect(snapshot.tighterSubBuckets).toEqual([
      { bucketId: "auto", label: "Auto", tier: "critical" },
    ]);
    expect(quotaPaceBucketForModel(snapshot, "claude-opus-5-5")?.bucketId).toBe("api");
    expect(quotaPaceBucketForModel(snapshot, "claude-opus-5-5")?.tier).toBe("turbo");
    // Auto/Composer/Grok can spill into healthy api pool (aligns with usageLimits.ts auto && api).
    expect(quotaPaceBucketForModel(snapshot, "composer-2")?.tier).toBe("turbo");
    expect(quotaPaceBucketForModel(snapshot, "auto")?.tier).toBe("turbo");
  });

  it("isolates OpenCode go_* windows, evaluates both weekly and monthly constraints, and spares non-Go models", () => {
    const opencode = makeProvider({
      instanceId: "opencode",
      driver: "opencode",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "go_rolling",
            kind: "session",
            label: "Go session",
            usedPercent: 10,
            resetsAt: iso(NOW_MS + 3 * HOUR_MS),
            windowDurationMins: 5 * 60,
          },
          {
            id: "go_weekly",
            kind: "weekly",
            label: "Go weekly",
            usedPercent: 15, // healthy weekly
            resetsAt: iso(NOW_MS + 3.5 * DAY_MS),
            windowDurationMins: 7 * 24 * 60,
          },
          {
            id: "go_monthly",
            kind: "monthly",
            label: "Go monthly",
            usedPercent: 98, // 2% remaining -> critical monthly must win over healthy weekly!
            resetsAt: iso(NOW_MS + 15 * DAY_MS),
            windowDurationMins: 30 * 24 * 60,
          },
        ],
      },
    });
    const snapshot = evaluateProviderQuotaPace({ provider: opencode, nowMs: NOW_MS });
    expect(quotaPaceBucketForModel(snapshot, "opencode-go/big-pickle")?.bucketId).toBe("go");
    expect(quotaPaceBucketForModel(snapshot, "opencode-go/big-pickle")?.tier).toBe("critical");
    // Non-Go models are not governed by go_* windows.
    expect(quotaPaceBucketForModel(snapshot, "opencode/big-pickle")).toBeNull();
  });

  it("falls back to critical/tight for resetless high-usage windows and ignores non-finite usedPercent", () => {
    const exhaustedResetless = evaluateBucketQuotaPace({
      bucketId: "default",
      label: "default",
      nowMs: NOW_MS,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 }],
    });
    expect(exhaustedResetless.tier).toBe("critical");
    expect(exhaustedResetless.deltaPercent).toBeNull();

    const tightResetless = evaluateBucketQuotaPace({
      bucketId: "default",
      label: "default",
      nowMs: NOW_MS,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 85 }],
    });
    expect(tightResetless.tier).toBe("tight");

    const nanWindow = evaluateBucketQuotaPace({
      bucketId: "default",
      label: "default",
      nowMs: NOW_MS,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: Number.NaN,
          resetsAt: iso(NOW_MS + DAY_MS),
        },
      ],
    });
    expect(nanWindow.tier).toBe("unmeasured");
  });

  it("differentiates advisory vs auto_downgrade actionMode in prompt block and signature", () => {
    const provider = makeProvider({
      instanceId: "codex",
      driver: "codex",
      usageLimits: {
        checkedAt: iso(NOW_MS - MINUTE_MS),
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 85,
            resetsAt: iso(NOW_MS + 2 * HOUR_MS),
            windowDurationMins: 300,
          },
        ],
      },
    });
    const snapshots = [evaluateProviderQuotaPace({ provider, nowMs: NOW_MS })];
    const advisorySig = quotaPacingSignature("auto", snapshots, "advisory");
    const autoDowngradeSig = quotaPacingSignature("auto", snapshots, "auto_downgrade");
    expect(autoDowngradeSig).not.toBe(advisorySig);

    const advisoryBlock = formatQuotaPacingPromptBlock(snapshots, "auto", "advisory");
    const autoDowngradeBlock = formatQuotaPacingPromptBlock(snapshots, "auto", "auto_downgrade");
    expect(autoDowngradeBlock).toContain('action="auto_downgrade"');
    expect(autoDowngradeBlock).not.toBe(advisoryBlock);
  });
});
