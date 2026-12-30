import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function noneSelectedLabel(resolve: M = mSource) {
  return resolve(msg("None selected"));
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => ({
    ...entry,
    text: noneSelected ? noneSelectedLabel(resolve) : entry.text,
  }));
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

export type QuestionHistoryItem = Extract<
  OrchestrationV2TurnItem,
  { type: "user_input_request" }
> & {
  readonly decision?: "decline" | "cancel";
};

export function isQuestionHistoryItem(
  item: OrchestrationV2TurnItem | undefined,
): item is QuestionHistoryItem {
  return (
    item?.type === "user_input_request" &&
    (item.questionAnswer !== undefined ||
      (item.status === "cancelled" && item.questions.length > 0))
  );
}

export function questionHistorySections(item: QuestionHistoryItem, resolve: M = mSource) {
  const cancelled = item.status === "cancelled";
  const answer = (!cancelled && item.questionAnswer) || {
    requestId: item.requestId,
    answers: {},
    attachmentsByQuestionId: {},
  };
  return questionAnswerEntries(answer, item.questions).map(
    ({ id, header, question, text, noneSelected, attachments }) => {
      const label = cancelled
        ? item.decision === "decline"
          ? resolve(msg("Declined"))
          : resolve(msg("Cancelled"))
        : noneSelected
          ? noneSelectedLabel(resolve)
          : !text && !attachments.length
            ? resolve(msg("Skipped"))
            : item.answeredBy || item.questionSource
              ? resolve(msg("Answered by Coordinator"))
              : resolve(msg({ context: "heading for a submitted answer" })`Answer`);
      const heading = [label, header !== question && header, question].filter(Boolean).join(" · ");
      return { id, heading, text, attachments };
    },
  );
}
