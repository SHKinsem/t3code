import {
  delegationSections,
  type Delegation,
  type DelegationReference,
} from "@t3tools/shared/delegation";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { mSource, msg, type M, type Msg } from "gt-i18n";

export const delegationLabels = {
  reading: msg({ context: "delegated task view" })`Reading`,
  raw: msg({ context: "original delegated prompt" })`Raw`,
  memories: msg("Project memories"),
  request: msg("User request"),
  coordinatorReply: msg("Coordinator discussion"),
  subagentResult: msg("Subagent result"),
  assistantReply: msg("Assistant reply"),
  agentMessage: msg("Agent message"),
  guestMessage: msg("Guest message"),
  toolActivity: msg("Tool output"),
  protocol: msg("Delegation protocol"),
};

export interface DelegationDetail {
  readonly key: string;
  readonly label: string | Msg;
  readonly source?: string;
  readonly note?: string;
  readonly text: string;
}

function referenceKindLabel(kind: DelegationReference["kind"]): string | Msg {
  switch (kind) {
    case "user_request":
      return delegationLabels.request;
    case "coordinator_reply":
      return delegationLabels.coordinatorReply;
    case "subagent_result":
      return delegationLabels.subagentResult;
    case "assistant_reply":
      return delegationLabels.assistantReply;
    case "agent_message":
      return delegationLabels.agentMessage;
    case "guest_message":
      return delegationLabels.guestMessage;
    case "tool_activity":
      return delegationLabels.toolActivity;
  }
}

export function formatDelegationDetailSummary(
  detail: Pick<DelegationDetail, "label" | "source" | "note">,
  resolve: M = mSource,
): string {
  return [resolve(detail.label), detail.source?.trim(), detail.note?.trim()]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
}

function parseMemories(context: string) {
  const memories: Array<{ title: string; body: string }> = [];
  for (const block of context.matchAll(
    /<(selected_memory|project_context_(?:selected|expanded)|project_memory_pinned|project_instructions)(?: ids="[^"]*")?>\r?\n([\s\S]*?)\r?\n<\/\1>/g,
  )) {
    const content = block[2]!;
    if (block[1] === "project_instructions") {
      memories.push({ title: "", body: content });
      continue;
    }
    let current: { title: string; body: string } | undefined;
    for (const line of content.split(/\r?\n/)) {
      const heading = /^### (.+) \[[^\]\s]+\]$/.exec(line);
      const old = /^- \[[^\]]+\] (.+?) \(id=[^,)\s]+(?:, rev=\d+)?\)(?:: (.*))?$/.exec(line);
      if (heading || old) {
        current = { title: heading?.[1] ?? old![1]!, body: old?.[2] ?? "" };
        memories.push(current);
      } else if (current) {
        current.body += (current.body ? "\n" : "") + line;
      } else if (line) {
        current = { title: "", body: line };
        memories.push(current);
      }
    }
  }
  return memories;
}

export function parseDelegationEnvelope(raw: string, metadata?: Delegation) {
  const parts = delegationSections(raw, metadata);
  if (!parts) return null;
  const { task, userRequest, references } = parts;
  const line =
    replaceComposerContextReferences(task, (ref) => ref.label)
      .trimStart()
      .split(/\r?\n/, 1)[0] ?? "";
  const preview = /^.*?(?:[。！？]|[.!?](?=\s|$))/.exec(line)?.[0] ?? line;
  const memories = parseMemories(parts.context ?? "");
  const details: Array<DelegationDetail> = [];
  if (memories.length)
    details.push({
      key: "memories",
      label: delegationLabels.memories,
      text: memories
        .map(({ title, body }) => [title, body].filter(Boolean).join("\n"))
        .join("\n\n"),
    });
  if (userRequest && userRequest !== task)
    details.push({ key: "request", label: delegationLabels.request, text: userRequest });
  for (const [index, ref] of references.entries()) {
    details.push({
      key: `ref:${index}:${ref.threadId}:${ref.messageId ?? ref.itemId ?? index}`,
      label: referenceKindLabel(ref.kind),
      ...(ref.threadTitle ? { source: ref.threadTitle } : {}),
      ...(ref.note ? { note: ref.note } : {}),
      text: ref.text,
    });
  }
  if (parts.protocol)
    details.push({ key: "protocol", label: delegationLabels.protocol, text: parts.protocol });
  if (!details.length && task === raw) return null;
  return {
    raw,
    task,
    preview,
    userRequest,
    memories,
    references,
    protocol: parts.protocol,
    details,
  };
}
