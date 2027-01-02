import { IsoDateTime, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveCoordinatorProfile } from "@t3tools/contracts/coordinatorProfiles";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import {
  QuotaPacingError,
  type ProviderQuotaPaceSnapshot,
  type QuotaPaceReport,
  type QuotaPaceTier,
} from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS,
  evaluateProviderQuotaPace,
  quotaPaceBucketKey,
} from "@t3tools/shared/quotaPacing";
import { accountKeyResolver, nativeAccountReport } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

function resolveEffectiveLimits(input: {
  readonly provider: ServerProvider;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageSources: UsageLimitSourceSnapshots;
  readonly nowMs: number;
  readonly maxUsageAgeMs: number;
}): ServerProviderUsageLimits | undefined {
  const { provider, providers, usageSources, nowMs, maxUsageAgeMs } = input;
  const fresh = (iso: string) => {
    const age = nowMs - Date.parse(iso);
    return age >= -5_000 && age <= maxUsageAgeMs;
  };
  const readable = (limits: ServerProviderUsageLimits | undefined) =>
    limits && !limits.unavailable && !limits.needsUsageAccess && fresh(limits.checkedAt)
      ? limits
      : undefined;

  let native = readable(provider.usageLimits);
  if (!native && !provider.auth.endpoint && !provider.auth.endpointUnknown) {
    const resolveKey = accountKeyResolver(
      providers.filter((entry) => entry.enabled).map(nativeAccountReport),
    );
    const key = resolveKey(nativeAccountReport(provider));
    if (key) {
      for (const peer of providers) {
        if (!peer.enabled || peer.auth.endpoint || peer.auth.endpointUnknown) continue;
        if (resolveKey(nativeAccountReport(peer)) !== key) continue;
        const peerLimits = readable(peer.usageLimits);
        if (
          peerLimits &&
          (!native || Date.parse(peerLimits.checkedAt) > Date.parse(native.checkedAt))
        ) {
          native = peerLimits;
        }
      }
    }
  }

  const boundHttp = usageSources.flatMap((source) =>
    source.kind === "http" && !source.error && fresh(source.checkedAt)
      ? (source.quotaAccounts ?? [])
          .filter((entry) => entry.providerInstanceId === provider.instanceId)
          .map((entry) => ({ checkedAt: source.checkedAt, windows: entry.windows }))
      : [],
  );

  if (!native && boundHttp.length === 0) return provider.usageLimits;
  if (boundHttp.length === 0) return native;
  const base = native ?? { checkedAt: boundHttp[0]!.checkedAt, windows: [] };
  return {
    ...base,
    windows: [...base.windows, ...boundHttp.flatMap((entry) => entry.windows)],
  };
}

export class QuotaPacingService extends Context.Service<
  QuotaPacingService,
  {
    readonly getSnapshot: (input?: {
      readonly projectId?: ProjectId | null | undefined;
    }) => Effect.Effect<QuotaPaceReport, QuotaPacingError>;
    readonly evaluateProviders: (input: {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly usageSources?: UsageLimitSourceSnapshots | undefined;
      readonly projectId?: ProjectId | null | undefined;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<ProviderQuotaPaceSnapshot>>;
  }
>()("t3/usage/QuotaPacingService") {}

const make = Effect.gen(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const usageLimitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const previousBucketTiers = new Map<string, QuotaPaceTier>();

  const evaluateWithState = (input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly usageSources: UsageLimitSourceSnapshots;
    readonly nowMs: number;
    readonly projectId?: ProjectId | null | undefined;
    readonly settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  }): ReadonlyArray<ProviderQuotaPaceSnapshot> => {
    const snapshots: Array<ProviderQuotaPaceSnapshot> = [];
    for (const provider of input.providers) {
      if (!provider.enabled) continue;
      if (
        input.settings &&
        input.projectId != null &&
        !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, provider.instanceId)
      ) {
        continue;
      }
      const limitsOverride = resolveEffectiveLimits({
        provider,
        providers: input.providers,
        usageSources: input.usageSources,
        nowMs: input.nowMs,
        maxUsageAgeMs: DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS,
      });
      const snapshot = evaluateProviderQuotaPace({
        provider,
        limitsOverride,
        nowMs: input.nowMs,
        previousBucketTiers,
        maxUsageAgeMs: DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS,
      });
      const prefix = `${provider.instanceId}\0`;
      const activeKeys = new Set<string>();
      for (const bucket of snapshot.buckets) {
        const key = quotaPaceBucketKey(provider.instanceId, bucket.bucketId);
        if (bucket.tier === "unmeasured") {
          previousBucketTiers.delete(key);
        } else {
          activeKeys.add(key);
          previousBucketTiers.set(key, bucket.tier);
        }
      }
      for (const key of previousBucketTiers.keys()) {
        if (key.startsWith(prefix) && !activeKeys.has(key)) {
          previousBucketTiers.delete(key);
        }
      }
      snapshots.push(snapshot);
    }
    return snapshots;
  };

  const evaluateProviders: QuotaPacingService["Service"]["evaluateProviders"] = Effect.fn(
    "QuotaPacingService.evaluateProviders",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const usageSources =
      input.usageSources ??
      (Option.isSome(usageLimitSourcesOpt)
        ? yield* usageLimitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
        : []);
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    return evaluateWithState({
      providers: input.providers,
      usageSources,
      nowMs,
      projectId: input.projectId,
      ...(settings ? { settings } : {}),
    });
  });

  const getSnapshot: QuotaPacingService["Service"]["getSnapshot"] = Effect.fn(
    "QuotaPacingService.getSnapshot",
  )(function* (input) {
    const [providers, settings, nowMs] = yield* Effect.all([
      providerRegistry.getProviders.pipe(
        Effect.mapError((cause) => new QuotaPacingError({ operation: "getProviders", cause })),
      ),
      serverSettings.getSettings.pipe(
        Effect.mapError((cause) => new QuotaPacingError({ operation: "getSettings", cause })),
      ),
      Clock.currentTimeMillis,
    ]);
    const usageSources = Option.isSome(usageLimitSourcesOpt)
      ? yield* usageLimitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
      : [];
    const activeProfile = resolveCoordinatorProfile(settings, input?.projectId ?? null);
    const mode = activeProfile.id === "auto" ? ("auto" as const) : ("manual" as const);
    const evaluated = evaluateWithState({
      providers,
      usageSources,
      nowMs,
      projectId: input?.projectId,
      settings,
    });
    return {
      generatedAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs))),
      mode,
      activeProfileId: activeProfile.id,
      providers: [...evaluated],
    };
  });

  return QuotaPacingService.of({ getSnapshot, evaluateProviders });
});

export const layer = Layer.effect(QuotaPacingService, make);
