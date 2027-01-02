import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuotaPacingService from "./QuotaPacingService.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const NOW_ISO = "2026-12-28T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const WEEK_RESETS_30PCT_LEFT = "2026-12-30T14:24:00.000Z"; // ~50.4h left of 168h => 30% remaining time

function makeProvider(
  instanceId: string,
  driver: string,
  patch: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW_ISO,
    slashCommands: [],
    skills: [],
    models: [],
    ...patch,
  };
}

function makeWeeklyWindow(usedPercent: number): ServerProviderUsageWindow {
  return {
    id: "weekly",
    kind: "weekly",
    label: "Weekly",
    usedPercent,
    resetsAt: WEEK_RESETS_30PCT_LEFT,
    windowDurationMins: 10080,
  };
}

function makeLayer(input: {
  readonly providersRef: Ref.Ref<ReadonlyArray<ServerProvider>>;
  readonly usageSourcesRef: Ref.Ref<ReadonlyArray<UsageLimitSourceSnapshot>>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const registryLayer = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
      ProviderRegistry.ProviderRegistry.of({
        ...base,
        getProviders: Ref.get(input.providersRef),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistryMock.layer([])));

  const sourcesLayer = Layer.effect(
    UsageLimitSources.UsageLimitSources,
    Effect.gen(function* () {
      const updates = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      return UsageLimitSources.UsageLimitSources.of({
        current: Ref.get(input.usageSourcesRef),
        refresh: Ref.get(input.usageSourcesRef).pipe(
          Effect.flatMap((snapshots) => PubSub.publish(updates, snapshots)),
          Effect.asVoid,
        ),
        streamChanges: Stream.fromPubSub(updates),
        consumeResetCredit: ({ sourceId, accountId }) =>
          Effect.die(`unexpected consumeResetCredit(${sourceId}, ${accountId})`),
      });
    }),
  );

  return QuotaPacingService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(registryLayer, sourcesLayer, ServerSettings.layerTest(input.settings)),
    ),
  );
}

describe("QuotaPacingService", () => {
  it.effect("maintains per-bucket hysteresis across consecutive evaluations without flapping", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      // 30% remaining time.
      // 1) used=50% => remQuota=50%, delta=+20% (>= +15% enter turbo) => turbo.
      // 2) used=58% => remQuota=42%, delta=+12% (between +8% exit and +15% enter) => stays turbo!
      // 3) used=65% => remQuota=35%, delta=+5% (< +8% exit) => drops to balanced!
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider("codex", "codex", {
          usageLimits: { checkedAt: NOW_ISO, windows: [makeWeeklyWindow(50)] },
        }),
      ]);
      const usageSourcesRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);

      yield* Effect.gen(function* () {
        const service = yield* QuotaPacingService.QuotaPacingService;

        const first = yield* service.getSnapshot();
        expect(first.mode).toBe("auto");
        expect(first.activeProfileId).toBe("auto");
        expect(first.providers).toHaveLength(1);
        expect(first.providers[0]?.tier).toBe("turbo");

        yield* Ref.set(providersRef, [
          makeProvider("codex", "codex", {
            usageLimits: { checkedAt: NOW_ISO, windows: [makeWeeklyWindow(58)] },
          }),
        ]);
        const second = yield* service.getSnapshot();
        expect(second.providers[0]?.tier).toBe("turbo");

        yield* Ref.set(providersRef, [
          makeProvider("codex", "codex", {
            usageLimits: { checkedAt: NOW_ISO, windows: [makeWeeklyWindow(65)] },
          }),
        ]);
        const third = yield* service.getSnapshot();
        expect(third.providers[0]?.tier).toBe("balanced");
      }).pipe(Effect.provide(makeLayer({ providersRef, usageSourcesRef })));
    }),
  );

  it.effect(
    "merges bound HTTP UsageLimitSources, reports manual override mode, and filters disabled project providers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const projectId = ProjectId.make("project-pacing");
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider("codex", "codex"),
          makeProvider("claudeAgent", "claudeAgent", {
            usageLimits: { checkedAt: NOW_ISO, windows: [makeWeeklyWindow(92)] },
          }),
          makeProvider("disabledProv", "grok", { enabled: false }),
        ]);
        const usageSourcesRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([
          {
            id: UsageLimitSourceId.make("http-codex"),
            kind: "http",
            label: "Codex Proxy",
            checkedAt: NOW_ISO,
            accounts: [],
            quotaAccounts: [
              {
                id: "acct-1",
                label: "Codex Primary",
                providerInstanceId: ProviderInstanceId.make("codex"),
                windows: [makeWeeklyWindow(20)],
              },
            ],
          },
        ]);

        const layer = makeLayer({
          providersRef,
          usageSourcesRef,
          settings: {
            projectSettingsOverrides: {
              [projectId]: {
                coordinatorProfileId: "turbo",
                providerInstances: {
                  [ProviderInstanceId.make("claudeAgent")]: { enabled: false },
                },
              },
            },
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* QuotaPacingService.QuotaPacingService;

          const globalSnap = yield* service.getSnapshot();
          expect(globalSnap.mode).toBe("auto");
          expect(globalSnap.providers.map((p) => [p.providerInstanceId, p.tier])).toEqual([
            ["codex", "turbo"],
            ["claudeAgent", "critical"],
          ]);

          const projectSnap = yield* service.getSnapshot({ projectId });
          expect(projectSnap.mode).toBe("manual");
          expect(projectSnap.activeProfileId).toBe("turbo");
          expect(projectSnap.providers.map((p) => p.providerInstanceId)).toEqual(["codex"]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "clears previousBucketTiers keys by provider prefix when a provider becomes unmeasured or a sub-bucket disappears",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider("codex", "codex", {
            usageLimits: { checkedAt: NOW_ISO, windows: [makeWeeklyWindow(50)] }, // delta +20% -> enters turbo
          }),
          makeProvider("antigravity", "antigravity", {
            usageLimits: {
              checkedAt: NOW_ISO,
              windows: [
                { ...makeWeeklyWindow(45), id: "gemini-weekly", label: "Weekly" },
                { ...makeWeeklyWindow(50), id: "3p-weekly", label: "Claude and GPT weekly" }, // enters turbo
              ],
            },
          }),
        ]);
        const usageSourcesRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);

        yield* Effect.gen(function* () {
          const service = yield* QuotaPacingService.QuotaPacingService;
          const first = yield* service.getSnapshot();
          expect(first.providers.find((p) => p.providerInstanceId === "codex")?.tier).toBe("turbo");
          expect(
            first.providers
              .find((p) => p.providerInstanceId === "antigravity")
              ?.buckets.find((b) => b.bucketId === "3p")?.tier,
          ).toBe("turbo");

          // Codex becomes overall unmeasured (empty buckets), and Antigravity's 3p sub-bucket disappears.
          yield* Ref.set(providersRef, [
            makeProvider("codex", "codex", {
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [],
                unavailable: { reason: "probeFailed" },
              },
            }),
            makeProvider("antigravity", "antigravity", {
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [{ ...makeWeeklyWindow(45), id: "gemini-weekly", label: "Weekly" }],
              },
            }),
          ]);
          const mid = yield* service.getSnapshot();
          expect(mid.providers.find((p) => p.providerInstanceId === "codex")?.tier).toBe(
            "unmeasured",
          );

          // Both return at used=58% (delta=+12%, strictly inside turbo hysteresis band).
          // Because old keys were pruned, neither retains stale turbo hysteresis and both evaluate as balanced.
          yield* Ref.set(providersRef, [
            makeProvider("codex", "codex", {
              usageLimits: { checkedAt: NOW_ISO, windows: [makeWeeklyWindow(58)] },
            }),
            makeProvider("antigravity", "antigravity", {
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [
                  { ...makeWeeklyWindow(45), id: "gemini-weekly", label: "Weekly" },
                  { ...makeWeeklyWindow(58), id: "3p-weekly", label: "Claude and GPT weekly" },
                ],
              },
            }),
          ]);
          const recovered = yield* service.getSnapshot();
          expect(recovered.providers.find((p) => p.providerInstanceId === "codex")?.tier).toBe(
            "balanced",
          );
          expect(
            recovered.providers
              .find((p) => p.providerInstanceId === "antigravity")
              ?.buckets.find((b) => b.bucketId === "3p")?.tier,
          ).toBe("balanced");
        }).pipe(Effect.provide(makeLayer({ providersRef, usageSourcesRef })));
      }),
  );
});
