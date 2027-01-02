import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  DelegationReferenceKind,
  type DelegationReferenceMeta,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";

export type Delegation = NonNullable<OrchestrationMessageContext["delegation"]>;
export type DelegationReference = Omit<DelegationReferenceMeta, "start" | "end"> & {
  readonly text: string;
};
type Parts = Partial<Record<Delegation["sections"][number]["kind"], string>>;

const VALID_REFERENCE_KINDS = new Set<string>(DelegationReferenceKind.literals);

const REFERENCE_ENVELOPE_TAG_PATTERN =
  /<(\/\s*(?:reference|referenced_context|task|user_request|project_context(?:_selected|_expanded|_reanchor)?|selected_memory|project_memory_pinned|project_instructions|user_message_meta)|(?:reference|referenced_context|task|user_request|project_context(?:_selected|_expanded|_reanchor)?|selected_memory|project_memory_pinned|project_instructions|user_message_meta))(?=[\s/>]|$)/gi;

/**
 * Neutralize delegation envelope tags inside quoted reference bodies so untrusted
 * content cannot prematurely close `<reference>` / `<referenced_context>` or spoof
 * `<reference role="user">`, `<task>`, or `<user_request>` blocks. Idempotent.
 */
export function sanitizeReferenceText(text: string): string {
  return text.replace(REFERENCE_ENVELOPE_TAG_PATTERN, "&lt;$1");
}

function parseReferencesBlockDepth(block: string): number | undefined {
  const open = /^<referenced_context(?=\s|>)([^>]*)>/.exec(block);
  if (!open) return undefined;
  const match = /\sdepth="(\d+)"/.exec(open[1] ?? "");
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function unescapeXmlAttr(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseLegacyReferences(block: string): Array<DelegationReference> {
  const inner = block
    .replace(/^<referenced_context(?=\s|>)[^>]*>\r?\n/, "")
    .replace(/\r?\n<\/referenced_context>$/, "");
  const references: Array<DelegationReference> = [];
  const pattern =
    /(?:^|(?:\r?\n){1,2})<reference(?=\s|>)([^>]*)>\r?\n([\s\S]*?)\r?\n<\/reference>(?=(?:\r?\n){1,2}<reference(?=\s|>)|$)/g;
  for (const match of inner.matchAll(pattern)) {
    const attrsRaw = match[1] ?? "";
    const text = match[2] ?? "";
    const attrs = new Map<string, string>();
    for (const attr of attrsRaw.matchAll(/\s([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
      if (attr[1] !== undefined && attr[2] !== undefined) {
        attrs.set(attr[1], unescapeXmlAttr(attr[2]));
      }
    }
    const rawKind = attrs.get("kind");
    const kind: DelegationReference["kind"] =
      rawKind !== undefined && VALID_REFERENCE_KINDS.has(rawKind)
        ? (rawKind as DelegationReference["kind"])
        : "agent_message";
    const threadId = attrs.get("threadId");
    if (!threadId) continue;
    const environmentId = attrs.get("environmentId");
    const threadTitle = attrs.get("thread");
    const messageId = attrs.get("messageId");
    const itemId = attrs.get("itemId");
    const note = attrs.get("note");
    references.push({
      kind,
      ...(environmentId ? { environmentId: EnvironmentId.make(environmentId) } : {}),
      threadId: ThreadId.make(threadId),
      ...(threadTitle ? { threadTitle } : {}),
      ...(messageId ? { messageId: MessageId.make(messageId) } : {}),
      ...(itemId ? { itemId: TurnItemId.make(itemId) } : {}),
      ...(note ? { note } : {}),
      text,
    });
  }
  return references;
}

function indexedReferences(
  raw: string,
  metadata: Delegation,
  referencesSection?: { readonly start: number; readonly end: number },
): Array<DelegationReference> | null {
  const metas = metadata.references;
  if (!metas?.length) return [];
  const minStart = referencesSection?.start ?? 0;
  const maxEnd = referencesSection?.end ?? raw.length;
  const references: Array<DelegationReference> = [];
  for (const { start, end, ...meta } of metas) {
    if (start < minStart || end < start || end > maxEnd) return null;
    references.push({ ...meta, text: raw.slice(start, end) });
  }
  return references;
}

function indexedParts(raw: string, metadata: Delegation): Parts | null {
  let offset = 0;
  const parts: Parts = {};
  for (const { kind, start, end } of metadata.sections) {
    if (
      start < offset ||
      end <= start ||
      end > raw.length ||
      raw.slice(offset, start).trim() ||
      parts[kind]
    )
      return null;
    parts[kind] = raw.slice(start, end);
    offset = end;
  }
  // Worktree fallback notices are appended after the server records the offsets.
  const suffix = raw.slice(offset).trim();
  if (suffix) {
    if (!suffix.startsWith("[Isolation fallback:")) return null;
    parts.protocol = [parts.protocol, suffix].filter(Boolean).join("\n\n");
  }
  return parts;
}

// Messages from older peers can arrive without section offsets.
function legacyParts(raw: string): Parts | null {
  const parts: Parts = {};
  let rest = raw
    .replace(/^\[T3 Code: the agent in [^\n]+\]\r?\n\r?\n/, "")
    .replaceAll("\r\n", "\n");
  const fallback = /\n\n(\[Isolation fallback: [^\n]+\])\s*$/.exec(rest);
  if (fallback) rest = rest.slice(0, fallback.index);
  if (/^只做(?:派单内容|分配给你的部分)/.test(rest)) {
    const end = rest.indexOf("\n\n");
    if (end < 0) return null;
    parts.protocol = rest.slice(0, end);
    rest = rest.slice(end + 2);
    const role = /^(?:implementation|review|test|research|design|general): [^\n]+\n\n/.exec(rest);
    if (role) {
      parts.protocol += "\n\n" + role[0].slice(0, -2);
      rest = rest.slice(role[0].length);
    }
  }
  if (fallback) parts.protocol = [parts.protocol, fallback[1]].filter(Boolean).join("\n\n");
  const context =
    /^<(project_context(?:_selected|_expanded)?|selected_memory)(?: ids="[^"]*")?>[\s\S]*?<\/\1>\n+/.exec(
      rest,
    );
  if (context) {
    parts.context = context[0].trimEnd();
    rest = rest.slice(context[0].length);
  }
  if (rest.startsWith("<user_request>\n")) {
    const end = rest.indexOf("\n</user_request>\n\n");
    if (end < 0 && !rest.endsWith("\n</user_request>")) return null;
    parts.request = end < 0 ? rest : rest.slice(0, end + "\n</user_request>".length);
    rest = end < 0 ? "" : rest.slice(parts.request.length + 2);
  } else if (rest.startsWith("## Verbatim User Request\n")) {
    const end = rest.indexOf("\n\n## Coordinator Brief\n");
    if (end < 0) return null;
    parts.request = rest.slice(0, end);
    rest = rest.slice(end + 2);
  }
  const refs =
    /^<referenced_context(?:\s[^>]*)?>[\s\S]*<\/referenced_context>(?=\n\n<task>\n[\s\S]*\n<\/task>$|$)/.exec(
      rest,
    ) ?? /^<referenced_context(?:\s[^>]*)?>[\s\S]*<\/referenced_context>(?=\n\n|$)/.exec(rest);
  if (refs) {
    parts.references = refs[0];
    rest = rest.slice(refs[0].length);
    if (rest.startsWith("\n\n")) rest = rest.slice(2);
  }
  if (
    !parts.protocol &&
    !parts.context &&
    !parts.request &&
    !parts.references &&
    !/^<task>\n[\s\S]*\n<\/task>$/.test(rest)
  )
    return null;
  parts.brief = rest;
  return parts;
}

export function delegationSections(raw: string, metadata?: Delegation) {
  const fromMetadata = metadata ? indexedParts(raw, metadata) : null;
  const parts = fromMetadata ?? legacyParts(raw);
  if (!parts) return null;
  const userRequest = parts.request?.replace(
    /^## Verbatim User Request\r?\n|^<user_request>\r?\n([\s\S]*)\r?\n<\/user_request>$/,
    "$1",
  );
  const referencesSection =
    fromMetadata && metadata
      ? metadata.sections.find((section) => section.kind === "references")
      : undefined;
  const references =
    fromMetadata && metadata?.references?.length
      ? (indexedReferences(raw, metadata, referencesSection) ??
        (parts.references ? parseLegacyReferences(parts.references) : []))
      : parts.references
        ? parseLegacyReferences(parts.references)
        : [];
  const task =
    parts.brief?.replace(/^## Coordinator Brief\r?\n|^<task>\r?\n([\s\S]*)\r?\n<\/task>$/, "$1") ||
    userRequest;
  if (!task) return null;
  const referenceDepth =
    metadata?.referenceDepth ??
    (parts.references ? parseReferencesBlockDepth(parts.references) : undefined) ??
    (references.length > 0 ? 1 : undefined);
  return {
    task,
    userRequest,
    protocol: parts.protocol,
    context: parts.context,
    referencesBlock: parts.references,
    references,
    ...(referenceDepth !== undefined && referenceDepth > 0 ? { referenceDepth } : {}),
  };
}
