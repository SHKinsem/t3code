import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveCoordinatorProfile } from "@t3tools/contracts/coordinatorProfiles";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ModelTierId, ModelTierRouteSnapshot } from "@t3tools/contracts/modelTiers";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderQuotaPaceSnapshot } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS } from "@t3tools/shared/quotaPacing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { decideModelTierRoute } from "./ModelTierRouting.ts";

export function routingModeFromCoordinatorProfile(
  settings: Pick<
    ServerSettings,
    "coordinatorProfiles" | "coordinatorProfileId" | "projectSettingsOverrides"
  >,
  projectId: ProjectId | null,
): "economy" | "balanced" | "performance" {
  const active = resolveCoordinatorProfile(settings, projectId);
  if (active.id === "economy") return "economy";
  if (active.id === "turbo") return "performance";
  return "balanced";
}

export function autoDowngradeOnQuotaPressureFromSettings(
  settings: Pick<
    ServerSettings,
    | "coordinatorProfiles"
    | "coordinatorProfileId"
    | "quotaPacingActionMode"
    | "projectSettingsOverrides"
  >,
  projectId: ProjectId | null,
): boolean {
  const active = resolveCoordinatorProfile(settings, projectId);
  const quotaPacingActionMode =
    (projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.quotaPacingActionMode) ??
    settings.quotaPacingActionMode;
  return active.id === "auto" && quotaPacingActionMode === "auto_downgrade";
}

export const resolveModelTierCandidate = Effect.fn("ModelTierResolution.resolveCandidate")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly tier: ModelTierId;
    readonly policyVersion?: number | undefined;
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly driverKind?: ProviderDriverKind | undefined;
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly usageSources?: UsageLimitSourceSnapshots | undefined;
    readonly quotaBlocks?: readonly (readonly [ProviderInstanceId, string | null])[] | undefined;
    readonly quotaPaceSnapshots?: readonly ProviderQuotaPaceSnapshot[] | undefined;
    readonly nowMs: number;
    readonly skipProjectEnablementFilter?: boolean | undefined;
  }): Effect.fn.Return<
    {
      readonly selection: ModelSelection;
      readonly route: ModelTierRouteSnapshot;
      readonly warning: string | undefined;
    },
    OrchestratorMcpFailure
  > {
    const { modelTiers } = input.settings;
    if (input.policyVersion !== undefined && modelTiers.version !== input.policyVersion) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Model tier policy version mismatch (requested v${input.policyVersion}, target environment has v${modelTiers.version}). Sync model tier settings before retrying.`,
      });
    }
    const configuredIds = Object.keys(modelTiers.tiers);
    if (!modelTiers.enabled || configuredIds.length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: !modelTiers.enabled
          ? `Model tier ${input.tier} was requested, but model tiers are disabled on this environment.`
          : `Model tier ${input.tier} was requested, but model tiers are not configured on this environment.`,
      });
    }

    const filteredProviders = input.providers.filter((provider) => {
      if (
        !input.skipProjectEnablementFilter &&
        !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, provider.instanceId)
      ) {
        return false;
      }
      if (input.driverKind !== undefined && provider.driver !== input.driverKind) {
        return false;
      }
      return true;
    });

    const projectOverrides =
      input.settings.projectSettingsOverrides[input.projectId]?.modelTierOverrides;
    const mode = routingModeFromCoordinatorProfile(input.settings, input.projectId);
    const autoDowngradeOnQuotaPressure = autoDowngradeOnQuotaPressureFromSettings(
      input.settings,
      input.projectId,
    );

    const decision = decideModelTierRoute({
      now: input.nowMs,
      maxUsageAgeMs: DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS,
      providers: filteredProviders,
      ...(input.usageSources === undefined ? {} : { usageSources: input.usageSources }),
      ...(input.quotaBlocks === undefined ? {} : { quotaBlocks: input.quotaBlocks }),
      ...(input.quotaPaceSnapshots === undefined
        ? {}
        : { quotaPaceSnapshots: input.quotaPaceSnapshots }),
      tiers: modelTiers.tiers,
      ...(projectOverrides === undefined ? {} : { projectOverrides }),
      mode,
      autoDowngradeOnQuotaPressure,
      ...(input.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: input.providerInstanceId }),
      tier: input.tier,
    });

    if (decision.type === "invalid_tier") {
      const available =
        decision.available.length > 0 ? decision.available.join(", ") : "none configured";
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Unknown model tier ${input.tier}. Available tiers: ${available}.`,
      });
    }

    if (decision.type === "blocked") {
      const skippedSummary = decision.attempts
        .flatMap((attempt) =>
          attempt.candidates
            .filter((candidate) => candidate.reason !== "eligible")
            .map((candidate) => `${attempt.tier}/${candidate.id}:${candidate.reason}`),
        )
        .slice(0, 8)
        .join(", ");
      const retryPart =
        decision.retryAt === null
          ? ""
          : ` Earliest recovery: ${DateTime.formatIso(DateTime.makeUnsafe(decision.retryAt))}.`;
      const actionPart =
        decision.reason === "ask"
          ? " This tier is set to ask before downgrading; confirm downgrade or pick an explicit model."
          : " No eligible candidate remains in this tier or its downgrade tier.";
      return yield* new OrchestratorMcpFailure({
        code: "model_unavailable",
        message:
          `Model tier ${input.tier} has no available candidates (${decision.reason}).` +
          (skippedSummary ? ` Skipped: ${skippedSummary}.` : "") +
          retryPart +
          actionPart,
      });
    }

    if (decision.type !== "selected") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Model tier ${input.tier} could not be resolved.`,
      });
    }

    const skipped = decision.attempts.flatMap((attempt) =>
      attempt.candidates
        .filter((candidate) => candidate.reason !== "eligible")
        .map((candidate) => ({
          candidateId: candidate.id,
          reason: candidate.reason,
        })),
    );
    const route: ModelTierRouteSnapshot = {
      requestedTier: decision.requestedTier,
      resolvedTier: decision.tier,
      candidateId: decision.candidateId,
      downgraded: decision.downgraded,
      selectedBy: decision.selectedBy,
      skipped,
    };
    const warning = decision.downgraded
      ? `Model tier ${decision.requestedTier} was exhausted; downgraded to ${decision.tier} (${decision.selection.instanceId}/${decision.selection.model}).`
      : undefined;

    return {
      selection: decision.selection,
      route,
      warning,
    };
  },
);
