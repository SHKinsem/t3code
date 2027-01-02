import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ENV_LINK_PROTOCOL, parseShortEnvId, type ShortEnvLink } from "./envShortId.ts";
import { scanRawHtmlAnchors } from "./markdownRawHtmlAnchors.ts";
import {
  BARE_LINK_END,
  BARE_LINK_START,
  hasThreadLinks,
  linkLabel,
  scanMarkdownInlineNodes,
  type MarkdownInlineNode,
} from "./threadLinks.ts";

export type { ShortEnvLink };

const V1_PREFIX = `${ENV_LINK_PROTOCOL}://v1/`;
const UNLINKED_PREFIX = `${ENV_LINK_PROTOCOL}://unlinked/`;

const SHORT_ENV_HREF = String.raw`t3:\/\/env\/[a-z0-9]{6,8}`;
const SHORT_ENV_DESTINATION = new RegExp(`^${SHORT_ENV_HREF}$`);
export const BARE_SHORT_ENV_LINK = String.raw`(?<![\w%/?#=&@+-])${SHORT_ENV_HREF}(?![\w%/#+=@$-]|\?\w)`;

const ENV_V1_SEGMENT = "[A-Za-z0-9_%-]+(?:[.:]+[A-Za-z0-9_%-]+)*";
const CANONICAL_ENV_LINK = String.raw`${ENV_LINK_PROTOCOL}://(?:v1/${ENV_V1_SEGMENT}|unlinked/[a-z0-9]{6,8}(?:/${ENV_V1_SEGMENT})?)`;
const BARE_ENV_LINK = new RegExp(
  `${BARE_LINK_START.source}(?:${SHORT_ENV_HREF}|${CANONICAL_ENV_LINK})${BARE_LINK_END}`,
  "g",
);

export type CanonicalEnvLink =
  | { readonly kind: "environment"; readonly environmentId: EnvironmentId }
  | {
      readonly kind: "unlinked";
      readonly code: string;
      readonly environmentId?: EnvironmentId | undefined;
    };

export type MarkdownEnvLink = ShortEnvLink | CanonicalEnvLink;

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export function parseShortEnvLinkHref(href: string): ShortEnvLink | null {
  if (!SHORT_ENV_DESTINATION.test(href)) return null;
  return parseShortEnvId(href) ?? null;
}

export function parseEnvLinkHref(href: string): CanonicalEnvLink | null {
  if (href.startsWith(V1_PREFIX)) {
    try {
      const decoded = decodeURIComponent(href.slice(V1_PREFIX.length));
      const environmentId = Option.getOrNull(decodeEnvironmentId(decoded));
      return environmentId === null ? null : { kind: "environment", environmentId };
    } catch {
      return null;
    }
  }
  if (href.startsWith(UNLINKED_PREFIX)) {
    const rest = href.slice(UNLINKED_PREFIX.length);
    const slash = rest.indexOf("/");
    const rawCode = slash < 0 ? rest : rest.slice(0, slash);
    if (!/^[a-z0-9]{6,8}$/.test(rawCode)) return null;
    if (slash < 0) return { kind: "unlinked", code: rawCode };
    try {
      const decoded = decodeURIComponent(rest.slice(slash + 1));
      const environmentId = Option.getOrNull(decodeEnvironmentId(decoded));
      return environmentId === null ? null : { kind: "unlinked", code: rawCode, environmentId };
    } catch {
      return null;
    }
  }
  return null;
}

export function parseMarkdownEnvLink(href: string): MarkdownEnvLink | null {
  return parseShortEnvLinkHref(href) ?? parseEnvLinkHref(href);
}

export function isShortEnvLink(link: MarkdownEnvLink): link is ShortEnvLink {
  return !("kind" in link);
}

const encodeEnvSegment = (environmentId: EnvironmentId) =>
  encodeURIComponent(environmentId).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export function canonicalEnvLinkHref(environmentId: EnvironmentId): string {
  return `${V1_PREFIX}${encodeEnvSegment(environmentId)}`;
}

export function unlinkedEnvLinkHref(code: string, environmentId?: EnvironmentId): string {
  return environmentId === undefined
    ? `${UNLINKED_PREFIX}${code}`
    : `${UNLINKED_PREFIX}${code}/${encodeEnvSegment(environmentId)}`;
}

export function formatEnvLink(link: CanonicalEnvLink, label?: string): string {
  const href =
    link.kind === "environment"
      ? canonicalEnvLinkHref(link.environmentId)
      : unlinkedEnvLinkHref(link.code, link.environmentId);
  const cleaned = linkLabel(label);
  const destination = /[()]/.test(href) ? `<${href}>` : href;
  return cleaned ? `[${cleaned}](${destination})` : `<${href}>`;
}

export function hasEnvLinks(markdown: string): boolean {
  return markdown.includes("t3://env/") || markdown.includes(`${ENV_LINK_PROTOCOL}://`);
}

export function hasT3Links(markdown: string): boolean {
  return hasThreadLinks(markdown) || hasEnvLinks(markdown);
}

interface ParsedEnvSpan {
  readonly start: number;
  readonly end: number;
  readonly link: MarkdownEnvLink;
  readonly label?: string | undefined;
}

export interface ParsedEnvLinks {
  readonly markdown: string;
  readonly spans: ReadonlyArray<ParsedEnvSpan>;
}

function* parseEnvLinks(markdown: string): Generator<void, ParsedEnvLinks> {
  if (!hasEnvLinks(markdown)) return { markdown, spans: [] };
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const source = markdown.slice(bom);
  let nodes: MarkdownInlineNode[];
  try {
    nodes = yield* scanMarkdownInlineNodes(source);
  } catch (error) {
    if (error instanceof RangeError) return { markdown, spans: [] };
    throw error;
  }
  yield;
  const { insideAnchor } = scanRawHtmlAnchors("html")({ children: nodes });
  const spans: ParsedEnvSpan[] = [];
  const add = ({
    start,
    end,
    href,
    label,
  }: {
    start: number;
    end: number;
    href: string;
    label?: string | undefined;
  }) => {
    const link = parseMarkdownEnvLink(href);
    if (link) spans.push({ start: start + bom, end: end + bom, link, label });
  };
  let count = 0;
  for (const node of nodes) {
    if (++count % 32 === 0) yield;
    if (node.type === "link" && node.span) add(node.span);
    if (node.type !== "text" || insideAnchor(node)) continue;
    const text = source.slice(node.start, node.end);
    for (const match of text.matchAll(BARE_ENV_LINK)) {
      const start = node.start + match.index;
      add({ start, end: start + match[0].length, href: match[0] });
    }
  }
  return { markdown, spans };
}

function readEnvLinks(markdown: string): ParsedEnvLinks {
  const task = parseEnvLinks(markdown);
  let step = task.next();
  while (!step.done) step = task.next();
  return step.value;
}

/** Rewrites each environment link outside code `replace` / `replaceShort` answers for. */
export function replaceEnvLinks(
  input: string | ParsedEnvLinks,
  replace: (link: CanonicalEnvLink, label: string | undefined) => string | undefined,
  replaceShort?: (
    link: ShortEnvLink,
    label: string | undefined,
    bareEnd: boolean,
  ) => string | undefined,
): string {
  const { markdown, spans } = typeof input === "string" ? readEnvLinks(input) : input;
  let result = "";
  let cursor = 0;
  for (const { start, end, link, label } of spans) {
    const rewritten = isShortEnvLink(link)
      ? replaceShort?.(
          link,
          label,
          end === markdown.length && markdown.startsWith("t3://env/", start),
        )
      : replace(link, label);
    if (rewritten === undefined) continue;
    result += markdown.slice(cursor, start) + rewritten;
    cursor = end;
  }
  return cursor === 0 ? markdown : result + markdown.slice(cursor);
}

/** Visits environment links outside code with their original source ranges. */
export function visitEnvLinks(
  sourceText: string,
  visit: (
    link: MarkdownEnvLink,
    label: string | undefined,
    start: number,
    end: number,
    bareEnd: boolean,
  ) => void,
): void {
  for (const { start, end, link, label } of readEnvLinks(sourceText).spans) {
    visit(
      link,
      label,
      start,
      end,
      end === sourceText.length && sourceText.startsWith("t3://env/", start),
    );
  }
}
