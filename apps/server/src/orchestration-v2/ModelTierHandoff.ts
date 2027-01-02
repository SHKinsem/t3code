import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ModelTierId,
  ModelTiersConfig,
  ProjectModelTierOverrides,
} from "@t3tools/contracts/modelTiers";
import type {
  OrchestrationV2Command,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderQuotaPaceSnapshot } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS } from "@t3tools/shared/quotaPacing";
import * as DateTime from "effect/DateTime";

import { decideModelTierRoute } from "./ModelTierRouting.ts";

const TRANSIENT_PRESSURE_CODES = new Set([
  "serverOverloaded",
  "api_error_529",
  "overloaded",
  "provider.rate-limit",
]);

const SHORT_TRANSIENT_RETRY_WINDOW_MS = 5 * 60_000;

const TRANSIENT_PRESSURE_MESSAGE_PATTERN =
  /\b(?:too many requests|rate[-_\s]?limit(?:ed)?|overloaded|try again (?:in|shortly|later)|temporar(?:y|ily)|capacity|retry after)\b/i;

const HARD_LIMIT_MESSAGE_PATTERN =
  /\b(?:quota reached|quota exhausted|usage limit|reached your .* quota|limit reached|out of .* quota)\b/i;

const MODEL_SCOPED_LIMIT_PATTERN =
  /\b(?:model(?:[-_\s]scoped)?|seven_day_[a-z0-9_]+|opus|sonnet|haiku|gemini-\d[a-z0-9.-]*|gpt-\d[a-z0-9.-]*|codex-\d[a-z0-9.-]*|o[134](?:-(?:mini|pro|preview))?)\b.*\b(?:limit|quota)\b|\b(?:model quota|per-model)\b/i;

const TIER_HANDOFF_COMMAND_PREFIX = "tier-handoff:";

/**
 * Classifies whether a failed turn hit a genuine hard quota exhaustion (`"account"` or `"model"`)
 * versus a transient 429/overload (`null`). Hot threads MUST stay locked on transient errors.
 */
export function classifyHardLimitScope(
  failure: OrchestrationV2ProviderFailure | null | undefined,
  nowMs?: number | undefined,
): "model" | "account" | null {
  if (!failure || failure.class !== "usage_limit") return null;
  const code = failure.code?.trim() ?? "";
  const hasHardLimitMessage = HARD_LIMIT_MESSAGE_PATTERN.test(failure.message);
  const isTransientSignal =
    code === "429" ||
    TRANSIENT_PRESSURE_CODES.has(code) ||
    (!hasHardLimitMessage && TRANSIENT_PRESSURE_MESSAGE_PATTERN.test(failure.message));
  const resetAtMs = failure.resetAt ? Date.parse(failure.resetAt) : Number.NaN;
  const hasShortOrMissingReset =
    failure.resetAt === null ||
    !Number.isFinite(resetAtMs) ||
    (nowMs !== undefined && resetAtMs - nowMs <= SHORT_TRANSIENT_RETRY_WINDOW_MS);
  // Transient overload / short rate-limit without explicit quota exhaustion keeps hot thread locked.
  if (isTransientSignal && !hasHardLimitMessage && hasShortOrMissingReset) {
    return null;
  }
  if (MODEL_SCOPED_LIMIT_PATTERN.test(`${code} ${failure.message}`)) {
    return "model";
  }
  return "account";
}

export function isTierHandoffCommandId(commandId: string | null | undefined): boolean {
  return typeof commandId === "string" && commandId.startsWith(TIER_HANDOFF_COMMAND_PREFIX);
}

export type ModelTierHardLimitHandoffPlan =
  | { readonly action: "none" }
  | {
      readonly action: "handoff";
      readonly command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      readonly fromSelection: ModelSelection;
      readonly toSelection: ModelSelection;
      readonly requestedTier: ModelTierId;
      readonly resolvedTier: ModelTierId;
      readonly downgraded: boolean;
    }
  | {
      readonly action: "blocked";
      readonly reason: "ask" | "exhausted";
      readonly requestedTier: ModelTierId;
      readonly retryAt: number | null;
      readonly message: string;
    };

export function planModelTierHardLimitHandoff(input: {
  readonly threadId: ThreadId;
  readonly failedRunId: RunId;
  readonly modelTier: ModelTierId | undefined;
  readonly currentSelection: ModelSelection;
  readonly failure: OrchestrationV2ProviderFailure | null | undefined;
  /** True when this thread already performed a hard-limit tier handoff (enforces single handoff). */
  readonly alreadyHandedOff: boolean;
  readonly modelTiers: ModelTiersConfig;
  readonly projectOverrides?: ProjectModelTierOverrides | undefined;
  readonly mode?: "economy" | "balanced" | "performance" | undefined;
  readonly autoDowngradeOnQuotaPressure?: boolean | undefined;
  readonly providers: readonly ServerProvider[];
  readonly usageSources?: UsageLimitSourceSnapshots | undefined;
  readonly quotaBlocks?: readonly (readonly [ProviderInstanceId, string | null])[] | undefined;
  readonly quotaPaceSnapshots?: readonly ProviderQuotaPaceSnapshot[] | undefined;
  readonly nowMs: number;
  readonly maxUsageAgeMs?: number | undefined;
}): ModelTierHardLimitHandoffPlan {
  if (!input.modelTiers.enabled || !input.modelTier || input.alreadyHandedOff) {
    return { action: "none" };
  }
  const hardLimit = classifyHardLimitScope(input.failure, input.nowMs);
  if (hardLimit === null) {
    return { action: "none" };
  }

  const decision = decideModelTierRoute({
    now: input.nowMs,
    maxUsageAgeMs: input.maxUsageAgeMs ?? DEFAULT_QUOTA_PACE_MAX_USAGE_AGE_MS,
    providers: input.providers,
    ...(input.usageSources === undefined ? {} : { usageSources: input.usageSources }),
    ...(input.quotaBlocks === undefined ? {} : { quotaBlocks: input.quotaBlocks }),
    ...(input.quotaPaceSnapshots === undefined
      ? {}
      : { quotaPaceSnapshots: input.quotaPaceSnapshots }),
    tiers: input.modelTiers.tiers,
    ...(input.projectOverrides === undefined ? {} : { projectOverrides: input.projectOverrides }),
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(input.autoDowngradeOnQuotaPressure === undefined
      ? {}
      : { autoDowngradeOnQuotaPressure: input.autoDowngradeOnQuotaPressure }),
    resume: {
      selection: input.currentSelection,
      tier: input.modelTier,
      hardLimit,
    },
  });

  if (decision.type === "selected") {
    const sameCandidate =
      decision.selection.instanceId === input.currentSelection.instanceId &&
      decision.selection.model === input.currentSelection.model;
    if (sameCandidate) {
      return { action: "none" };
    }
    const id = `${TIER_HANDOFF_COMMAND_PREFIX}${input.threadId}:${input.failedRunId}`;
    const fromLabel = `${input.currentSelection.instanceId}/${input.currentSelection.model}`;
    const toLabel = `${decision.selection.instanceId}/${decision.selection.model}`;
    const downgradeNote = decision.downgraded
      ? ` (downgraded from ${input.modelTier} to ${decision.tier})`
      : "";
    return {
      action: "handoff",
      fromSelection: input.currentSelection,
      toSelection: decision.selection,
      requestedTier: input.modelTier,
      resolvedTier: decision.tier,
      downgraded: decision.downgraded,
      command: {
        type: "message.dispatch",
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        threadId: input.threadId,
        modelSelection: decision.selection,
        modelTierHandoffOfRunId: input.failedRunId,
        text:
          `Model tier ${input.modelTier} automatic hard-limit handoff: ${fromLabel} hit a hard quota limit; continuing on ${toLabel}${downgradeNote}. ` +
          "Continue the remaining work from the carried-over context. Preserve completed actions and pending todos, and NEVER replay side-effecting tool calls that already succeeded.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      },
    };
  }

  if (decision.type === "blocked") {
    const retryText =
      decision.retryAt === null
        ? "unknown reset time"
        : `earliest reset at ${DateTime.formatIso(DateTime.makeUnsafe(decision.retryAt))}`;
    const actionHint =
      decision.reason === "ask"
        ? "Tier policy requires confirmation before downgrading."
        : "No eligible candidate remains in this tier or its downgrade tier.";
    return {
      action: "blocked",
      reason: decision.reason,
      requestedTier: input.modelTier,
      retryAt: decision.retryAt,
      message: `Model tier ${input.modelTier} hard-limit handoff stopped (${decision.reason}): ${actionHint} (${retryText}).`,
    };
  }

  return { action: "none" };
}
