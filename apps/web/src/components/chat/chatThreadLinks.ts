import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { localThreadCode } from "@t3tools/client-runtime/state/orchestration";
import type { Delegation } from "./DelegatedThreadPill";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  parseShortThreadLinkHref,
  parseThreadLinkHref,
  threadLinkCandidates,
} from "@t3tools/shared/threadLinks";
import type { Element, Root } from "hast";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { threadLinkTree } from "../../markdown/wordsHast";
import { readPreparedConnection } from "../../state/session";

// The renderer and both delegation scans must agree on which servers serve thread routes.
export function chatThreadLinkOrigins(environmentId: EnvironmentId | null) {
  return [
    window.location.origin,
    configuredHostedAppUrl(),
    ...(environmentId ? [readPreparedConnection(environmentId)?.httpBaseUrl ?? ""] : []),
  ];
}

// Only generated bare anchors lack a source position. Keep Stop until the code has a boundary.
export function pendingThreadCode(
  text: string,
  node: Element | undefined,
  href: string,
  code: string,
) {
  return code.length < 8 && !node?.position && text.endsWith(href);
}

export function chatThreadLinkKeys(
  markdown: string,
  environmentId: EnvironmentId,
  origins = chatThreadLinkOrigins(environmentId),
  isStreaming = false,
): string[] {
  if (!/(?:https?|t3-thread|t3):/i.test(markdown)) return [];
  const keys: string[] = [];
  // Only an actual Markdown anchor can replace Stop. Ignore code, images and partial links.
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const href = child.properties.href;
      if (child.tagName === "a" && typeof href === "string") {
        const short = parseShortThreadLinkHref(href);
        if (short && !(isStreaming && pendingThreadCode(markdown, child, href, short.code)))
          keys.push(href);
        const link = parseThreadLinkHref(href, origins);
        if (link) {
          for (const ref of threadLinkCandidates(link, environmentId))
            keys.push(scopedThreadKey(ref));
        }
      } else visit(child);
    }
  };
  visit(threadLinkTree(markdown));
  return keys;
}

export function linkedChildKeys(keys: Iterable<string>, delegation: Delegation) {
  const linked = new Set<string>();
  let children;
  for (const key of keys) {
    const short = parseShortThreadLinkHref(key);
    if (!short) {
      linked.add(key);
      continue;
    }
    if (short.projectId !== undefined && short.projectId !== delegation.projectId) continue;
    children ??= Array.from(delegation.byChild.values(), (child) => child.ref);
    const match = localThreadCode(children, short.code);
    if (match?.status === "resolved") linked.add(scopedThreadKey(match));
  }
  return linked;
}
