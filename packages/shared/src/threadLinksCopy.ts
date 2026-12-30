import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  type ShortThreadLink,
  linkLabel,
  formatThreadLink,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkLabelText,
  type ParsedThreadLinks,
  type ThreadLink,
} from "./threadLinks.ts";

export function shortThreadFallback(
  status: "ambiguous" | "not_found" | "loading",
  resolve: M = mSource,
) {
  return status === "ambiguous"
    ? resolve(msg("Ambiguous thread code"))
    : status === "loading"
      ? resolve(msg({ context: "fallback title of a linked thread" })`Thread`)
      : resolve(msg("Thread no longer available"));
}

/** Resolve before native Markdown parsing so the existing chip, press and copy paths see canonical ids. */
export function expandShortThreadLinks(
  markdown: string,
  lookup: (link: ShortThreadLink) => ScopedThreadRef | "ambiguous" | "not_found" | "loading",
  resolve: M = mSource,
) {
  return replaceThreadLinks(
    markdown,
    () => undefined,
    (link, label) => {
      const target = lookup(link);
      if (typeof target !== "string")
        return formatThreadLink(
          target,
          label === undefined ? undefined : threadLinkLabelText(label),
        );
      return label?.trim() || linkLabel(shortThreadFallback(target, resolve));
    },
  );
}

/** @public */
export function unknownThreadLinkLabel(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
  resolve: M = mSource,
): string {
  return link.environmentId === null || link.environmentId === messageEnvironmentId
    ? resolve(msg("Thread no longer available"))
    : resolve(msg("Thread on another machine"));
}

/**
 * Writes each link with its thread's current title, a hosted link as a v2 link. A link `title`
 * cannot resolve becomes plain text, its written label or a neutral one, except a labeled v1
 * link, which may open elsewhere.
 */
export function relabelThreadLinks(
  markdown: string | ParsedThreadLinks,
  messageEnvironmentId: EnvironmentId,
  title: (ref: ScopedThreadRef, label: string | undefined) => string | undefined,
  resolve: M = mSource,
): string {
  return replaceThreadLinks(markdown, (written, label) => {
    // A title is plain text; the written label is Markdown, read as text so it is escaped once.
    const text = label === undefined ? undefined : threadLinkLabelText(label);
    for (const ref of threadLinkCandidates(written, messageEnvironmentId)) {
      const current = title(ref, text);
      if (current === undefined) continue;
      return formatThreadLink(
        { environmentId: written.environmentId, threadId: ref.threadId },
        current.trim() || text || ref.threadId,
      );
    }
    if (label !== undefined && written.environmentId === null) return undefined;
    return label?.trim() || unknownThreadLinkLabel(written, messageEnvironmentId, resolve);
  });
}
