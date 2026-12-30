import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { hasThreadLinks, threadLinkLabelText, visitThreadLinks } from "@t3tools/shared/threadLinks";
import { use, type ReactNode } from "react";
import { DelegationContext } from "./DelegatedThreadPill";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

export function QuestionText({
  text,
  threadRef,
}: {
  text: string;
  threadRef: ScopedThreadRef | null;
}) {
  if (!hasThreadLinks(text)) return text;
  const source = threadRef ?? use(DelegationContext)?.parent;
  if (!source) return text;

  const parts: ReactNode[] = [];
  let cursor = 0;
  visitThreadLinks(text, (link, label, start, end) => {
    parts.push(text.slice(cursor, start));
    // Only the chip and its portalled preview stop clicks. Plain text selects the option.
    parts.push(
      <span key={start} onClick={(event) => event.stopPropagation()}>
        <MarkdownThreadLink
          environmentId={source.environmentId}
          threadRef={source}
          link={link}
          label={label ? threadLinkLabelText(label) : null}
        />
      </span>,
    );
    cursor = end;
  });
  parts.push(text.slice(cursor));
  return parts;
}
