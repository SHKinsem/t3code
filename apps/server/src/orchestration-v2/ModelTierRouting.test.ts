import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderQuotaPaceSnapshot } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "@effect/vitest";

import { decideModelTierRoute, type ModelTierRoutingInput } from "./ModelTierRouting.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const now = Date.parse(checkedAt);
const soon = "2026-09-03T12:05:00.000Z";
const later = "2026-09-03T13:00:00.000Z";
const driver = ProviderDriverKind.make("codex");
const primary = ProviderInstanceId.make("primary");
const backup = ProviderInstanceId.make("backup");
const small = ProviderInstanceId.make("small");

const first = {
  id: "first",
  cost: "high",
  selection: {
    instanceId: primary,
    model: "large",
    options: [{ id: "thought_level", value: "max" }],
  },
} as const;
const second = {
  id: "second",
  cost: "medium",
  selection: { instanceId: backup, model: "large" },
} as const;
const third = {
  id: "third",
  cost: "low",
  selection: { instanceId: small, model: "quick" },
} as const;
const top = {
  candidates: [first, second],
  minRemainingPercent: 10,
  onExhausted: "downgrade",
} as const;

function provider(
  instanceId: ProviderInstanceId,
  patch: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId,
    driver,
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    slashCommands: [],
    skills: [],
    models: [
      {
        name: "Large",
        slug: "large",
        aliases: ["pro"],
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              type: "select",
              label: "Effort",
              options: [{ id: "max", label: "Max" }],
            },
          ],
        },
      },
      { name: "Quick", slug: "quick", isCustom: false, capabilities: null },
    ],
    ...patch,
  };
}

function window(
  usedPercent: number,
  patch: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return {
    id: "primary",
    kind: "session",
    label: "Session",
    usedPercent,
    resetsAt: soon,
    ...patch,
  };
}

function withUsage(id: ProviderInstanceId, ...windows: ServerProviderUsageWindow[]) {
  return provider(id, { usageLimits: { checkedAt, windows } });
}

const base: ModelTierRoutingInput = {
  now,
  maxUsageAgeMs: 600_000,
  tiers: {
    T1: top,
    T2: { ...top, candidates: [third] },
    T3: { ...top, candidates: [second] },
  },
  providers: [provider(primary), provider(backup), provider(small)],
};

function route(patch: Partial<ModelTierRoutingInput>) {
  return decideModelTierRoute({ ...base, tier: "T1", ...patch });
}

describe("model tier intent and project preferences", () => {
  it("resolves specific task rules before complexity defaults, preserving untiered and explicit sends", () => {
    const input = {
      ...base,
      task: { role: "review", complexity: "standard" },
      taskTiers: { review: { standard: "T1" }, default: { standard: "T2" } },
    } as const;
    expect(decideModelTierRoute(base)).toEqual({ type: "default" });
    expect(decideModelTierRoute(input)).toMatchObject({ requestedBy: "role", tier: "T1" });
    expect(
      decideModelTierRoute({ ...input, task: { role: "test", complexity: "standard" } }),
    ).toMatchObject({ requestedBy: "complexity", tier: "T2" });
    expect(decideModelTierRoute({ ...input, tier: "T3" })).toMatchObject({
      requestedBy: "tier",
      tier: "T3",
    });
    expect(route({ tier: "T9" })).toEqual({ type: "invalid_tier", available: ["T1", "T2", "T3"] });
    expect(route({ tier: "T9", explicitSelection: second.selection, providers: [] })).toEqual({
      type: "explicit",
      selection: second.selection,
    });
  });

  it("keeps overrides local to one tier, includes new global candidates and restores inheritance", () => {
    const projectOverrides = { T1: { order: ["removed", "second", "second"] } };
    expect(route({ projectOverrides })).toMatchObject({
      candidateId: "second",
      attempts: [{ source: "project", candidates: [{ id: "second" }, { id: "first" }] }],
    });
    expect(route({ projectOverrides, tier: "T2" })).toMatchObject({
      candidateId: "third",
      attempts: [{ source: "global" }],
    });
    expect(route({ projectOverrides: {} })).toMatchObject({ candidateId: "first" });
    expect(
      route({
        projectOverrides,
        tiers: { T1: { ...top, candidates: [first, second, third] } },
        quotaBlocks: [
          [primary, null],
          [backup, "large"],
        ],
      }),
    ).toMatchObject({ candidateId: "third", downgraded: false });
  });

  it("honors project masks and additions without inheriting the previous candidate's options", () => {
    const projectOverrides = { T1: { disabled: ["first"], additions: [third] } };
    const result = route({ projectOverrides, providers: [provider(primary), provider(small)] });
    expect(result).toMatchObject({
      type: "selected",
      tier: "T1",
      selection: third.selection,
      attempts: [
        {
          candidates: [
            { reason: "disabled" },
            { reason: "provider_unavailable" },
            { reason: "eligible" },
          ],
        },
      ],
    });
    if (result.type === "selected") expect(result.selection).toEqual(third.selection);
  });

  it("rejects unadvertised models, unsupported or duplicate options and disabled instances", () => {
    const invalid = {
      ...first,
      id: "invalid",
      selection: {
        ...first.selection,
        options: [{ id: "thought_level", value: "unknown" }],
      },
    };
    const duplicate = {
      ...first,
      id: "duplicate",
      selection: {
        ...first.selection,
        options: [...first.selection.options, ...first.selection.options],
      },
    };
    const missing = { ...first, id: "missing", selection: { instanceId: primary, model: "gone" } };
    const candidates = [missing, invalid, duplicate, second, { ...third, enabled: false }, first];
    expect(
      route({
        tiers: { T1: { ...top, candidates } },
        providers: [provider(primary), provider(backup, { enabled: false })],
      }),
    ).toMatchObject({
      candidateId: "first",
      attempts: [
        {
          candidates: [
            { reason: "model_unavailable" },
            { reason: "invalid_options" },
            { reason: "invalid_options" },
            { reason: "disabled" },
            { reason: "disabled" },
            { reason: "eligible" },
          ],
        },
      ],
    });
  });

  it("does not change a warm thread on a warning or 429, or reselect its model after a hard limit", () => {
    const resume = { tier: "T1", selection: { ...first.selection, model: "pro" } } as const;
    const cooldowns = [{ instanceId: primary, until: now + 2_000 }];
    const providers = [withUsage(primary, window(95)), provider(backup)];
    expect(
      route({ resume, providers, cooldowns, projectOverrides: { T1: { order: ["second"] } } }),
    ).toEqual({ type: "reuse", selection: resume.selection });
    expect(route({ resume: { ...resume, hardLimit: "model" } })).toMatchObject({
      requestedBy: "hard_limit",
      candidateId: "second",
      attempts: [{ candidates: [{ reason: "quota_exhausted" }, { reason: "eligible" }] }],
    });
  });
});

describe("candidate ordering", () => {
  const providers = [
    withUsage(primary, window(0)),
    withUsage(backup, window(20)),
    withUsage(small, window(80)),
  ];
  const tiers = {
    T1: { ...top, candidates: [first, second, third], ranking: "weighted" },
  } as const;
  it.each([
    ["economy", "third"],
    ["balanced", "second"],
    ["performance", "first"],
  ] as const)("ranks peers in %s mode, behind any explicit priority", (mode, candidateId) => {
    expect(route({ providers, tiers, mode })).toMatchObject({
      candidateId,
      mode,
      selectedBy: "weighted",
    });
    expect(route({ providers, mode })).toMatchObject({
      candidateId: "first",
      selectedBy: "tier_order",
    });
    expect(
      route({ providers, tiers, mode, projectOverrides: { T1: { order: ["second"] } } }),
    ).toMatchObject({ candidateId: "second", selectedBy: "project_order" });
  });

  it("keeps configuration order on tied scores regardless of provider enumeration and explains the score", () => {
    const tied = [withUsage(primary, window(0)), withUsage(backup, window(50))];
    const result = route({ tiers, providers: tied });
    expect(result).toMatchObject({
      candidateId: "first",
      attempts: [
        {
          candidates: [
            { id: "first", score: 50 },
            { id: "second", score: 50 },
            { id: "third", reason: "provider_unavailable" },
          ],
        },
      ],
    });
    expect(route({ tiers, providers: tied.toReversed() })).toEqual(result);
  });
});

describe("quota and cooldown boundaries", () => {
  it("treats overage as exhausted even with the warning threshold disabled", () => {
    expect(
      route({
        providers: [withUsage(primary, window(105)), provider(backup)],
        tiers: { T1: { ...top, minRemainingPercent: 0 } },
      }),
    ).toMatchObject({
      candidateId: "second",
      attempts: [
        {
          candidates: [
            { reason: "quota_exhausted", remainingPercent: 0, retryAt: Date.parse(soon) },
            { reason: "eligible" },
          ],
        },
      ],
    });
  });

  it("exhausts same-tier choices before downgrading once and respects the exact warning line", () => {
    const low = withUsage(primary, window(90.1));
    expect(
      route({ providers: [low, withUsage(backup, window(90)), provider(small)] }),
    ).toMatchObject({
      tier: "T1",
      selection: second.selection,
      downgraded: false,
      attempts: [
        { candidates: [{ reason: "low_quota" }, { reason: "eligible", remainingPercent: 10 }] },
      ],
    });
    expect(
      route({ providers: [low, withUsage(backup, window(100)), provider(small)] }),
    ).toMatchObject({
      requestedTier: "T1",
      tier: "T2",
      downgraded: true,
      candidateId: "third",
      attempts: [
        { candidates: [{ reason: "low_quota" }, { reason: "quota_exhausted" }] },
        { tier: "T2" },
      ],
    });
  });

  it.each([
    ["expired window", { windows: [window(100, { resetsAt: checkedAt })] }],
    ["no permission", { windows: [window(100)], needsUsageAccess: true }],
    ["failed probe", { windows: [window(100)], unavailable: { reason: "probeFailed" } }],
    ["stale report", { windows: [window(100)], checkedAt: "2026-09-03T11:30:00.000Z" }],
    ["unrelated model", { windows: [window(100, { modelIds: ["other"] })] }],
  ] as const)("keeps the original order for unknown quota (%s)", (_reason, limits) => {
    const providers = [
      provider(primary, { usageLimits: { checkedAt, ...limits } }),
      withUsage(backup, window(0)),
    ];
    expect(route({ providers, tiers: { T1: { ...top, ranking: "weighted" } } })).toMatchObject({
      candidateId: "first",
      selectedBy: "unknown_quota",
      attempts: [
        { candidates: [{ remainingPercent: null, reason: "eligible" }, { remainingPercent: 100 }] },
      ],
    });
  });

  it("can still use a provider's alternate pool when only one pool is depleted", () => {
    const auto = { ...first, selection: { instanceId: primary, model: "auto" } };
    const cursor = {
      ...withUsage(
        primary,
        window(100, { id: "autoPercentUsed" }),
        window(40, { id: "apiPercentUsed" }),
      ),
      driver: ProviderDriverKind.make("cursor"),
      models: [{ name: "Auto", slug: "auto", isCustom: false, capabilities: null }],
    };
    expect(
      route({ tiers: { T1: { ...top, candidates: [auto] } }, providers: [cursor] }),
    ).toMatchObject({
      type: "selected",
      attempts: [{ candidates: [{ remainingPercent: 60 }] }],
    });
  });

  it("shares native limits only within the same account and workspace, respecting plan and model scope", () => {
    const auth = {
      status: "authenticated",
      email: "user@example.com",
      workspaceId: "one",
    } as const;
    const report = {
      ...withUsage(
        primary,
        window(100, { modelIds: ["large"] }),
        window(100, { id: "individual" }),
      ),
      auth,
    };
    const shared = provider(backup, { auth });
    const separate = provider(small, { auth: { ...auth, workspaceId: "two" } });
    const other = { ...second, id: "other", selection: { instanceId: backup, model: "quick" } };
    expect(
      route({
        providers: [report, shared, separate],
        tiers: { T1: { ...top, candidates: [first, second, other] } },
      }),
    ).toMatchObject({
      candidateId: "other",
      attempts: [
        {
          candidates: [
            { reason: "quota_exhausted" },
            { reason: "quota_exhausted" },
            { reason: "eligible" },
          ],
        },
      ],
    });
    expect(
      route({
        providers: [report, shared, separate],
        tiers: {
          T1: {
            ...top,
            candidates: [
              first,
              second,
              { ...third, selection: { instanceId: small, model: "large" } },
            ],
          },
        },
      }),
    ).toMatchObject({ candidateId: "third" });
  });

  it("does not hand an account-limited thread to another instance of the same login", () => {
    const auth = {
      status: "authenticated",
      email: "user@example.com",
      workspaceId: "one",
    } as const;
    const providers = [
      provider(primary, { auth }),
      provider(backup, { auth }),
      provider(small, { auth: { ...auth, workspaceId: "two" } }),
    ];
    expect(
      route({
        providers,
        resume: { tier: "T1", selection: first.selection, hardLimit: "account" },
      }),
    ).toMatchObject({ candidateId: "third", downgraded: true });
  });

  it("uses only explicitly bound HTTP readings and requires every routed hub account to be low", () => {
    const source = { id: UsageLimitSourceId.make("limits"), label: "Limits", checkedAt };
    const http = {
      ...source,
      kind: "http",
      accounts: [],
      quotaAccounts: [
        { id: "one", label: "One", providerInstanceId: primary, windows: [window(100)] },
      ],
    } as const;
    expect(route({ usageSources: [http] })).toMatchObject({ candidateId: "second" });
    expect(route({ now: now - 5_000, usageSources: [http] })).toMatchObject({
      candidateId: "second",
    });
    expect(route({ now: now - 5_001, usageSources: [http] })).toMatchObject({
      candidateId: "first",
    });
    const origin = "https://hub.example.com";
    const providers = [
      provider(primary, { auth: { status: "authenticated", endpoint: origin } }),
      provider(backup),
    ];
    const account = (id: string, model: string, used: number) => ({
      id,
      driver,
      models: [model],
      usageLimits: { checkedAt, windows: [window(used)] },
    });
    const hub = {
      ...source,
      kind: "cliproxy",
      origin,
      accounts: [account("one", "large", 100), account("two", "quick", 0)],
    } as const;
    expect(route({ providers, usageSources: [hub] })).toMatchObject({ candidateId: "second" });
    expect(
      route({
        providers,
        usageSources: [{ ...hub, accounts: [...hub.accounts, account("three", "large", 0)] }],
      }),
    ).toMatchObject({ candidateId: "first" });
  });

  it("combines overlapping holds, stops after one downgrade and reports the earliest viable retry", () => {
    const providers = [
      withUsage(primary, window(100), window(95, { id: "secondary", resetsAt: later })),
      provider(backup),
      provider(small),
    ];
    const cooldowns = [
      { instanceId: backup, until: now + 1_000 },
      { instanceId: backup, model: "large", until: now + 4_000 },
      { instanceId: small, until: now + 8_000 },
    ];
    const result = route({ providers, cooldowns, quotaBlocks: [[primary, null]] });
    expect(result).toMatchObject({
      type: "blocked",
      reason: "exhausted",
      retryAt: now + 4_000,
      attempts: [
        {
          tier: "T1",
          candidates: [
            { reason: "quota_exhausted", retryAt: Date.parse(later) },
            { reason: "cooldown", retryAt: now + 4_000 },
          ],
        },
        { tier: "T2", candidates: [{ reason: "cooldown" }] },
      ],
    });
    expect(route({ providers, cooldowns, now: now + 4_000 })).toMatchObject({
      candidateId: "second",
    });
  });

  it("asks before crossing tiers and never silently escapes an instance constraint", () => {
    const cooldowns = [
      { instanceId: primary, until: now + 2_000 },
      { instanceId: backup, until: now + 1_000 },
    ];
    expect(
      route({ cooldowns, tiers: { ...base.tiers, T1: { ...top, onExhausted: "ask" } } }),
    ).toMatchObject({
      type: "blocked",
      reason: "ask",
      retryAt: now + 1_000,
      attempts: [{ tier: "T1" }],
    });
    expect(route({ providerInstanceId: primary, quotaBlocks: [[primary, null]] })).toMatchObject({
      type: "blocked",
      retryAt: null,
      attempts: [
        { candidates: [{ reason: "quota_exhausted" }, { reason: "instance_mismatch" }] },
        { candidates: [{ reason: "instance_mismatch" }] },
      ],
    });
  });

  it("terminates with no retry time for unavailable providers or an empty last tier", () => {
    expect(route({ providers: [] })).toMatchObject({
      type: "blocked",
      reason: "exhausted",
      retryAt: null,
    });
    expect(route({ tiers: { T9: { ...top, candidates: [] } }, tier: "T9" })).toMatchObject({
      type: "blocked",
      retryAt: null,
      attempts: [{ tier: "T9", candidates: [] }],
    });
  });
});

describe("quota pace engine integration (#80 + #59)", () => {
  const makePace = (
    instanceId: ProviderInstanceId,
    tier: ProviderQuotaPaceSnapshot["tier"],
    resetsAt: string | null = soon,
  ): ProviderQuotaPaceSnapshot => {
    const bucket = {
      bucketId: "default",
      label: instanceId,
      tier,
      deltaPercent: tier === "turbo" ? 30 : tier === "tight" ? -20 : tier === "critical" ? -40 : 0,
      longWindow: null,
      shortWindow: null,
      shortWindowCapped: false,
      resetsAt: resetsAt ? IsoDateTime.make(resetsAt) : null,
      reason: `test_${tier}`,
    };
    return {
      providerInstanceId: instanceId,
      driver,
      displayName: instanceId,
      tier,
      primaryBucket: bucket,
      buckets: [bucket],
      tighterSubBuckets: [],
      checkedAt: IsoDateTime.make(checkedAt),
    };
  };

  it("automatically avoids critical-pace candidates in favor of healthier peers", () => {
    const result = route({
      quotaPaceSnapshots: [makePace(primary, "critical"), makePace(backup, "turbo")],
    });
    expect(result).toMatchObject({
      type: "selected",
      candidateId: "second",
      attempts: [
        {
          candidates: [
            { id: "first", reason: "low_quota", retryAt: Date.parse(soon) },
            { id: "second", reason: "eligible" },
          ],
        },
      ],
    });
  });

  it("applies pace bonus (turbo > balanced > tight) on weighted tiers without overriding explicit project order", () => {
    const weightedTiers = {
      T1: { ...top, candidates: [first, second], ranking: "weighted" as const },
    };
    const sameUsage = [withUsage(primary, window(50)), withUsage(backup, window(50))];
    // With equal usage, backup in turbo beats primary in tight on weighted tier.
    expect(
      route({
        tiers: weightedTiers,
        providers: sameUsage,
        mode: "balanced",
        quotaPaceSnapshots: [makePace(primary, "tight"), makePace(backup, "turbo")],
      }),
    ).toMatchObject({
      type: "selected",
      candidateId: "second",
      selectedBy: "weighted",
    });

    // Explicit project order still wins over weighted pace bonus when primary is not critical.
    expect(
      route({
        tiers: weightedTiers,
        providers: sameUsage,
        mode: "balanced",
        projectOverrides: { T1: { order: ["first", "second"] } },
        quotaPaceSnapshots: [makePace(primary, "tight"), makePace(backup, "turbo")],
      }),
    ).toMatchObject({
      type: "selected",
      candidateId: "first",
      selectedBy: "project_order",
    });
  });

  it("resolves model aliases when scoring weighted pace bonus and spares non-Go OpenCode models from critical go_* buckets", () => {
    const agId = ProviderInstanceId.make("antigravity");
    const agProvider = provider(agId, {
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        {
          name: "Gemini 4 Neon",
          slug: "gemini-4-neon",
          aliases: ["default"],
          isCustom: false,
          capabilities: null,
        },
        {
          name: "Claude Opus",
          slug: "claude-opus-4-6",
          aliases: ["opus-alias"],
          isCustom: false,
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt,
        windows: [
          window(50, { id: "gemini-weekly", kind: "weekly", label: "Weekly" }),
          window(50, { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly" }),
        ],
      },
    });
    const agPace: ProviderQuotaPaceSnapshot = {
      providerInstanceId: agId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      tier: "tight",
      primaryBucket: {
        bucketId: "gemini",
        label: "Gemini",
        tier: "tight",
        deltaPercent: -20,
        longWindow: null,
        shortWindow: null,
        shortWindowCapped: false,
        resetsAt: IsoDateTime.make(soon),
        reason: "gemini_tight",
      },
      buckets: [
        {
          bucketId: "gemini",
          label: "Gemini",
          tier: "tight",
          deltaPercent: -20,
          longWindow: null,
          shortWindow: null,
          shortWindowCapped: false,
          resetsAt: IsoDateTime.make(soon),
          reason: "gemini_tight",
        },
        {
          bucketId: "3p",
          label: "3P",
          tier: "turbo",
          deltaPercent: 30,
          longWindow: null,
          shortWindow: null,
          shortWindowCapped: false,
          resetsAt: IsoDateTime.make(soon),
          reason: "3p_turbo",
        },
      ],
      tighterSubBuckets: [],
      checkedAt: IsoDateTime.make(checkedAt),
    };
    const aliasResult = decideModelTierRoute({
      now,
      maxUsageAgeMs: 600_000,
      providers: [agProvider],
      quotaPaceSnapshots: [agPace],
      tiers: {
        T1: {
          minRemainingPercent: 10,
          onExhausted: "ask",
          ranking: "weighted",
          candidates: [
            { id: "c-gemini", cost: "high", selection: { instanceId: agId, model: "default" } },
            { id: "c-3p", cost: "high", selection: { instanceId: agId, model: "opus-alias" } },
          ],
        },
      },
      tier: "T1",
      mode: "balanced",
    });
    // `opus-alias` resolves to `claude-opus-4-6` -> 3P bucket (turbo +15) beats Gemini (tight -10).
    expect(aliasResult).toMatchObject({ type: "selected", candidateId: "c-3p" });

    const ocId = ProviderInstanceId.make("opencode");
    const ocProvider = provider(ocId, {
      driver: ProviderDriverKind.make("opencode"),
      models: [
        { name: "Big Pickle", slug: "opencode/big-pickle", isCustom: false, capabilities: null },
        { name: "Go Pickle", slug: "opencode-go/big-pickle", isCustom: false, capabilities: null },
      ],
    });
    const ocPace: ProviderQuotaPaceSnapshot = {
      providerInstanceId: ocId,
      driver: ProviderDriverKind.make("opencode"),
      displayName: "OpenCode",
      tier: "critical",
      primaryBucket: {
        bucketId: "go",
        label: "Go",
        tier: "critical",
        deltaPercent: -45,
        longWindow: null,
        shortWindow: null,
        shortWindowCapped: false,
        resetsAt: IsoDateTime.make(soon),
        reason: "go_critical",
      },
      buckets: [
        {
          bucketId: "go",
          label: "Go",
          tier: "critical",
          deltaPercent: -45,
          longWindow: null,
          shortWindow: null,
          shortWindowCapped: false,
          resetsAt: IsoDateTime.make(soon),
          reason: "go_critical",
        },
      ],
      tighterSubBuckets: [],
      checkedAt: IsoDateTime.make(checkedAt),
    };
    const ocResult = decideModelTierRoute({
      now,
      maxUsageAgeMs: 600_000,
      providers: [ocProvider],
      quotaPaceSnapshots: [ocPace],
      tiers: {
        T1: {
          minRemainingPercent: 10,
          onExhausted: "ask",
          candidates: [
            {
              id: "c-go",
              cost: "low",
              selection: { instanceId: ocId, model: "opencode-go/big-pickle" },
            },
            {
              id: "c-non-go",
              cost: "low",
              selection: { instanceId: ocId, model: "opencode/big-pickle" },
            },
          ],
        },
      },
      tier: "T1",
    });
    expect(ocResult).toMatchObject({ type: "selected", candidateId: "c-non-go" });
  });
});
