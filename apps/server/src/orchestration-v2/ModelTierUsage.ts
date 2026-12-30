import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  accountKeyResolver,
  exhaustedUsageWindow,
  hubRoutes,
  instanceHubs,
  nativeAccountReport,
} from "@t3tools/shared/usageLimits";

export interface ModelTierSignals {
  readonly now: number;
  readonly maxUsageAgeMs: number;
  readonly providers: readonly ServerProvider[];
  readonly usageSources?: UsageLimitSourceSnapshots;
}

interface Quota {
  readonly remainingPercent: number | null;
  readonly retryAt: number | null;
}

const unknown: Quota = { remainingPercent: null, retryAt: null };
const MAX_CLOCK_SKEW_MS = 5_000;

function quotaForModel(
  provider: ServerProvider,
  model: string,
  limits: ServerProviderUsageLimits | undefined,
  now: number,
  minimum: number,
): Quota {
  if (!limits) return unknown;
  const windows = limits.windows;
  // Apply a warning line as a virtual limit so alternate pools, plan credits and
  // scoped models follow the same rules as a real exhaustion in shared/usageLimits.
  const blockedAt = (used: number, at: number) =>
    exhaustedUsageWindow(
      {
        ...provider,
        usageLimits: {
          ...limits,
          windows: windows.map((window) =>
            window.usedPercent >= used ? { ...window, usedPercent: 100 } : window,
          ),
        },
      },
      at,
      model,
    ) !== undefined;
  const used = [...new Set(windows.map((window) => window.usedPercent))]
    .sort((a, b) => b - a)
    .find((percent) => blockedAt(percent, now));
  if (used === undefined) return unknown;
  const remainingPercent = Math.max(0, Math.min(100, 100 - used));
  if (remainingPercent > 0 && remainingPercent >= minimum) {
    return { remainingPercent, retryAt: null };
  }
  const limited = windows.filter(
    (window) => window.usedPercent >= 100 || 100 - window.usedPercent < minimum,
  );
  const threshold = Math.min(...limited.map((window) => window.usedPercent));
  const retryAt = limited
    .flatMap((window) => (window.resetsAt ? [Date.parse(window.resetsAt)] : []))
    .sort((a, b) => a - b)
    .find((at) => at > now && !blockedAt(threshold, at));
  return { remainingPercent, retryAt: retryAt ?? null };
}

export function modelTierUsage(input: ModelTierSignals) {
  const { now, usageSources = [] } = input;
  const fresh = (iso: string) => {
    const age = now - Date.parse(iso);
    return age >= -MAX_CLOCK_SKEW_MS && age <= input.maxUsageAgeMs;
  };
  const readable = (limits: ServerProviderUsageLimits | undefined) =>
    limits && !limits.unavailable && !limits.needsUsageAccess && fresh(limits.checkedAt)
      ? limits
      : undefined;
  const providers = input.providers.filter((provider) => provider.enabled);
  const resolveKey = accountKeyResolver(providers.map(nativeAccountReport));
  const accounts = new Map<ProviderInstanceId, string>();
  const account = (id: ProviderInstanceId) => accounts.get(id) ?? id;
  const snapshots = new Map<string, ServerProviderUsageLimits>();
  for (const provider of providers.toSorted((a, b) => a.instanceId.localeCompare(b.instanceId))) {
    // A custom endpoint can use a different login from the provider's local one.
    if (!provider.auth.endpoint && !provider.auth.endpointUnknown) {
      const key = resolveKey(nativeAccountReport(provider));
      if (key) accounts.set(provider.instanceId, key);
    }
    const limits = readable(provider.usageLimits);
    if (!limits) continue;
    const key = account(provider.instanceId);
    const previous = snapshots.get(key);
    if (!previous || Date.parse(limits.checkedAt) > Date.parse(previous.checkedAt)) {
      snapshots.set(key, limits);
    }
  }

  const read = (provider: ServerProvider, model: string, minimum: number): Quota => {
    const hubs = instanceHubs(provider, usageSources).filter(
      (source) => source.kind === "cliproxy",
    );
    if (hubs.length) {
      const routes = hubRoutes(hubs, provider.driver, model);
      const pool = hubs.flatMap((source) =>
        source.error || !fresh(source.checkedAt) || source.unreadProviders?.length
          ? [unknown]
          : source.accounts
              .filter(routes)
              .map((entry) =>
                quotaForModel(
                  { ...provider, driver: entry.driver },
                  model,
                  readable(entry.usageLimits),
                  now,
                  minimum,
                ),
              ),
      );
      // A hub can route to any matching account. An unread one may still have room.
      if (pool.some((quota) => quota.remainingPercent === null)) return unknown;
      if (!pool.length) return unknown;
      const remainingPercent = Math.max(...pool.map((quota) => quota.remainingPercent ?? 0));
      const resets = pool.flatMap(({ retryAt }) => (retryAt === null ? [] : [retryAt]));
      return {
        remainingPercent,
        retryAt:
          (remainingPercent <= 0 || remainingPercent < minimum) && resets.length
            ? Math.min(...resets)
            : null,
      };
    }
    const native = snapshots.get(account(provider.instanceId));
    const bound = usageSources.flatMap((source) =>
      source.kind === "http" && !source.error && fresh(source.checkedAt)
        ? (source.quotaAccounts ?? [])
            .filter((entry) => entry.providerInstanceId === provider.instanceId)
            .map((entry) => ({ checkedAt: source.checkedAt, windows: entry.windows }))
        : [],
    );
    const latest = native ?? bound[0];
    if (!latest) return unknown;
    return quotaForModel(
      provider,
      model,
      bound.length
        ? {
            ...latest,
            windows: [...(native?.windows ?? []), ...bound.flatMap((entry) => entry.windows)],
          }
        : latest,
      now,
      minimum,
    );
  };
  return {
    read,
    sameAccount: (left: ProviderInstanceId, right: ProviderInstanceId) =>
      account(left) === account(right),
  };
}
