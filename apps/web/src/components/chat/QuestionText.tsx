import type { ScopedThreadRef } from "@t3tools/contracts";
import { hasThreadLinks } from "@t3tools/shared/threadLinks";
import ChatMarkdown from "../ChatMarkdown";

export function QuestionText({
  text,
  threadRef,
}: {
  text: string;
  threadRef: ScopedThreadRef | null;
}) {
  if (!threadRef || !hasThreadLinks(text)) return text;
  return (
    <span
      onClick={(event) => {
        const link =
          event.target instanceof Element
            ? event.target.closest('[data-slot="context-chip"], a, button')
            : null;
        if (link && event.currentTarget.contains(link)) {
          event.stopPropagation();
        }
      }}
    >
      <ChatMarkdown inline text={text} threadRef={threadRef} cwd={undefined} parseRawHtml={false} />
    </span>
  );
}
