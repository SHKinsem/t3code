import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const QUOTA_PACE_TIERS = ["turbo", "balanced", "tight", "critical", "unmeasured"] as const;
export const QuotaPaceTier = Schema.Literals(QUOTA_PACE_TIERS);
export type QuotaPaceTier = typeof QuotaPaceTier.Type;

export const QuotaPaceMode = Schema.Literals(["auto", "manual"]);
export type QuotaPaceMode = typeof QuotaPaceMode.Type;

export const QuotaPaceActionMode = Schema.Literals(["advisory", "auto_downgrade"]);
export type QuotaPaceActionMode = typeof QuotaPaceActionMode.Type;
export const DEFAULT_QUOTA_PACE_ACTION_MODE: QuotaPaceActionMode = "advisory";

export const QuotaPaceWindowKind = Schema.Literals(["session", "weekly", "monthly", "other"]);
export type QuotaPaceWindowKind = typeof QuotaPaceWindowKind.Type;

export const QuotaPaceWindowMetric = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: QuotaPaceWindowKind,
  label: TrimmedNonEmptyString,
  usedPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  remainingQuotaPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  remainingTimePercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  deltaPercent: Schema.Number,
  resetsAt: Schema.optional(IsoDateTime),
  windowDurationMins: Schema.optional(NonNegativeInt),
});
export type QuotaPaceWindowMetric = typeof QuotaPaceWindowMetric.Type;

export const QuotaPaceBucketSnapshot = Schema.Struct({
  bucketId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  tier: QuotaPaceTier,
  deltaPercent: Schema.NullOr(Schema.Number),
  longWindow: Schema.NullOr(QuotaPaceWindowMetric),
  shortWindow: Schema.NullOr(QuotaPaceWindowMetric),
  shortWindowCapped: Schema.Boolean,
  resetsAt: Schema.NullOr(IsoDateTime),
  reason: Schema.String,
});
export type QuotaPaceBucketSnapshot = typeof QuotaPaceBucketSnapshot.Type;

export const QuotaPaceTighterSubBucket = Schema.Struct({
  bucketId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  tier: QuotaPaceTier,
});
export type QuotaPaceTighterSubBucket = typeof QuotaPaceTighterSubBucket.Type;

export const ProviderQuotaPaceSnapshot = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  tier: QuotaPaceTier,
  primaryBucket: Schema.NullOr(QuotaPaceBucketSnapshot),
  buckets: Schema.Array(QuotaPaceBucketSnapshot),
  tighterSubBuckets: Schema.Array(QuotaPaceTighterSubBucket),
  checkedAt: Schema.NullOr(IsoDateTime),
});
export type ProviderQuotaPaceSnapshot = typeof ProviderQuotaPaceSnapshot.Type;

export const QuotaPaceReport = Schema.Struct({
  generatedAt: IsoDateTime,
  mode: QuotaPaceMode,
  activeProfileId: Schema.String,
  providers: Schema.Array(ProviderQuotaPaceSnapshot),
});
export type QuotaPaceReport = typeof QuotaPaceReport.Type;

export const QuotaPaceGetSnapshotInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type QuotaPaceGetSnapshotInput = typeof QuotaPaceGetSnapshotInput.Type;

export class QuotaPacingError extends Schema.TaggedError<QuotaPacingError>()("QuotaPacingError", {
  operation: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to evaluate quota pacing (${this.operation}).`;
  }
}
