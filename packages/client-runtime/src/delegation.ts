import { delegationSections, type Delegation } from "@t3tools/shared/delegation";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";

export const delegationLabels = {
  reading: msg({ context: "delegated task view" })`Reading`,
  raw: msg({ context: "original delegated prompt" })`Raw`,
  memories: msg("Project memories"),
  request: msg("User request"),
  protocol: msg("Delegation protocol"),
};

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
  const { task, userRequest } = parts;
  const line =
    replaceComposerContextReferences(task, (ref) => ref.label)
      .trimStart()
      .split(/\r?\n/, 1)[0] ?? "";
  const preview = /^.*?(?:[。！？]|[.!?](?=\s|$))/.exec(line)?.[0] ?? line;
  const memories = parseMemories(parts.context ?? "");
  const details = [];
  if (memories.length)
    details.push({
      label: delegationLabels.memories,
      text: memories
        .map(({ title, body }) => [title, body].filter(Boolean).join("\n"))
        .join("\n\n"),
    });
  if (userRequest && userRequest !== task)
    details.push({ label: delegationLabels.request, text: userRequest });
  if (parts.protocol) details.push({ label: delegationLabels.protocol, text: parts.protocol });
  if (!details.length && task === raw) return null;
  return { raw, task, preview, userRequest, memories, protocol: parts.protocol, details };
}
