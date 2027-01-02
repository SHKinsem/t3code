import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestratorMcpTaskRole } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderQuotaPaceSnapshot } from "@t3tools/contracts/quotaPacing";
import { isProviderAvailable, type ServerProviderModel } from "@t3tools/contracts/server";
import { quotaPaceBucketForModel } from "@t3tools/shared/quotaPacing";
import { modelTierUsage, type ModelTierSignals } from "./ModelTierUsage.ts";

const tierIds = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9"] as const;
type TierId = (typeof tierIds)[number];
type Complexity = "simple" | "standard" | "complex";
type Mode = "economy" | "balanced" | "performance";

interface Candidate {
  readonly id: string;
  readonly selection: ModelSelection;
  readonly cost: "low" | "medium" | "high";
  readonly enabled?: boolean;
}

interface Tier {
  readonly candidates: readonly Candidate[];
  readonly minRemainingPercent: number;
  readonly onExhausted: "ask" | "downgrade";
  /** Ordered by default. Only peers without a user preference can be scored. */
  readonly ranking?: "ordered" | "weighted";
}

interface ProjectTierOverride {
  readonly order?: readonly string[];
  readonly disabled?: readonly string[];
  readonly additions?: readonly Candidate[];
}

export interface ModelTierRoutingInput extends ModelTierSignals {
  readonly tiers: Partial<Record<TierId, Tier>>;
  /** Only the target project's patch. Omitting a tier restores inheritance. */
  readonly projectOverrides?: Partial<Record<TierId, ProjectTierOverride>>;
  readonly mode?: Mode;
  readonly providerInstanceId?: ProviderInstanceId;
  /** The current DelegateLaunches.quotaBlocks snapshot, scoped by instance and optional model. */
  readonly quotaBlocks?: readonly (readonly [ProviderInstanceId, string | null])[];
  /** Optional real-time Pace Engine snapshots (#80): avoids `critical` buckets and breaks weighted ties. */
  readonly quotaPaceSnapshots?: readonly ProviderQuotaPaceSnapshot[];
  readonly cooldowns?: readonly {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string;
    readonly until: number;
  }[];
  readonly explicitSelection?: ModelSelection;
  readonly tier?: TierId;
  readonly task?: { readonly role: OrchestratorMcpTaskRole; readonly complexity: Complexity };
  readonly taskTiers?: Partial<
    Record<OrchestratorMcpTaskRole | "default", Partial<Record<Complexity, TierId>>>
  >;
  /**
   * When true (Auto Pace + auto_downgrade), allows an `onExhausted: "ask"` tier to downgrade to
   * the next tier ONLY when the requested tier failed due to quota exhaustion or low quota
   * (never for disabled, unavailable, mismatched, or invalid candidates).
   */
  readonly autoDowngradeOnQuotaPressure?: boolean;
  readonly resume?: {
    readonly selection: ModelSelection;
    readonly tier: TierId;
    readonly hardLimit?: "model" | "account";
  };
}

type SkipReason =
  | "disabled"
  | "instance_mismatch"
  | "provider_unavailable"
  | "model_unavailable"
  | "invalid_options"
  | "cooldown"
  | "quota_exhausted"
  | "low_quota";

interface Assessment {
  readonly id: string;
  readonly reason: SkipReason | "eligible";
  readonly remainingPercent: number | null;
  readonly retryAt: number | null;
  readonly score: number | null;
}

interface Attempt {
  readonly tier: TierId;
  readonly source: "global" | "project";
  readonly minRemainingPercent: number;
  readonly candidates: readonly Assessment[];
}

interface Trace {
  readonly requestedTier: TierId;
  readonly requestedBy: "tier" | "role" | "complexity" | "hard_limit";
  readonly mode: Mode;
  readonly attempts: readonly Attempt[];
}

type SelectionReason = "project_order" | "tier_order" | "weighted" | "unknown_quota";

type Decision =
  | { readonly type: "default" }
  | { readonly type: "explicit" | "reuse"; readonly selection: ModelSelection }
  | { readonly type: "invalid_tier"; readonly available: readonly TierId[] }
  | (Trace & {
      readonly type: "selected";
      readonly tier: TierId;
      readonly candidateId: string;
      readonly selection: ModelSelection;
      readonly downgraded: boolean;
      readonly selectedBy: SelectionReason;
    })
  | (Trace & {
      readonly type: "blocked";
      readonly reason: "ask" | "exhausted";
      readonly retryAt: number | null;
    });

function resolveAdvertisedModel(
  provider: ModelTierRoutingInput["providers"][number] | undefined,
  model: string,
): ServerProviderModel | undefined {
  if (!provider) return undefined;
  return (
    provider.models.find((entry) => entry.slug === model) ??
    provider.models.find((entry) =>
      entry.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
    )
  );
}

function validOptions(model: ServerProviderModel, selection: ModelSelection) {
  const descriptors = model.capabilities?.optionDescriptors;
  const seen = new Set<string>();
  return (selection.options ?? []).every(({ id, value }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const descriptor = descriptors?.find((entry) => entry.id === id);
    return descriptor?.type === "boolean"
      ? typeof value === "boolean"
      : descriptor?.options.some((option) => option.id === value) === true;
  });
}

function assess(
  candidate: Candidate,
  input: ModelTierRoutingInput,
  quota: ReturnType<typeof modelTierUsage>,
  tier: Tier,
  override: ProjectTierOverride | undefined,
): Assessment {
  const { id, selection } = candidate;
  const { instanceId, model } = selection;
  const skip = (reason: SkipReason): Assessment => ({
    id,
    reason,
    remainingPercent: null,
    retryAt: null,
    score: null,
  });
  if (candidate.enabled === false || override?.disabled?.includes(id)) return skip("disabled");
  if (input.providerInstanceId !== undefined && input.providerInstanceId !== instanceId) {
    return skip("instance_mismatch");
  }
  const provider = input.providers.find((entry) => entry.instanceId === instanceId);
  if (provider && !provider.enabled) return skip("disabled");
  if (
    !provider?.installed ||
    !isProviderAvailable(provider) ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.auth.status === "unauthenticated"
  )
    return skip("provider_unavailable");
  const advertised = resolveAdvertisedModel(provider, model);
  if (!advertised) return skip("model_unavailable");
  if (!validOptions(advertised, selection)) return skip("invalid_options");

  const matchesModel = (scope?: string | null) =>
    scope == null ||
    scope === advertised.slug ||
    scope === model ||
    advertised.aliases?.some((alias) => alias.toLowerCase() === scope.toLowerCase());
  const { resume } = input;
  const hardLimit =
    (resume?.hardLimit &&
      quota.sameAccount(resume.selection.instanceId, instanceId) &&
      (resume.hardLimit === "account" || matchesModel(resume.selection.model))) ||
    input.quotaBlocks?.some(([target, scope]) => target === instanceId && matchesModel(scope));

  let until = input.now;
  for (const hold of input.cooldowns ?? []) {
    if (hold.until > until && hold.instanceId === instanceId && matchesModel(hold.model)) {
      until = hold.until;
    }
  }
  const { remainingPercent, retryAt } = quota.read(
    provider,
    advertised.slug,
    tier.minRemainingPercent,
  );
  const paceSnapshot = input.quotaPaceSnapshots?.find(
    (snapshot) => snapshot.providerInstanceId === instanceId,
  );
  const paceBucket = quotaPaceBucketForModel(paceSnapshot, advertised.slug);
  const paceRetryAt =
    paceBucket?.resetsAt && Number.isFinite(Date.parse(paceBucket.resetsAt))
      ? Date.parse(paceBucket.resetsAt)
      : null;
  const paceCritical = paceBucket?.tier === "critical";
  const exhausted = hardLimit || (remainingPercent !== null && remainingPercent <= 0);
  if (
    exhausted ||
    paceCritical ||
    (remainingPercent !== null && remainingPercent < tier.minRemainingPercent)
  ) {
    const effectiveRetry =
      retryAt !== null && paceRetryAt !== null
        ? Math.max(until, Math.min(retryAt, paceRetryAt))
        : retryAt !== null
          ? Math.max(until, retryAt)
          : paceRetryAt !== null
            ? Math.max(until, paceRetryAt)
            : null;
    return {
      id,
      remainingPercent,
      score: null,
      reason: exhausted ? "quota_exhausted" : "low_quota",
      retryAt: effectiveRetry,
    };
  }
  if (until > input.now) return { ...skip("cooldown"), retryAt: until, remainingPercent };
  return { id, reason: "eligible", remainingPercent, score: null, retryAt: null };
}

const quotaWeight = { economy: 0.25, balanced: 0.5, performance: 1 };
const affordability = { low: 100, medium: 50, high: 0 };
const paceBonus = { turbo: 15, balanced: 5, tight: -10, critical: -50, unmeasured: 0 } as const;

function rankTier(
  tier: Tier,
  override: ProjectTierOverride | undefined,
  mode: Mode,
  input: ModelTierRoutingInput,
  quota: ReturnType<typeof modelTierUsage>,
) {
  const pool = new Map<string, Candidate>();
  for (const candidate of [...tier.candidates, ...(override?.additions ?? [])]) {
    if (!pool.has(candidate.id)) pool.set(candidate.id, candidate);
  }
  const preferred = new Set(override?.order);
  const assessCandidate = (candidate: Candidate) => assess(candidate, input, quota, tier, override);
  const pinned = [...preferred].flatMap((id) => {
    const candidate = pool.get(id);
    return candidate ? [assessCandidate(candidate)] : [];
  });
  const peers = [...pool.values()].filter(({ id }) => !preferred.has(id)).map(assessCandidate);
  // Unknown quota neither demotes a candidate nor lets it jump the queue.
  const weighted =
    tier.ranking === "weighted" &&
    peers.every((entry) => entry.reason !== "eligible" || entry.remainingPercent !== null);
  const weight = quotaWeight[mode];
  const ranked = weighted
    ? peers
        .map((entry) => {
          const candidate = pool.get(entry.id);
          if (!candidate || entry.reason !== "eligible" || entry.remainingPercent === null)
            return entry;
          const snapshot = input.quotaPaceSnapshots?.find(
            (item) => item.providerInstanceId === candidate.selection.instanceId,
          );
          const provider = input.providers.find(
            (item) => item.instanceId === candidate.selection.instanceId,
          );
          const resolvedSlug =
            resolveAdvertisedModel(provider, candidate.selection.model)?.slug ??
            candidate.selection.model;
          const bucket = quotaPaceBucketForModel(snapshot, resolvedSlug);
          const bonus = bucket ? paceBonus[bucket.tier] : 0;
          const score =
            entry.remainingPercent * weight + affordability[candidate.cost] * (1 - weight) + bonus;
          return { ...entry, score };
        })
        .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
    : peers;
  const candidates = [...pinned, ...ranked];
  const winner = candidates.find((candidate) => candidate.reason === "eligible");
  let selectedBy: SelectionReason = "tier_order";
  if (winner && preferred.has(winner.id)) selectedBy = "project_order";
  else if (tier.ranking === "weighted") selectedBy = weighted ? "weighted" : "unknown_quota";
  return { candidates, selected: winner && pool.get(winner.id), selectedBy };
}

export function decideModelTierRoute(input: ModelTierRoutingInput): Decision {
  if (input.explicitSelection) return { type: "explicit", selection: input.explicitSelection };
  if (input.resume && !input.resume.hardLimit) {
    return { type: "reuse", selection: input.resume.selection };
  }
  const { task, taskTiers, tiers, mode = "balanced" } = input;
  const byRole = task && taskTiers?.[task.role]?.[task.complexity];
  const requestedTier =
    input.resume?.tier ?? input.tier ?? byRole ?? (task && taskTiers?.default?.[task.complexity]);
  if (!requestedTier) return { type: "default" };
  const first = tiers[requestedTier];
  if (!first) return { type: "invalid_tier", available: tierIds.filter((id) => tiers[id]) };

  const attempts: Attempt[] = [];
  const trace: Trace = {
    requestedTier,
    requestedBy: input.resume ? "hard_limit" : input.tier ? "tier" : byRole ? "role" : "complexity",
    mode,
    attempts,
  };
  const quota = modelTierUsage(input);
  const next = tierIds[tierIds.indexOf(requestedTier) + 1];

  const evaluateTier = (id: TierId, tier: Tier) => {
    const override = input.projectOverrides?.[id];
    const { candidates, selected, selectedBy } = rankTier(tier, override, mode, input, quota);
    const attempt: Attempt = {
      tier: id,
      source: override ? "project" : "global",
      minRemainingPercent: tier.minRemainingPercent,
      candidates,
    };
    attempts.push(attempt);
    return { attempt, selected, selectedBy };
  };

  const firstResult = evaluateTier(requestedTier, first);
  if (firstResult.selected) {
    return {
      ...trace,
      type: "selected",
      tier: requestedTier,
      candidateId: firstResult.selected.id,
      selection: firstResult.selected.selection,
      downgraded: false,
      selectedBy: firstResult.selectedBy,
    };
  }

  const hasQuotaPressure = firstResult.attempt.candidates.some(
    (candidate) => candidate.reason === "quota_exhausted" || candidate.reason === "low_quota",
  );
  const downgradeAllowed =
    first.onExhausted === "downgrade" ||
    (input.autoDowngradeOnQuotaPressure === true && hasQuotaPressure);

  const nextTier = downgradeAllowed && next ? tiers[next] : undefined;
  if (next && nextTier) {
    const nextResult = evaluateTier(next, nextTier);
    if (nextResult.selected) {
      return {
        ...trace,
        type: "selected",
        tier: next,
        candidateId: nextResult.selected.id,
        selection: nextResult.selected.selection,
        downgraded: true,
        selectedBy: nextResult.selectedBy,
      };
    }
  }
  const retries = attempts.flatMap(({ candidates }) =>
    candidates.flatMap(({ retryAt }) => (retryAt === null ? [] : [retryAt])),
  );
  return {
    ...trace,
    type: "blocked",
    reason: downgradeAllowed ? "exhausted" : "ask",
    retryAt: retries.length ? Math.min(...retries) : null,
  };
}
