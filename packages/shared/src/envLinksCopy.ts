import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatEnvLink, replaceEnvLinks, type ShortEnvLink } from "./envLinks.ts";
import { linkLabel, threadLinkLabelText } from "./threadLinks.ts";

export function shortEnvFallback(
  status: "ambiguous" | "not_found" | "loading",
  resolve: M = mSource,
): string {
  return status === "ambiguous"
    ? resolve(msg("Ambiguous environment code"))
    : status === "loading"
      ? resolve(msg({ context: "fallback label of a linked environment" })`Environment`)
      : resolve(msg("Unknown or unlinked environment"));
}

export type ShortEnvExpansionTarget =
  | {
      readonly kind: "environment";
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }
  | {
      readonly kind: "unlinked";
      readonly code: string;
      readonly environmentId?: EnvironmentId | undefined;
      readonly label: string;
    }
  | "ambiguous"
  | "not_found"
  | "loading";

/**
 * Resolves `t3://env/<code>` links outside code blocks before native Markdown parsing
 * so mobile renderers see canonical `t3-env://` links with live perspective-aware labels.
 */
export function expandShortEnvLinks(
  markdown: string,
  lookup: (link: ShortEnvLink, writtenLabel: string | undefined) => ShortEnvExpansionTarget,
  resolve: M = mSource,
): string {
  return replaceEnvLinks(
    markdown,
    () => undefined,
    (link, label) => {
      const written = label === undefined ? undefined : threadLinkLabelText(label);
      const target = lookup(link, written);
      if (typeof target !== "string") {
        return formatEnvLink(
          target.kind === "environment"
            ? { kind: "environment", environmentId: target.environmentId }
            : { kind: "unlinked", code: target.code, environmentId: target.environmentId },
          target.label,
        );
      }
      if (target === "loading") {
        return label?.trim() || linkLabel(shortEnvFallback(target, resolve));
      }
      return formatEnvLink(
        { kind: "unlinked", code: link.code },
        written?.trim() || `env/${link.code}`,
      );
    },
  );
}
