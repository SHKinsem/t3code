import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Button as BaseButton } from "@base-ui/react/button";
import { hasT3Links } from "@t3tools/shared/envLinks";
import { QuestionText } from "./QuestionText";
import { Input } from "../ui/input";
import { markdownFieldsDirection, markdownProseDirection, textDirection } from "~/textDirection";
import {
  canAnswerQuestion,
  questionReviewSeconds,
  questionRecommendation,
} from "@t3tools/client-runtime/state/thread-requests";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useGT } from "gt-react";
import { memo, use, useEffect, useEffectEvent, useId, useState, useSyncExternalStore } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { BackgroundThreadContext } from "./backgroundThread";
import { Button } from "../ui/button";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { cn, isMacPlatform } from "~/lib/utils";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import { ESCAPE_LAYER_SELECTOR } from "./composerFocusRedirect";
import ChatMarkdown from "../ChatMarkdown";

export interface PendingInputNavigation {
  activeIndex: number;
  selectRequest: (requestId: RuntimeRequestId) => void;
  queuedBackgroundCount: number;
}

interface PendingUserInputPanelProps {
  navigation: PendingInputNavigation;
  embedded?: boolean;
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onDismiss: (requestId: RuntimeRequestId) => void;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  embedded = false,
  pendingUserInputs,
  navigation,
  cwd,
  threadRef,
  disabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onDismiss,
}: PendingUserInputPanelProps) {
  const gt = useGT();
  const { activeIndex, selectRequest, queuedBackgroundCount } = navigation;
  const activePrompt = pendingUserInputs[activeIndex];
  if (!activePrompt) return null;
  const count = pendingUserInputs.length;
  const move = (delta: number) => {
    const request = pendingUserInputs[(activeIndex + delta + count) % count];
    if (request) selectRequest(request.requestId);
  };

  return (
    <>
      <ComposerBanner.Row>
        <ComposerBanner.Content>
          {count > 1 ? (
            <span className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={gt`Previous request`}
                onClick={() => move(-1)}
              >
                <ChevronLeftIcon aria-hidden />
              </Button>
              <span className="tabular-nums">
                {activeIndex + 1} / {count}
              </span>
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={gt`Next request`}
                onClick={() => move(1)}
              >
                <ChevronRightIcon aria-hidden />
              </Button>
            </span>
          ) : null}
          <span role="status" className="min-w-0 text-2xs text-muted-foreground">
            {queuedBackgroundCount > 0
              ? gt`Background messages queued: ${{ count: queuedBackgroundCount }}`
              : gt`Background updates will wait for your answer.`}
          </span>
        </ComposerBanner.Content>
      </ComposerBanner.Row>
      <ComposerPendingUserInputCard
        key={activePrompt.requestId}
        embedded={embedded}
        prompt={activePrompt}
        cwd={cwd}
        threadRef={threadRef}
        disabled={disabled}
        isResponding={respondingRequestIds.includes(activePrompt.requestId)}
        answers={answers}
        questionIndex={questionIndex}
        onToggleOption={onToggleOption}
        onDismiss={onDismiss}
      />
    </>
  );
});

function ReviewHint({ prompt }: { prompt: PendingUserInput }) {
  const gt = useGT();
  const seconds = questionReviewSeconds(prompt, useNowSecond());
  return seconds > 0 ? (
    <p className="px-3 py-1 text-xs text-primary">{gt`CO reviewing · ${{ seconds }}s left · You can answer now`}</p>
  ) : null;
}

export const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onDismiss,
  customAnswer,
  embedded = false,
}: {
  customAnswer?: { onChange: (text: string) => void; onSubmit: () => void };
  embedded?: boolean;
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onDismiss: (requestId: RuntimeRequestId) => void;
}) {
  const gt = useGT();
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = canAnswerQuestion(prompt);
  const responseDisabled = disabled || isResponding || !canRespond;
  const questionTextId = useId();
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  // Keep question identity stable for its shortcut listener.
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive = progress.customAnswer.trim().length > 0;
  // Read before later hooks to preserve the question's compiler cache.
  const draftSelectedOptions = activeQuestion?.options.map(
    (option) =>
      !customAnswerActive && progress.selectedOptionValues.includes(option.value ?? option.label),
  );
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;

  // The panel's own window: a thread pop-out has its own keys and focus.
  const ownerDocument = useOwnerWindow().document;

  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (!responseDisabled) onToggleOption(questionId, optionValue);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);
  const focus = useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(ownerDocument, onChange),
    () => ownerDocument.activeElement,
  );
  const workerPane = focus?.closest("[data-question-worker]");
  const focusedWorker = workerPane?.getAttribute("data-question-worker") === threadRef.threadId;
  const shortcutOptionCount =
    activeQuestion && !responseDisabled && !isCollapsed && (!backgroundThread || focusedWorker)
      ? Math.min(activeQuestion.options.length, 9)
      : 0;
  const answerBoxFocused =
    isComposerEditorElement(focus) &&
    (workerPane ? focusedWorker && backgroundThread : !backgroundThread) &&
    Boolean(customAnswer) === Boolean(focus?.closest("[data-question-card]"));
  const shortcutBadgePrefix =
    shortcutOptionCount > 0 && answerBoxFocused
      ? isMacPlatform(navigator.platform)
        ? "⌥"
        : "Alt+"
      : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || shortcutOptionCount === 0) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      const pane = target instanceof Element ? target.closest("[data-question-worker]") : null;
      const questionElement = ownerDocument.getElementById(questionTextId);
      if (pane ? !pane.contains(questionElement) : isInSideChatPane(target) || backgroundThread)
        return;
      const focused = target instanceof Element ? target.closest("[data-question-card]") : null;
      const root = pane ?? ownerDocument;
      const owner =
        focused ??
        (isComposerEditorElement(target) ? root.querySelector("[data-question-primary]") : null) ??
        root.querySelector("[data-pending-user-input-options]");
      if (owner && !owner.contains(questionElement)) return;
      // Focus starts in the answer box, where a bare digit types, so a modifier selects there.
      let digit: number;
      if (isComposerEditorElement(target)) {
        digit = answerBoxShortcutDigit(event);
      } else {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (isEditableFocused(target)) return;
        if (
          isElementOfAnyWindow(target) &&
          target.closest(
            '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
          )
        ) {
          return;
        }
        digit = Number.parseInt(event.key, 10);
      }
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      if (ownerDocument.querySelector(ESCAPE_LAYER_SELECTOR) !== null) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    ownerDocument.addEventListener("keydown", handler);
    return () => ownerDocument.removeEventListener("keydown", handler);
  }, [activeQuestion, shortcutOptionCount, ownerDocument, questionTextId, backgroundThread]);

  if (!activeQuestion) {
    return null;
  }

  const promptDirection = markdownFieldsDirection(
    prompt.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const recommended = questionRecommendation(prompt, activeQuestion);
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";

  return (
    <Collapsible
      dir={promptDirection}
      open={!isCollapsed}
      data-question-primary={!customAnswer && shortcutOptionCount > 0 ? "" : undefined}
      data-pending-user-input-options={shortcutOptionCount > 0 ? shortcutOptionCount : undefined}
      onOpenChange={(open) => {
        setCollapsedQuestionId(open ? null : activeQuestion.id);
      }}
    >
      {prompt.triageState === "awaiting_coordinator" ? <ReviewHint prompt={prompt} /> : null}
      <CollapsibleTrigger
        nativeButton={false}
        render={<ComposerBanner.Row render={<div />} />}
        title={
          isCollapsed
            ? gt`Show the question and its options`
            : gt`Hide the question and its options`
        }
        data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
        className="px-4 py-1.5"
      >
        <ComposerBanner.Content>
          <span
            className={cn(
              "min-w-0 text-muted-foreground",
              isCollapsed ? "max-w-1/2 truncate" : "wrap-anywhere",
            )}
            dir={textDirection(activeQuestion.header)}
          >
            <QuestionText
              threadRef={threadRef}
              text={activeQuestion.header}
              includeMachineNameOnLocal
            />
          </span>
          {isCollapsed ? (
            <>
              <ComposerBanner.Separator />
              <span
                className={cn("min-w-0 flex-1 truncate text-secondary-label", questionTextAlign)}
                dir={markdownProseDirection(activeQuestion.question)}
              >
                <QuestionText
                  threadRef={threadRef}
                  text={activeQuestion.question}
                  includeMachineNameOnLocal
                />
              </span>
            </>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-0">
          {prompt.questions.length > 1 ? (
            <ComposerBanner.Count>
              {questionIndex + 1}/{prompt.questions.length}
            </ComposerBanner.Count>
          ) : null}
          <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
          {prompt.dismissible ? (
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-label={gt`Dismiss question without answering`}
              title={gt`Dismiss question without answering`}
              disabled={isResponding}
              data-pending-user-input-dismiss
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
            />
          ) : null}
        </ComposerBanner.Actions>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {/* A new question starts at the top, not at the previous question's scroll offset. */}
        <ComposerBanner.ScrollGroup key={activeQuestion.id}>
          {/* The options get their room first. A longer question shrinks to this height, at most half of the group, and scrolls; `basis-[content]` keeps a shorter one at its own. */}
          <div className="flex h-[min(5rem,20dvh)] shrink-999 basis-[content] flex-col">
            <ComposerBanner.Scroll className="flex flex-col">
              <ComposerBanner.Body
                id={questionTextId}
                className="ps-6 pe-4 wrap-anywhere sm:ps-5.5"
              >
                <ChatMarkdown
                  text={activeQuestion.question}
                  cwd={cwd}
                  threadRef={threadRef}
                  lineBreaks
                  className={cn("pt-0.5 text-foreground/85", questionTextAlign)}
                />
              </ComposerBanner.Body>
            </ComposerBanner.Scroll>
          </div>
          <ComposerBanner.Scroll className="flex flex-col">
            <ComposerBanner.Body className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
              {recommended ? (
                <div className="mb-1 flex items-center gap-2 text-xs">
                  <span className="max-w-[45%] truncate text-primary">
                    <QuestionText
                      threadRef={threadRef}
                      text={gt`CO recommends ${{ option: recommended.label }}`}
                      includeMachineNameOnLocal
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    <QuestionText
                      threadRef={threadRef}
                      text={recommended.reason}
                      includeMachineNameOnLocal
                    />
                  </span>
                  <Button
                    size="micro"
                    variant="outline"
                    disabled={
                      responseDisabled ||
                      (!customAnswerActive &&
                        progress.selectedOptionValues.includes(recommended.value))
                    }
                    onClick={() => handleOptionSelection(activeQuestion.id, recommended.value)}
                  >{gt`Use recommendation`}</Button>
                </div>
              ) : null}
              {/* Rows span the header row's width so the radios align with the question text and the shortcut column sits under the dismiss button. */}
              <div
                role="group"
                aria-labelledby={questionTextId}
                className="-ms-2 mt-1.5 sm:-ms-1.5"
              >
                {activeQuestion.options.map((option, index) => {
                  const optionValue = option.value ?? option.label;
                  const isSelected = draftSelectedOptions?.[index] === true;
                  const className = cn(
                    questionTextAlign,
                    "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                    isSelected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                    (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                    !disabled && !isResponding && "cursor-pointer",
                  );
                  // The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line.
                  const linked = hasT3Links(option.label) || hasT3Links(option.description ?? "");
                  const content = (
                    <>
                      <span className="pointer-events-none flex h-5 shrink-0 items-center">
                        {activeQuestion.multiSelect ? (
                          <CheckboxMark checked={isSelected} />
                        ) : (
                          <OptionRadio checked={isSelected} />
                        )}
                      </span>
                      <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                        <span className="text-sm font-medium" dir={textDirection(option.label)}>
                          <QuestionText
                            threadRef={threadRef}
                            text={option.label}
                            includeMachineNameOnLocal
                          />
                        </span>
                        {option.description && option.description !== option.label ? (
                          <span
                            className="text-secondary-label text-2xs"
                            dir={textDirection(option.description)}
                          >
                            <QuestionText
                              threadRef={threadRef}
                              text={option.description}
                              includeMachineNameOnLocal
                            />
                          </span>
                        ) : null}
                      </div>
                      {index < 9 && !embedded ? (
                        <span className="flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6">
                          <Kbd>{`${shortcutBadgePrefix}${index + 1}`}</Kbd>
                        </span>
                      ) : null}
                    </>
                  );
                  return (
                    <div key={`${activeQuestion.id}:${optionValue}`}>
                      <BaseButton
                        nativeButton={!linked}
                        render={linked ? <div /> : <button type="button" />}
                        aria-pressed={isSelected}
                        disabled={responseDisabled}
                        onClick={() => {
                          handleOptionSelection(activeQuestion.id, optionValue);
                        }}
                        className={className}
                      >
                        {content}
                      </BaseButton>
                      {option.preview ? (
                        <ChatMarkdown
                          text={option.preview}
                          cwd={cwd}
                          threadRef={threadRef}
                          lineBreaks
                          className="ps-9 pe-2 pb-1.5 text-xs text-foreground/70 sm:ps-8"
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </ComposerBanner.Body>
          </ComposerBanner.Scroll>
        </ComposerBanner.ScrollGroup>
        {customAnswer && activeQuestion.allowCustomAnswer !== false ? (
          <div className="mt-2 flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <Input
                data-question-answer=""
                size="sm"
                disabled={responseDisabled}
                placeholder={gt`Or type a custom answer…`}
                value={progress.customAnswer}
                onChange={(event) => customAnswer.onChange(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    customAnswerActive &&
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    customAnswer.onSubmit();
                  }
                }}
              />
            </div>
          </div>
        ) : null}
      </CollapsiblePanel>
    </Collapsible>
  );
});

function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}

function isComposerEditorElement(target: EventTarget | null): boolean {
  return (
    isElementOfAnyWindow(target) &&
    (!isInSideChatPane(target) || target.closest("[data-question-worker]") !== null) &&
    target.closest('[data-testid="composer-editor"], [data-question-answer]') !== null
  );
}

function subscribeToDocumentFocus(doc: Document, onChange: () => void) {
  doc.addEventListener("focusin", onChange);
  doc.addEventListener("focusout", onChange);
  return () => {
    doc.removeEventListener("focusin", onChange);
    doc.removeEventListener("focusout", onChange);
  };
}

// Option+digit, plus Control+digit on macOS; the digit comes from event.code. Numpad is excluded
// (Alt+numpad enters character codes on Windows). On macOS, Option+digit that types printable
// ASCII (UK `#`, German `[`) keeps typing; AZERTY Alt+Digit1 reports `&` off macOS and still picks.
function answerBoxShortcutDigit(event: globalThis.KeyboardEvent): number {
  if (event.metaKey || event.shiftKey) return Number.NaN;
  const isMac = isMacPlatform(navigator.platform);
  const optionDigit = event.altKey && !event.ctrlKey;
  const controlDigit = event.ctrlKey && !event.altKey && isMac;
  if (!optionDigit && !controlDigit) return Number.NaN;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(event.key)) return Number.NaN;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : Number.NaN;
}
