import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  delegatedAppThreadModelTier,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as QuotaPacingService from "../usage/QuotaPacingService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import { isTierHandoffCommandId, planModelTierHardLimitHandoff } from "./ModelTierHandoff.ts";
import {
  autoDowngradeOnQuotaPressureFromSettings,
  routingModeFromCoordinatorProfile,
} from "./ModelTierResolution.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const usageLimitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const delegateLaunchesOpt = yield* Effect.serviceOption(DelegateLaunches.DelegateLaunches);
  const quotaPacingOpt = yield* Effect.serviceOption(QuotaPacingService.QuotaPacingService);
  const due = DueHint.make();
  // Prevents a skipped/failed hard-limit handoff on the same failed run from busy-looping.
  const skippedHandoffKeys = new Set<string>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () =>
      Effect.sync(() => skippedHandoffKeys.clear()).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      modelTierHandoff: preferences.modelTiers.enabled,
    });
    let acted = false;
    for (const thread of candidates) {
      if (
        preferences.modelTiers.enabled &&
        thread.status === "failed" &&
        thread.lastErrorClass === "usage_limit" &&
        thread.latestRunId !== null &&
        thread.archivedAt === null &&
        thread.settledOverride !== "settled" &&
        thread.pendingRuntimeRequest === null &&
        Option.isSome(providerRegistryOpt)
      ) {
        const handoffKey = `${thread.id}:${thread.latestRunId}`;
        if (!skippedHandoffKeys.has(handoffKey)) {
          const handedOff = yield* Effect.gen(function* () {
            const records = yield* projections.getThreadRecords(
              thread.id,
              ["runs", "messages", "turnItems"],
              { turnItemTypes: ["error"], turnItemRunId: thread.latestRunId! },
            );
            const modelTier = delegatedAppThreadModelTier(records.thread);
            if (modelTier === undefined) return false;
            const latestRun = records.runs.find((run) => run.id === thread.latestRunId);
            if (latestRun === undefined || latestRun.status !== "failed") return false;
            const alreadyHandedOff =
              records.messages.some((message) => isTierHandoffCommandId(message.id)) ||
              records.runs.some((run) => run.modelTierHandoffOfRunId !== undefined);
            const errorItem = records.turnItems.find(
              (item): item is Extract<(typeof records.turnItems)[number], { type: "error" }> =>
                item.type === "error" && item.status === "failed" && item.runId === latestRun.id,
            );
            const allProviders = yield* providerRegistryOpt.value.getProviders;
            const providers = allProviders.filter((provider) =>
              resolveProjectProviderInstanceEnabled(
                preferences,
                records.thread.projectId,
                provider.instanceId,
              ),
            );
            const usageSources = Option.isSome(usageLimitSourcesOpt)
              ? yield* usageLimitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
              : [];
            const quotaBlocks = Option.isSome(delegateLaunchesOpt)
              ? yield* delegateLaunchesOpt.value.quotaBlocks.pipe(Effect.orElseSucceed(() => []))
              : [];
            const quotaPaceSnapshots = Option.isSome(quotaPacingOpt)
              ? yield* quotaPacingOpt.value
                  .evaluateProviders({
                    providers,
                    usageSources,
                    projectId: records.thread.projectId,
                    nowMs,
                  })
                  .pipe(Effect.orElseSucceed(() => []))
              : [];
            const plan = planModelTierHardLimitHandoff({
              threadId: thread.id,
              failedRunId: latestRun.id,
              modelTier,
              currentSelection: records.thread.modelSelection,
              failure: errorItem?.failure ?? null,
              alreadyHandedOff,
              modelTiers: preferences.modelTiers,
              projectOverrides:
                preferences.projectSettingsOverrides[records.thread.projectId]?.modelTierOverrides,
              mode: routingModeFromCoordinatorProfile(preferences, records.thread.projectId),
              autoDowngradeOnQuotaPressure: autoDowngradeOnQuotaPressureFromSettings(
                preferences,
                records.thread.projectId,
              ),
              providers,
              usageSources,
              quotaBlocks,
              quotaPaceSnapshots,
              nowMs,
            });
            if (plan.action === "handoff") {
              const result = yield* threads.dispatch(plan.command);
              const startedRun = result.storedEvents.some(
                (stored) => stored.event.type === "run.created",
              );
              if (startedRun) {
                return true;
              }
              skippedHandoffKeys.add(handoffKey);
              return false;
            }
            if (plan.action === "blocked") {
              yield* Effect.logInfo("orchestration-v2.model-tier-handoff.blocked", {
                threadId: thread.id,
                requestedTier: plan.requestedTier,
                reason: plan.reason,
                retryAt: plan.retryAt,
              });
            }
            return false;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.model-tier-handoff.failed", {
                threadId: thread.id,
                cause,
              }).pipe(
                Effect.tap(() => Effect.sync(() => skippedHandoffKeys.add(handoffKey))),
                Effect.as(false),
              ),
            ),
          );
          if (handedOff) {
            acted = true;
            continue;
          }
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
