import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  hasT3Links,
  visitEnvLinks,
  type MarkdownEnvLink as ParsedMarkdownEnvLink,
} from "@t3tools/shared/envLinks";
import {
  threadLinkLabelText,
  visitThreadLinks,
  type ShortThreadLink,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";
import { use, type ReactNode } from "react";
import { DelegationContext } from "./DelegatedThreadPill";
import { MarkdownEnvLink } from "./MarkdownEnvLink";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

type InlineT3Span =
  | {
      readonly kind: "thread";
      readonly link: ThreadLink | ShortThreadLink;
      readonly label: string | undefined;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "env";
      readonly link: ParsedMarkdownEnvLink;
      readonly label: string | undefined;
      readonly start: number;
      readonly end: number;
    };

export function QuestionText({
  text,
  threadRef,
  includeMachineNameOnLocal,
}: {
  text: string;
  threadRef: ScopedThreadRef | null;
  includeMachineNameOnLocal?: boolean | undefined;
}) {
  if (!hasT3Links(text)) return text;
  const source = threadRef ?? use(DelegationContext)?.parent;
  if (!source) return text;

  const spans: InlineT3Span[] = [];
  visitThreadLinks(text, (link, label, start, end) => {
    spans.push({ kind: "thread", link, label, start, end });
  });
  visitEnvLinks(text, (link, label, start, end) => {
    spans.push({ kind: "env", link, label, start, end });
  });
  if (spans.length === 0) return text;
  spans.sort((left, right) => left.start - right.start);

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    parts.push(text.slice(cursor, span.start));
    // Only the chip and its portalled preview stop clicks. Plain text selects the option.
    parts.push(
      <span key={span.start} onClick={(event) => event.stopPropagation()}>
        {span.kind === "env" ? (
          <MarkdownEnvLink
            environmentId={source.environmentId}
            link={span.link}
            label={span.label ? threadLinkLabelText(span.label) : null}
            includeMachineNameOnLocal={includeMachineNameOnLocal}
          />
        ) : (
          <MarkdownThreadLink
            environmentId={source.environmentId}
            threadRef={source}
            link={span.link}
            label={span.label ? threadLinkLabelText(span.label) : null}
          />
        )}
      </span>,
    );
    cursor = span.end;
  }
  parts.push(text.slice(cursor));
  return parts;
}
