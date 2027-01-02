import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type {
  ProviderQuotaPaceSnapshot,
  QuotaPaceActionMode,
  QuotaPaceBucketSnapshot,
  QuotaPaceMode,
  QuotaPaceTier,
  QuotaPaceTighterSubBucket,
  QuotaPaceWindowMetric,
} from "@t3tools/contracts/quotaPacing";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { planUsageWindows, windowLimitsModel } from "./usageLimits.ts";

const MINUTE_MS = 60_000;
const MAX_CLOCK_SKEW_MS = 5_000;

export const DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS = 15 * MINUTE_MS;

export interface QuotaPaceThresholds {
  readonly criticalEnterRemainingPercent: number;
  readonly criticalExitRemainingPercent: number;
  readonly tightEnterLongDeltaPercent: number;
  readonly tightEnterLongRemainingPercent: number;
  readonly tightEnterShortRemainingPercent: number;
  readonly tightEnterShortDeltaPercent: number;
  readonly tightExitLongDeltaPercent: number;
  readonly tightExitLongRemainingPercent: number;
  readonly tightExitShortRemainingPercent: number;
  readonly tightExitShortDeltaPercent: number;
  readonly turboEnterLongDeltaPercent: number;
  readonly turboEnterLongRemainingPercent: number;
  readonly turboEnterShortRemainingPercent: number;
  readonly turboEnterShortDeltaPercent: number;
  readonly turboExitLongDeltaPercent: number;
  readonly turboExitLongRemainingPercent: number;
  readonly turboExitShortRemainingPercent: number;
  readonly turboExitShortDeltaPercent: number;
  readonly shortWindowGraceResetMs: number;
}

const DEFAULT_QUOTA_PACE_THRESHOLDS: QuotaPaceThresholds = {
  criticalEnterRemainingPercent: 8,
  criticalExitRemainingPercent: 15,
  tightEnterLongDeltaPercent: -15,
  tightEnterLongRemainingPercent: 20,
  tightEnterShortRemainingPercent: 20,
  tightEnterShortDeltaPercent: -20,
  tightExitLongDeltaPercent: -10,
  tightExitLongRemainingPercent: 25,
  tightExitShortRemainingPercent: 28,
  tightExitShortDeltaPercent: -15,
  turboEnterLongDeltaPercent: 15,
  turboEnterLongRemainingPercent: 25,
  turboEnterShortRemainingPercent: 35,
  turboEnterShortDeltaPercent: -5,
  turboExitLongDeltaPercent: 10,
  turboExitLongRemainingPercent: 20,
  turboExitShortRemainingPercent: 30,
  turboExitShortDeltaPercent: -10,
  shortWindowGraceResetMs: 5 * MINUTE_MS,
};

const TIER_SEVERITY: Record<QuotaPaceTier, number> = {
  unmeasured: -1,
  turbo: 0,
  balanced: 1,
  tight: 2,
  critical: 3,
};

function quotaPaceTierSeverity(tier: QuotaPaceTier): number {
  return TIER_SEVERITY[tier];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function defaultDurationMins(kind: ServerProviderUsageWindow["kind"]): number | undefined {
  switch (kind) {
    case "session":
      return 5 * 60;
    case "weekly":
      return 7 * 24 * 60;
    case "monthly":
      return 30 * 24 * 60;
    case "other":
      return undefined;
  }
}

function evaluateQuotaPaceWindow(
  window: ServerProviderUsageWindow,
  nowMs: number,
): QuotaPaceWindowMetric | null {
  if (!Number.isFinite(window.usedPercent)) return null;
  if (!window.resetsAt) return null;
  const resetsAtMs = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) return null;
  const durationMins = window.windowDurationMins ?? defaultDurationMins(window.kind);
  if (durationMins === undefined || !Number.isFinite(durationMins) || durationMins <= 0)
    return null;

  const usedPercent = clamp(window.usedPercent, 0, 100);
  const remainingQuotaPercent = round1(clamp(100 - usedPercent, 0, 100));
  const remainingTimePercent = round1(
    clamp(((resetsAtMs - nowMs) / (durationMins * MINUTE_MS)) * 100, 0, 100),
  );
  const deltaPercent = round1(remainingQuotaPercent - remainingTimePercent);
  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    usedPercent: round1(usedPercent),
    remainingQuotaPercent,
    remainingTimePercent,
    deltaPercent,
    resetsAt: window.resetsAt,
    windowDurationMins: NonNegativeInt.make(Math.round(durationMins)),
  };
}

function longWindowTier(
  metric: QuotaPaceWindowMetric,
  prev: QuotaPaceTier | undefined,
  thresholds: QuotaPaceThresholds,
): QuotaPaceTier {
  if (
    metric.remainingQuotaPercent <= thresholds.criticalEnterRemainingPercent ||
    (prev === "critical" && metric.remainingQuotaPercent < thresholds.criticalExitRemainingPercent)
  ) {
    return "critical";
  }
  if (
    metric.deltaPercent <= thresholds.tightEnterLongDeltaPercent ||
    metric.remainingQuotaPercent <= thresholds.tightEnterLongRemainingPercent
  ) {
    return "tight";
  }
  if (
    (prev === "tight" || prev === "critical") &&
    (metric.deltaPercent <= thresholds.tightExitLongDeltaPercent ||
      metric.remainingQuotaPercent <= thresholds.tightExitLongRemainingPercent)
  ) {
    return "tight";
  }
  if (
    metric.deltaPercent >= thresholds.turboEnterLongDeltaPercent &&
    metric.remainingQuotaPercent >= thresholds.turboEnterLongRemainingPercent
  ) {
    return "turbo";
  }
  if (
    prev === "turbo" &&
    metric.deltaPercent >= thresholds.turboExitLongDeltaPercent &&
    metric.remainingQuotaPercent >= thresholds.turboExitLongRemainingPercent
  ) {
    return "turbo";
  }
  return "balanced";
}

function pickMostConstrained(
  metrics: readonly QuotaPaceWindowMetric[],
  severityOf?: (metric: QuotaPaceWindowMetric) => number,
): QuotaPaceWindowMetric | null {
  if (metrics.length === 0) return null;
  return metrics.reduce((tightest, candidate) => {
    if (severityOf !== undefined) {
      const candidateSeverity = severityOf(candidate);
      const tightestSeverity = severityOf(tightest);
      if (candidateSeverity !== tightestSeverity) {
        return candidateSeverity > tightestSeverity ? candidate : tightest;
      }
    }
    if (candidate.remainingQuotaPercent !== tightest.remainingQuotaPercent) {
      return candidate.remainingQuotaPercent < tightest.remainingQuotaPercent
        ? candidate
        : tightest;
    }
    return candidate.deltaPercent < tightest.deltaPercent ? candidate : tightest;
  });
}

function windowKindLabel(kind: ServerProviderUsageWindow["kind"]): string {
  switch (kind) {
    case "session":
      return "5h";
    case "weekly":
      return "周窗";
    case "monthly":
      return "月窗";
    case "other":
      return "额度";
  }
}

interface ResetlessConstraint {
  readonly window: ServerProviderUsageWindow;
  readonly remainingQuotaPercent: number;
  readonly tier: "tight" | "critical";
}

function pickResetlessConstraint(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  prev: QuotaPaceTier | undefined,
  thresholds: QuotaPaceThresholds,
): ResetlessConstraint | null {
  let tightest: ResetlessConstraint | null = null;
  for (const window of windows) {
    if (window.overageAllowed === true) continue;
    if (!Number.isFinite(window.usedPercent) || window.usedPercent <= 0) continue;
    if (window.resetsAt && Number.isFinite(Date.parse(window.resetsAt))) continue;
    const usedPercent = clamp(window.usedPercent, 0, 100);
    const remainingQuotaPercent = round1(clamp(100 - usedPercent, 0, 100));
    const isShort = window.kind === "session";
    const tightEnter = isShort
      ? thresholds.tightEnterShortRemainingPercent
      : thresholds.tightEnterLongRemainingPercent;
    const tightExit = isShort
      ? thresholds.tightExitShortRemainingPercent
      : thresholds.tightExitLongRemainingPercent;
    let tier: "tight" | "critical" | null = null;
    if (
      remainingQuotaPercent <= thresholds.criticalEnterRemainingPercent ||
      (prev === "critical" && remainingQuotaPercent < thresholds.criticalExitRemainingPercent)
    ) {
      tier = "critical";
    } else if (
      remainingQuotaPercent <= tightEnter ||
      ((prev === "tight" || prev === "critical") && remainingQuotaPercent <= tightExit)
    ) {
      tier = "tight";
    }
    if (tier === null) continue;
    const candidate: ResetlessConstraint = { window, remainingQuotaPercent, tier };
    if (
      tightest === null ||
      quotaPaceTierSeverity(candidate.tier) > quotaPaceTierSeverity(tightest.tier) ||
      (candidate.tier === tightest.tier &&
        candidate.remainingQuotaPercent < tightest.remainingQuotaPercent)
    ) {
      tightest = candidate;
    }
  }
  return tightest;
}

function formatDurationCompact(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / MINUTE_MS));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function formatSignedPercent(delta: number): string {
  const rounded = Math.round(delta);
  return rounded >= 0 ? `+${rounded}%` : `${rounded}%`;
}

export function evaluateBucketQuotaPace(input: {
  readonly bucketId: string;
  readonly label: string;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly nowMs: number;
  readonly previousTier?: QuotaPaceTier | undefined;
  readonly thresholds?: QuotaPaceThresholds | undefined;
}): QuotaPaceBucketSnapshot {
  const thresholds = input.thresholds ?? DEFAULT_QUOTA_PACE_THRESHOLDS;
  const measurable = input.windows
    .filter((window) => window.overageAllowed !== true)
    .flatMap((window) => {
      const metric = evaluateQuotaPaceWindow(window, input.nowMs);
      return metric === null ? [] : [metric];
    });

  const prev = input.previousTier;
  const longWindow = pickMostConstrained(
    measurable.filter((metric) => metric.kind === "weekly" || metric.kind === "monthly"),
    (metric) => quotaPaceTierSeverity(longWindowTier(metric, prev, thresholds)),
  );
  const shortWindow = pickMostConstrained(measurable.filter((metric) => metric.kind === "session"));
  const resetlessConstraint = pickResetlessConstraint(input.windows, prev, thresholds);

  if (longWindow === null && shortWindow === null) {
    if (resetlessConstraint !== null) {
      const label = windowKindLabel(resetlessConstraint.window.kind);
      const reason =
        resetlessConstraint.tier === "critical"
          ? `${label} 余 ${Math.round(resetlessConstraint.remainingQuotaPercent)}%`
          : `${label}偏紧（余 ${Math.round(resetlessConstraint.remainingQuotaPercent)}%）`;
      return {
        bucketId: input.bucketId,
        label: input.label,
        tier: resetlessConstraint.tier,
        deltaPercent: null,
        longWindow: null,
        shortWindow: null,
        shortWindowCapped: false,
        resetsAt: null,
        reason,
      };
    }
    return {
      bucketId: input.bucketId,
      label: input.label,
      tier: "unmeasured",
      deltaPercent: null,
      longWindow: null,
      shortWindow: null,
      shortWindowCapped: false,
      resetsAt: null,
      reason: "no measurable quota windows",
    };
  }

  const shortResetsSoon =
    shortWindow !== null &&
    shortWindow.resetsAt !== undefined &&
    Date.parse(shortWindow.resetsAt) - input.nowMs <= thresholds.shortWindowGraceResetMs &&
    shortWindow.remainingQuotaPercent > thresholds.criticalEnterRemainingPercent;

  const activeWindows = [
    ...(longWindow === null ? [] : [longWindow]),
    ...(shortWindow === null || shortResetsSoon ? [] : [shortWindow]),
  ];

  // 1. Critical check (enter or stay via hysteresis).
  const longCriticalEnter =
    longWindow !== null &&
    longWindow.remainingQuotaPercent <= thresholds.criticalEnterRemainingPercent;
  const shortCriticalEnter =
    shortWindow !== null &&
    shortWindow.remainingQuotaPercent <= thresholds.criticalEnterRemainingPercent;
  const entersCritical = longCriticalEnter || shortCriticalEnter;
  const staysCritical =
    prev === "critical" &&
    activeWindows.some(
      (metric) => metric.remainingQuotaPercent < thresholds.criticalExitRemainingPercent,
    );
  const isCritical = entersCritical || staysCritical;

  // 2. Long-window baseline tier (without short-window cap).
  const longTier: QuotaPaceTier =
    longWindow !== null ? longWindowTier(longWindow, prev, thresholds) : "balanced";

  // 3. Apply 5h short-window anti-429 cap.
  let tier: QuotaPaceTier = longTier;
  let shortWindowCapped = false;
  if (isCritical) {
    tier = "critical";
    if (longTier !== "critical" && shortWindow !== null) {
      shortWindowCapped = true;
    }
  } else if (shortWindow !== null && !shortResetsSoon) {
    const shortEntersTight =
      shortWindow.remainingQuotaPercent <= thresholds.tightEnterShortRemainingPercent ||
      shortWindow.deltaPercent <= thresholds.tightEnterShortDeltaPercent;
    const shortStaysTight =
      (prev === "tight" || prev === "critical") &&
      (shortWindow.remainingQuotaPercent <= thresholds.tightExitShortRemainingPercent ||
        shortWindow.deltaPercent <= thresholds.tightExitShortDeltaPercent);
    if (shortEntersTight || shortStaysTight) {
      if (quotaPaceTierSeverity("tight") > quotaPaceTierSeverity(tier)) {
        tier = "tight";
        shortWindowCapped = true;
      }
    } else if (tier === "turbo") {
      const shortHealthyForTurbo =
        prev === "turbo"
          ? shortWindow.remainingQuotaPercent >= thresholds.turboExitShortRemainingPercent &&
            shortWindow.deltaPercent >= thresholds.turboExitShortDeltaPercent
          : shortWindow.remainingQuotaPercent >= thresholds.turboEnterShortRemainingPercent &&
            shortWindow.deltaPercent >= thresholds.turboEnterShortDeltaPercent;
      if (!shortHealthyForTurbo) {
        tier = "balanced";
        shortWindowCapped = true;
      }
    }
  }

  let resetlessApplied = false;
  if (
    resetlessConstraint !== null &&
    quotaPaceTierSeverity(resetlessConstraint.tier) > quotaPaceTierSeverity(tier)
  ) {
    tier = resetlessConstraint.tier;
    resetlessApplied = true;
    if (resetlessConstraint.window.kind === "session" && longWindow !== null) {
      shortWindowCapped = true;
    }
  }

  const primaryMetric =
    shortWindowCapped && shortWindow !== null ? shortWindow : (longWindow ?? shortWindow);
  const deltaPercent = resetlessApplied ? null : (primaryMetric?.deltaPercent ?? null);
  const resetsAt = primaryMetric?.resetsAt ?? longWindow?.resetsAt ?? shortWindow?.resetsAt ?? null;

  let reason: string;
  if (resetlessApplied && resetlessConstraint !== null) {
    const label = windowKindLabel(resetlessConstraint.window.kind);
    reason =
      resetlessConstraint.tier === "critical"
        ? `${label} 余 ${Math.round(resetlessConstraint.remainingQuotaPercent)}%`
        : `${label}偏紧（余 ${Math.round(resetlessConstraint.remainingQuotaPercent)}%）`;
  } else if (tier === "critical") {
    const source =
      shortWindowCapped && shortWindow !== null ? shortWindow : (longWindow ?? shortWindow)!;
    const label = source.kind === "session" ? "5h" : source.kind === "weekly" ? "周窗" : "月窗";
    const resetSuffix =
      source.resetsAt !== undefined
        ? `，距重置 ${formatDurationCompact(Date.parse(source.resetsAt) - input.nowMs)}`
        : "";
    reason = `${label} 余 ${Math.round(source.remainingQuotaPercent)}%${resetSuffix}`;
  } else if (tier === "tight") {
    if (shortWindowCapped && shortWindow !== null) {
      const resetSuffix =
        shortWindow.resetsAt !== undefined
          ? `，距重置 ${formatDurationCompact(Date.parse(shortWindow.resetsAt) - input.nowMs)}`
          : "";
      reason = `5h 余 ${Math.round(shortWindow.remainingQuotaPercent)}%${resetSuffix}`;
    } else {
      const source = longWindow ?? shortWindow!;
      const label = source.kind === "weekly" ? "周窗" : source.kind === "monthly" ? "月窗" : "5h";
      reason = `${label}偏紧 ${formatSignedPercent(source.deltaPercent)}（余 ${Math.round(source.remainingQuotaPercent)}%）`;
    }
  } else if (tier === "turbo") {
    const source = longWindow!;
    const label = source.kind === "weekly" ? "周窗" : "月窗";
    reason = `${label}余量充裕 ${formatSignedPercent(source.deltaPercent)}${shortWindow !== null ? "，短窗健康" : ""}`;
  } else {
    const source = longWindow ?? shortWindow!;
    const label = source.kind === "weekly" ? "周窗" : source.kind === "monthly" ? "月窗" : "5h";
    reason = shortWindowCapped
      ? `${label}盈余 ${formatSignedPercent(source.deltaPercent)}，但 5h 短窗收口`
      : `${label}余 ${Math.round(source.remainingQuotaPercent)}%（${formatSignedPercent(source.deltaPercent)}）`;
  }

  return {
    bucketId: input.bucketId,
    label: input.label,
    tier,
    deltaPercent,
    longWindow,
    shortWindow,
    shortWindowCapped,
    resetsAt: resetsAt === null ? null : IsoDateTime.make(resetsAt),
    reason,
  };
}

interface BucketGroup {
  readonly bucketId: string;
  readonly label: string;
  readonly primary: boolean;
  readonly windows: Array<ServerProviderUsageWindow>;
}

function classifyAntigravityBucket(window: ServerProviderUsageWindow): {
  readonly bucketId: string;
  readonly label: string;
  readonly primary: boolean;
} {
  const idLower = window.id.toLowerCase();
  const labelLower = window.label.trim().toLowerCase();
  if (
    idLower.startsWith("gemini-") ||
    labelLower === "session" ||
    labelLower === "weekly" ||
    labelLower.startsWith("gemini ")
  ) {
    return { bucketId: "gemini", label: "Gemini", primary: true };
  }
  if (idLower.startsWith("3p-") || labelLower.includes("claude") || labelLower.includes("gpt")) {
    return { bucketId: "3p", label: "3P", primary: false };
  }
  return { bucketId: window.id, label: window.label, primary: false };
}

function groupProviderWindows(
  driver: ServerProvider["driver"],
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ReadonlyArray<BucketGroup> {
  const normalized = planUsageWindows(driver, windows);
  const groups = new Map<string, BucketGroup>();
  const push = (
    bucketId: string,
    label: string,
    primary: boolean,
    window: ServerProviderUsageWindow,
  ) => {
    const existing = groups.get(bucketId);
    if (existing !== undefined) {
      existing.windows.push(window);
      return;
    }
    groups.set(bucketId, { bucketId, label, primary, windows: [window] });
  };

  if (driver === "antigravity") {
    for (const window of normalized) {
      const target = classifyAntigravityBucket(window);
      push(target.bucketId, target.label, target.primary, window);
    }
    return [...groups.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  if (driver === "claudeAgent") {
    const hasRolling = normalized.some((w) => w.id === "five_hour" || w.id === "seven_day");
    for (const window of normalized) {
      if (hasRolling && window.id === "monthly_spend") continue;
      if (window.id.startsWith("seven_day_")) {
        const suffix = window.id.slice("seven_day_".length);
        push(window.id, window.label || suffix, false, window);
      } else {
        push("default", "default", true, window);
      }
    }
    return [...groups.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  if (driver === "cursor") {
    const hasApi = normalized.some((w) => w.id === "apiPercentUsed");
    const hasAuto = normalized.some((w) => w.id === "autoPercentUsed");
    const hasTotal = normalized.some((w) => w.id === "totalPercentUsed");
    for (const window of normalized) {
      if (hasApi && hasAuto && window.id === "totalPercentUsed") continue;
      if (window.id === "apiPercentUsed") {
        push("api", "API", true, window);
      } else if (window.id === "autoPercentUsed") {
        push("auto", "Auto", !hasApi && !hasTotal, window);
      } else {
        push("default", "default", !hasApi, window);
      }
    }
    return [...groups.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  if (driver === "opencode") {
    for (const window of normalized) {
      if (window.id.startsWith("go_")) {
        push("go", "Go", false, window);
      } else if (window.modelIds?.length || window.providerIds?.length) {
        push(window.id, window.label, false, window);
      } else {
        push("default", "default", true, window);
      }
    }
    return [...groups.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  for (const window of normalized) {
    if (driver === "copilot") {
      push("default", "default", true, window);
    } else if (window.modelIds?.length || window.providerIds?.length) {
      push(window.id, window.label, false, window);
    } else {
      push("default", "default", true, window);
    }
  }
  return [...groups.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
}

function isFreshUsageLimits(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
  maxUsageAgeMs: number,
): limits is ServerProviderUsageLimits {
  if (!limits || limits.unavailable || limits.needsUsageAccess) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedAtMs)) return false;
  const ageMs = nowMs - checkedAtMs;
  return ageMs >= -MAX_CLOCK_SKEW_MS && ageMs <= maxUsageAgeMs;
}

export function quotaPaceBucketKey(providerInstanceId: string, bucketId: string): string {
  return `${providerInstanceId}\0${bucketId}`;
}

export function evaluateProviderQuotaPace(input: {
  readonly provider: ServerProvider;
  readonly limitsOverride?: ServerProviderUsageLimits | undefined;
  readonly nowMs: number;
  readonly previousBucketTiers?: ReadonlyMap<string, QuotaPaceTier> | undefined;
  readonly maxUsageAgeMs?: number | undefined;
  readonly thresholds?: QuotaPaceThresholds | undefined;
}): ProviderQuotaPaceSnapshot {
  const { provider, nowMs } = input;
  const limits = input.limitsOverride ?? provider.usageLimits;
  const maxUsageAgeMs = input.maxUsageAgeMs ?? DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS;

  const unmeasured: ProviderQuotaPaceSnapshot = {
    providerInstanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    tier: "unmeasured",
    primaryBucket: null,
    buckets: [],
    tighterSubBuckets: [],
    checkedAt: limits?.checkedAt ? IsoDateTime.make(limits.checkedAt) : null,
  };

  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated" ||
    !isFreshUsageLimits(limits, nowMs, maxUsageAgeMs)
  ) {
    return unmeasured;
  }

  const groups = groupProviderWindows(provider.driver, limits.windows);
  if (groups.length === 0) return unmeasured;

  const buckets: Array<QuotaPaceBucketSnapshot> = groups.map((group) =>
    evaluateBucketQuotaPace({
      bucketId: group.bucketId,
      label: group.label,
      windows: group.windows,
      nowMs,
      previousTier: input.previousBucketTiers?.get(
        quotaPaceBucketKey(provider.instanceId, group.bucketId),
      ),
      thresholds: input.thresholds,
    }),
  );

  const primaryIndex = groups.findIndex((group) => group.primary);
  const primaryBucket = (primaryIndex >= 0 ? buckets[primaryIndex] : buckets[0]) ?? null;
  if (primaryBucket === null) return unmeasured;

  const primarySeverity = quotaPaceTierSeverity(primaryBucket.tier);
  const tighterSubBuckets: Array<QuotaPaceTighterSubBucket> = buckets
    .filter(
      (bucket) =>
        bucket.bucketId !== primaryBucket.bucketId &&
        bucket.tier !== "unmeasured" &&
        quotaPaceTierSeverity(bucket.tier) > primarySeverity,
    )
    .map((bucket) => ({
      bucketId: bucket.bucketId,
      label: bucket.label,
      tier: bucket.tier,
    }));

  return {
    providerInstanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    tier: primaryBucket.tier,
    primaryBucket,
    buckets,
    tighterSubBuckets,
    checkedAt: IsoDateTime.make(limits.checkedAt),
  };
}

/** Finds the pace bucket governing a specific model on a provider instance. */
export function quotaPaceBucketForModel(
  snapshot: ProviderQuotaPaceSnapshot | undefined,
  model: string,
): QuotaPaceBucketSnapshot | null {
  if (!snapshot || snapshot.buckets.length === 0) return null;
  if (snapshot.driver === "antigravity") {
    const family = model.toLowerCase().match(/^(gemini|claude|gpt)-/)?.[1];
    if (family === "gemini") {
      return (
        snapshot.buckets.find((bucket) => bucket.bucketId === "gemini") ?? snapshot.primaryBucket
      );
    }
    if (family === "claude" || family === "gpt") {
      return snapshot.buckets.find((bucket) => bucket.bucketId === "3p") ?? snapshot.primaryBucket;
    }
  }
  if (snapshot.driver === "cursor") {
    const api = snapshot.buckets.find((bucket) => bucket.bucketId === "api");
    const auto = snapshot.buckets.find((bucket) => bucket.bucketId === "auto");
    if (api && auto) {
      // Mirrors usageLimits.ts: Auto/Grok/Composer can spill from auto into api, while third-party models use api only.
      if (/^(auto|default|grok|composer)/i.test(model)) {
        if (auto.tier === "unmeasured") return api;
        if (api.tier === "unmeasured") return auto;
        return quotaPaceTierSeverity(auto.tier) <= quotaPaceTierSeverity(api.tier) ? auto : api;
      }
      return api;
    }
    return snapshot.primaryBucket;
  }
  if (snapshot.driver === "opencode") {
    if (model.startsWith("opencode-go/")) {
      const go = snapshot.buckets.find((bucket) => bucket.bucketId === "go");
      const fallback = snapshot.buckets.find((bucket) => bucket.bucketId === "default");
      if (go && fallback) {
        return quotaPaceTierSeverity(go.tier) >= quotaPaceTierSeverity(fallback.tier)
          ? go
          : fallback;
      }
      return go ?? fallback ?? null;
    }
    // Non-Go OpenCode models are independent of `go_*` subscription windows.
    return snapshot.buckets.find((bucket) => bucket.bucketId === "default") ?? null;
  }
  if (snapshot.driver === "claudeAgent") {
    const scoped = snapshot.buckets.find(
      (bucket) =>
        bucket.bucketId.startsWith("seven_day_") &&
        windowLimitsModel({ id: bucket.bucketId }, model),
    );
    if (scoped && quotaPaceTierSeverity(scoped.tier) > quotaPaceTierSeverity(snapshot.tier)) {
      return scoped;
    }
  }
  return snapshot.primaryBucket;
}

const TIER_EMOJI: Record<Exclude<QuotaPaceTier, "unmeasured">, string> = {
  turbo: "🔥",
  balanced: "✅",
  tight: "⚠️",
  critical: "🛑",
};

function tierGuidance(
  tier: Exclude<QuotaPaceTier, "unmeasured">,
  abundantAlternatives: readonly string[],
): string {
  switch (tier) {
    case "turbo":
      return "当前任务内可积极并行、选强模型/高思考并加独立复核；清积压先提议不越权。";
    case "balanced":
      return "按任务难度与风险常规派单。";
    case "tight":
      return abundantAlternatives.length > 0
        ? `收紧并发，常规活下探轻量档或改派 ${abundantAlternatives.join("/")}。`
        : "收紧并发，常规活下探轻量档并优先复用已有结论。";
    case "critical":
      return abundantAlternatives.length > 0
        ? `暂停非必要新派单，优先改派 ${abundantAlternatives.join("/")}，待重置后恢复。`
        : "仅保留关键收尾或紧急任务，暂停非必要新派单，待重置后恢复。";
  }
}

function providerPromptLabel(snapshot: ProviderQuotaPaceSnapshot): string {
  const base = snapshot.providerInstanceId;
  const bucketLabel =
    snapshot.primaryBucket &&
    snapshot.primaryBucket.label !== "default" &&
    snapshot.primaryBucket.label.toLowerCase() !== base.toLowerCase()
      ? ` (${snapshot.primaryBucket.label})`
      : "";
  return `${base}${bucketLabel}`;
}

export function formatQuotaPacingPromptBlock(
  snapshots: ReadonlyArray<ProviderQuotaPaceSnapshot>,
  mode: QuotaPaceMode = "auto",
  actionMode: QuotaPaceActionMode = "advisory",
): string {
  const measured = snapshots.filter(
    (
      snapshot,
    ): snapshot is ProviderQuotaPaceSnapshot & {
      readonly tier: Exclude<QuotaPaceTier, "unmeasured">;
    } => snapshot.tier !== "unmeasured" && snapshot.primaryBucket !== null,
  );
  if (measured.length === 0) return "";

  const abundant = measured
    .filter((snapshot) => snapshot.tier === "turbo" || snapshot.tier === "balanced")
    .map((snapshot) => snapshot.providerInstanceId);

  const lines = measured.map((snapshot) => {
    const label = providerPromptLabel(snapshot);
    const reason = snapshot.primaryBucket?.reason ?? "";
    const subBucketHint =
      snapshot.tighterSubBuckets.length > 0
        ? `；${snapshot.tighterSubBuckets
            .map((sub) => (sub.tier === "unmeasured" ? "" : `${sub.label}:${TIER_EMOJI[sub.tier]}`))
            .filter(Boolean)
            .join(" ")}`
        : "";
    const others = abundant.filter((id) => id !== snapshot.providerInstanceId);
    const guidance = tierGuidance(snapshot.tier, others);
    return `- ${label}: ${snapshot.tier}（${reason}${subBucketHint}）→ ${guidance}`;
  });

  const actionAttr =
    mode === "auto" && actionMode === "auto_downgrade" ? ' action="auto_downgrade"' : "";
  return [`<quota_pacing mode="${mode}"${actionAttr}>`, ...lines, "</quota_pacing>"].join("\n");
}

/**
 * Stable discrete signature over provider tiers and tighter sub-buckets only.
 * Percentage jitter within the same discrete tier yields an identical signature,
 * preventing redundant `<quota_pacing>` tail re-injection.
 */
export function quotaPacingSignature(
  mode: QuotaPaceMode,
  snapshots: ReadonlyArray<ProviderQuotaPaceSnapshot>,
  actionMode: QuotaPaceActionMode = "advisory",
): string {
  const parts = snapshots
    .filter((snapshot) => snapshot.tier !== "unmeasured")
    .sort((left, right) => left.providerInstanceId.localeCompare(right.providerInstanceId))
    .map((snapshot) => {
      const sub = [...snapshot.tighterSubBuckets]
        .sort((a, b) => a.bucketId.localeCompare(b.bucketId))
        .map((item) => `${item.bucketId}=${item.tier}`)
        .join(",");
      return `${snapshot.providerInstanceId}:${snapshot.tier}${sub ? `[${sub}]` : ""}`;
    });
  const actionSuffix = mode === "auto" && actionMode === "auto_downgrade" ? "|auto_downgrade" : "";
  return `${mode}${actionSuffix}|${parts.join(";")}`;
}
