// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stable content digests for delivery watermarks.
import * as NodeCrypto from "node:crypto";
import { COORDINATOR_SESSION_PROMPT } from "@t3tools/provider-core/server/coordinatorReadOnly";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Schema from "effect/Schema";

export const CoordinatorPromptState = Schema.Struct({
  rules: Schema.Array(Schema.String),
  pending: Schema.optionalKey(
    Schema.Struct({
      rules: Schema.Array(Schema.String),
      remaining: Schema.Int,
      replay: Schema.Boolean,
    }),
  ),
});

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
        id: NodeCrypto.createHash("sha256").update(part).digest("base64url").slice(0, 16),
        text: part,
      }));
  });
}

const hostRules = promptRules(
  [COORDINATOR_SESSION_PROMPT, PULL_REQUEST_LINKING_INSTRUCTIONS].join("\n"),
);

export function prepareCoordinatorPrompt(input: {
  readonly guide: string | null;
  readonly prior: typeof CoordinatorPromptState.Type | undefined;
  readonly rebuilt: boolean;
  readonly recentTurnsToKeep: number;
}) {
  const { prior, guide } = input;
  if (guide === null) return { state: prior, text: "" };
  const current = new Map([...hostRules, ...promptRules(guide)].map(({ id, text }) => [id, text]));
  const rules = [...current.keys()];
  if (!prior) return { state: { rules }, text: "" };

  const known = new Set(prior.rules);
  const changed = rules.filter((id) => !known.has(id));
  const updated = changed.length > 0 || rules.length !== known.size;
  const pending = [...changed, ...(prior.pending?.rules ?? []).filter((id) => current.has(id))];
  const replay = input.rebuilt || prior.pending?.replay === true;
  const remaining = (updated ? input.recentTurnsToKeep : (prior.pending?.remaining ?? 0)) - 1;
  const state = {
    rules,
    ...(remaining > 0 ? { pending: { rules: pending, remaining, replay } } : {}),
  };
  // A hot session already contains the update. Replay only while a rebuilt context can carry old examples.
  if (!updated && !(replay && prior.pending)) return { state, text: "" };
  const snippets = pending.slice(0, MAX_UPDATE_RULES).map((id) => {
    const rule = current.get(id)!;
    return (
      "- " +
      (rule.length > MAX_RULE_CHARS ? rule.slice(0, MAX_RULE_CHARS - 1).toWellFormed() + "…" : rule)
    );
  });
  const omitted = pending.length - snippets.length;
  return {
    state,
    text: [
      "<system_prompt_update>",
      "以下系统规则刚刚更新；若与前文历史回复或旧示范冲突，一律以新规为准。",
      ...(snippets.length ? snippets : ["部分旧规则已移除，请以当前系统指令为准。"]),
      ...(omitted > 0 ? [`其余 ${omitted} 条变更已省略，请以最新系统指令为准。`] : []),
      "</system_prompt_update>",
    ].join("\n"),
  };
}
