import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const MODEL_TIER_IDS = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9"] as const;
export const ModelTierId = Schema.Literals(MODEL_TIER_IDS);
export type ModelTierId = typeof ModelTierId.Type;

export const ModelTierCost = Schema.Literals(["low", "medium", "high"]);
export type ModelTierCost = typeof ModelTierCost.Type;

export const ModelTierExhaustedPolicy = Schema.Literals(["ask", "downgrade"]);
export type ModelTierExhaustedPolicy = typeof ModelTierExhaustedPolicy.Type;

export const ModelTierRanking = Schema.Literals(["ordered", "weighted"]);
export type ModelTierRanking = typeof ModelTierRanking.Type;

export const ModelTierComplexity = Schema.Literals(["simple", "standard", "complex"]);
export type ModelTierComplexity = typeof ModelTierComplexity.Type;

export const ModelTierCandidate = Schema.Struct({
  id: TrimmedNonEmptyString,
  selection: ModelSelection,
  cost: ModelTierCost.pipe(Schema.withDecodingDefault(Effect.succeed("medium" as const))),
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type ModelTierCandidate = typeof ModelTierCandidate.Type;

export const ModelTierDefinition = Schema.Struct({
  name: TrimmedNonEmptyString,
  scenario: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  candidates: Schema.Array(ModelTierCandidate),
  minRemainingPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(10)),
  ),
  onExhausted: ModelTierExhaustedPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("ask" as const)),
  ),
  ranking: Schema.optionalKey(ModelTierRanking),
});
export type ModelTierDefinition = typeof ModelTierDefinition.Type;

export const ModelTierMap = Schema.Struct({
  T1: Schema.optionalKey(ModelTierDefinition),
  T2: Schema.optionalKey(ModelTierDefinition),
  T3: Schema.optionalKey(ModelTierDefinition),
  T4: Schema.optionalKey(ModelTierDefinition),
  T5: Schema.optionalKey(ModelTierDefinition),
  T6: Schema.optionalKey(ModelTierDefinition),
  T7: Schema.optionalKey(ModelTierDefinition),
  T8: Schema.optionalKey(ModelTierDefinition),
  T9: Schema.optionalKey(ModelTierDefinition),
});
export type ModelTierMap = typeof ModelTierMap.Type;

export const ProjectModelTierOverride = Schema.Struct({
  order: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  disabled: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  additions: Schema.optionalKey(Schema.Array(ModelTierCandidate)),
});
export type ProjectModelTierOverride = typeof ProjectModelTierOverride.Type;

export const ProjectModelTierOverrides = Schema.Struct({
  T1: Schema.optionalKey(ProjectModelTierOverride),
  T2: Schema.optionalKey(ProjectModelTierOverride),
  T3: Schema.optionalKey(ProjectModelTierOverride),
  T4: Schema.optionalKey(ProjectModelTierOverride),
  T5: Schema.optionalKey(ProjectModelTierOverride),
  T6: Schema.optionalKey(ProjectModelTierOverride),
  T7: Schema.optionalKey(ProjectModelTierOverride),
  T8: Schema.optionalKey(ProjectModelTierOverride),
  T9: Schema.optionalKey(ProjectModelTierOverride),
});
export type ProjectModelTierOverrides = typeof ProjectModelTierOverrides.Type;

const ComplexityTierMap = Schema.Struct({
  simple: Schema.optionalKey(ModelTierId),
  standard: Schema.optionalKey(ModelTierId),
  complex: Schema.optionalKey(ModelTierId),
});

export const ModelTierTaskMapping = Schema.Struct({
  default: Schema.optionalKey(ComplexityTierMap),
  implementation: Schema.optionalKey(ComplexityTierMap),
  research: Schema.optionalKey(ComplexityTierMap),
  review: Schema.optionalKey(ComplexityTierMap),
  design: Schema.optionalKey(ComplexityTierMap),
  test: Schema.optionalKey(ComplexityTierMap),
  general: Schema.optionalKey(ComplexityTierMap),
});
export type ModelTierTaskMapping = typeof ModelTierTaskMapping.Type;

export const ModelTiersConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  version: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  tiers: ModelTierMap.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Reserved for future role/complexity auto-tier mapping in ModelTierRouting; not yet consumed by live MCP dispatch. */
  taskTiers: Schema.optionalKey(ModelTierTaskMapping),
});
export type ModelTiersConfig = typeof ModelTiersConfig.Type;

export const DEFAULT_MODEL_TIERS_CONFIG: ModelTiersConfig = Schema.decodeSync(ModelTiersConfig)({});

export const ModelTierCapabilitySummary = Schema.Struct({
  id: ModelTierId,
  name: Schema.String,
  scenario: Schema.String,
});
export type ModelTierCapabilitySummary = typeof ModelTierCapabilitySummary.Type;

export const ModelTierSkippedCandidate = Schema.Struct({
  candidateId: Schema.String,
  reason: Schema.String,
});
export type ModelTierSkippedCandidate = typeof ModelTierSkippedCandidate.Type;

export const ModelTierSelectionReason = Schema.Literals([
  "project_order",
  "tier_order",
  "weighted",
  "unknown_quota",
]);
export type ModelTierSelectionReason = typeof ModelTierSelectionReason.Type;

export const ModelTierRouteSnapshot = Schema.Struct({
  requestedTier: ModelTierId,
  resolvedTier: ModelTierId,
  candidateId: Schema.String,
  downgraded: Schema.Boolean,
  selectedBy: ModelTierSelectionReason,
  skipped: Schema.Array(ModelTierSkippedCandidate),
});
export type ModelTierRouteSnapshot = typeof ModelTierRouteSnapshot.Type;

export function listConfiguredModelTiers(
  config: ModelTiersConfig,
): ReadonlyArray<ModelTierCapabilitySummary> {
  const summaries: Array<ModelTierCapabilitySummary> = [];
  for (const id of MODEL_TIER_IDS) {
    const tier = config.tiers[id];
    if (tier !== undefined) {
      summaries.push({ id, name: tier.name, scenario: tier.scenario });
    }
  }
  return summaries;
}
