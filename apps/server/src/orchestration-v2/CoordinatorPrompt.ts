// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stable content digests for delivery watermarks.
import * as NodeCrypto from "node:crypto";
import { COORDINATOR_SESSION_PROMPT } from "@t3tools/provider-core/server/coordinatorReadOnly";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import { QuotaPaceMode } from "@t3tools/contracts/quotaPacing";
import * as Schema from "effect/Schema";

export const CoordinatorPromptState = Schema.Struct({
  rules: Schema.Array(Schema.String),
  strategy: Schema.optionalKey(Schema.String),
  pending: Schema.optionalKey(
    Schema.Struct({
      rules: Schema.Array(Schema.String),
      remaining: Schema.Int,
      replay: Schema.Boolean,
      strategy: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

export const QuotaPacingPromptState = Schema.Struct({
  mode: QuotaPaceMode,
  signature: Schema.String,
});
export type QuotaPacingPromptState = typeof QuotaPacingPromptState.Type;

function digest(text: string) {
  return NodeCrypto.createHash("sha256").update(text).digest("base64url").slice(0, 16);
}

const MAX_RULE_CHARS = 240;
const MAX_UPDATE_RULES = 3;

function promptRules(text: string) {
  return text.split(/\r?\n/).flatMap((line) => {
    const rule = line.trim().replace(/^(?:\d+\.|[-*])\s+/, "");
    if (!rule || rule.startsWith("<!--")) return [];
    return (rule.length > MAX_RULE_CHARS ? rule.split(/(?<=[.!?])\s+|(?<=[。！？])/u) : [rule])
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => ({
        id: digest(part),
        text: part,
      }));
  });
}

const hostRules = promptRules(
  [COORDINATOR_SESSION_PROMPT, PULL_REQUEST_LINKING_INSTRUCTIONS].join("\n"),
);

function coordinatorStrategyRule(prompt: string, overridesAutoPace = false) {
  const heading = overridesAutoPace
    ? "调度策略（手动覆盖当前自动配速）："
    : "调度策略（替换上一档）：";
  return (
    heading +
    prompt.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") +
    "\n仅在现有权限、项目规则、可用模型、预算和并发上限内执行。"
  );
}

export function prepareCoordinatorPrompt(input: {
  readonly guide: string | null;
  readonly prior: typeof CoordinatorPromptState.Type | undefined;
  readonly rebuilt: boolean;
  readonly recentTurnsToKeep: number;
  readonly strategy?: string | undefined;
  readonly overridesAutoPace?: boolean | undefined;
  readonly classicView?: boolean | undefined;
}) {
  const { prior, guide, strategy } = input;
  // A session rebuilt from the classic view has not received any dispatch strategy.
  const resetStrategy = input.classicView && input.rebuilt && prior?.strategy !== undefined;
  if (guide === null && strategy === undefined && !resetStrategy) return { state: prior, text: "" };
  const current = new Map(
    [...hostRules, ...promptRules(guide ?? "")].map(({ id, text }) => [id, text]),
  );
  const rules = guide === null ? (prior?.rules ?? []) : [...current.keys()];
  const known = new Set(prior?.rules);
  const changed = guide === null || !known.size ? [] : rules.filter((id) => !known.has(id));
  const rulesUpdated = changed.length > 0 || (known.size > 0 && rules.length !== known.size);
  const strategyId = resetStrategy
    ? undefined
    : strategy === undefined
      ? prior?.strategy
      : digest(strategy);
  // The first delivery establishes a baseline, not a switch that needs a replay window.
  const strategyUpdated =
    strategy !== undefined && prior?.strategy !== undefined && strategyId !== prior.strategy;
  const updated = rulesUpdated || strategyUpdated;
  const carry =
    resetStrategy && prior?.pending?.strategy && !prior.pending.rules.length
      ? undefined
      : prior?.pending;
  const pending = [
    ...changed,
    ...(carry?.rules ?? []).filter((id) => guide === null || current.has(id)),
  ];
  // A fresh hot switch supersedes the old replay window, even just after compaction.
  const replay = input.rebuilt || (!strategyUpdated && carry?.replay === true);
  const remaining = (updated ? input.recentTurnsToKeep : (carry?.remaining ?? 0)) - 1;
  const pendingStrategy = !resetStrategy && (strategyUpdated || carry?.strategy === true);
  const state = {
    rules,
    ...(strategyId === undefined ? {} : { strategy: strategyId }),
    ...(remaining > 0
      ? {
          pending: {
            rules: pending,
            remaining,
            replay,
            ...(pendingStrategy ? { strategy: true } : {}),
          },
        }
      : {}),
  };
  // Compaction can discard the last strategy even after the replay window has elapsed.
  const includeStrategy =
    strategy !== undefined &&
    (strategyId !== prior?.strategy || input.rebuilt || (replay && carry?.strategy));
  const includeRules =
    guide !== null &&
    (rulesUpdated || (replay && carry !== undefined && (pending.length > 0 || !carry.strategy)));
  if (!includeRules && !includeStrategy) return { state, text: "" };
  const snippets = (includeRules ? pending.slice(0, MAX_UPDATE_RULES) : []).map((id) => {
    const rule = current.get(id)!;
    return (
      "- " +
      (rule.length > MAX_RULE_CHARS
        ? rule.slice(0, MAX_RULE_CHARS - 1).toWellFormed() + "…"
        : rule
      ).replaceAll("<", "&lt;")
    );
  });
  const omitted = includeRules ? pending.length - snippets.length : 0;
  return {
    state,
    text: [
      "<system_prompt_update>",
      "以下系统规则刚刚更新；若与前文历史回复或旧示范冲突，一律以新规为准。",
      ...(includeRules && !snippets.length
        ? ["部分旧规则已移除，请以当前系统指令为准。"]
        : snippets),
      ...(omitted > 0 ? [`其余 ${omitted} 条变更已省略，请以最新系统指令为准。`] : []),
      ...(includeStrategy
        ? ["- " + coordinatorStrategyRule(strategy, input.overridesAutoPace === true)]
        : []),
      "</system_prompt_update>",
    ].join("\n"),
  };
}

/**
 * Prepares the tail `<quota_pacing>` block without mutating static prefixes.
 * Injects only on turn 1, rollover/compaction rebuild, or discrete tier/mode transition.
 */
export function prepareQuotaPacingPrompt(input: {
  readonly prior: QuotaPacingPromptState | undefined;
  readonly rebuilt: boolean;
  readonly mode: QuotaPaceMode;
  readonly signature: string;
  readonly block: string;
  readonly classicView?: boolean | undefined;
}): {
  readonly state: QuotaPacingPromptState | undefined;
  readonly text: string;
} {
  if (input.classicView) {
    return { state: input.rebuilt ? undefined : input.prior, text: "" };
  }
  const nextState: QuotaPacingPromptState = {
    mode: input.mode,
    signature: input.signature,
  };
  if (input.mode === "manual") {
    return { state: nextState, text: "" };
  }
  const trimmedBlock = input.block.trim();
  if (trimmedBlock.length === 0) {
    return { state: nextState, text: "" };
  }
  const shouldInject =
    input.prior === undefined ||
    input.rebuilt ||
    input.prior.mode !== "auto" ||
    input.prior.signature !== input.signature;
  return {
    state: nextState,
    text: shouldInject ? trimmedBlock : "",
  };
}
