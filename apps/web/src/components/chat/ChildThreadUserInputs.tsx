import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canAnswerQuestion,
  seedUserInputDraftAnswers,
  type ChildThreadUserInput,
  type PendingThreadRequests,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, PlugIcon } from "lucide-react";
import { useState } from "react";

import { ComposerPendingUserInputCard } from "./ComposerPendingUserInputPanel";
import { derivePendingUserInputProgress } from "~/pendingUserInput";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

const FALSE_PERMISSION_ATOM = Atom.make(false);
const NULL_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null);

export interface ChildPendingThreadSource {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly linked?: {
    readonly via: ScopedThreadRef["environmentId"];
    readonly label: string;
    readonly pending: PendingThreadRequests;
  };
}

export interface LinkedQuestionProxyTarget {
  readonly viaEnvironmentId: EnvironmentId;
  readonly coordinatorThreadId: ThreadId;
  readonly label: string;
}

export function ChildUserInputCard({
  entry,
  active,
  linkedProxy,
  onProxyError,
  onProxySubmitted,
  onProxyFallbackConnect,
}: {
  readonly entry: ChildThreadUserInput;
  readonly active: boolean;
  readonly linkedProxy?: LinkedQuestionProxyTarget | undefined;
  readonly onProxyError?: ((error: unknown) => void) | undefined;
  readonly onProxySubmitted?: (() => void) | undefined;
  readonly onProxyFallbackConnect?: (() => void) | undefined;
}) {
  const gt = useGT();
  const usingProxy = linkedProxy !== undefined;
  const canRespondDirect = useEnvironmentScope(
    usingProxy ? null : entry.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const proxyPermitted = useAtomValue(
    usingProxy
      ? peerLinkEnvironment.answerPendingQuestion.permissionAtom(linkedProxy.viaEnvironmentId)
      : FALSE_PERMISSION_ATOM,
  );
  const proxyHostConfig = useAtomValue(
    usingProxy
      ? serverEnvironment.configValueAtom(linkedProxy.viaEnvironmentId)
      : NULL_SERVER_CONFIG_ATOM,
  );
  const proxySupported =
    usingProxy && proxyHostConfig?.environment.capabilities.linkPendingQuestionProxy === true;
  const respondDirect = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const respondProxy = useAtomCommand(peerLinkEnvironment.answerPendingQuestion, {
    reportFailure: false,
  });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const { userInput } = entry;

  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(userInput.questions, {}),
  );
  const [questionIndex, setQuestionIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submittedProxy, setSubmittedProxy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const progress = derivePendingUserInputProgress(userInput.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  if (!activeQuestion || submittedProxy) return null;

  const canRespond = usingProxy ? proxyPermitted && proxySupported : canRespondDirect;
  const isAnswerable = canAnswerQuestion(userInput);
  const disabled = !canRespond || !isAnswerable || submitting;
  const totalQuestions = userInput.questions.length;
  const isLastQuestion = progress.questionIndex >= totalQuestions - 1;
  const displayPrompt = usingProxy ? { ...userInput, dismissible: false } : userInput;

  const submitAnswers = async (drafts: Record<string, PendingUserInputDraftAnswer>) => {
    if (disabled) return;
    const resolved = buildPendingUserInputAnswers(userInput.questions, drafts);
    if (!resolved) return;
    setSubmitting(true);
    setError(null);
    const result = usingProxy
      ? await respondProxy({
          environmentId: linkedProxy.viaEnvironmentId,
          input: {
            coordinatorThreadId: linkedProxy.coordinatorThreadId,
            environmentId: entry.thread.environmentId,
            threadId: entry.thread.threadId,
            requestId: userInput.requestId,
            answers: resolved,
          },
        })
      : await respondDirect({
          environmentId: entry.thread.environmentId,
          input: {
            threadId: entry.thread.threadId,
            requestId: userInput.requestId,
            answers: resolved,
          },
        });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to submit user input.`);
      if (usingProxy) onProxyError?.(failure);
    }
    if (result._tag === "Success" && usingProxy) {
      setSubmittedProxy(true);
      onProxySubmitted?.();
      return;
    }
    if (result._tag === "Failure") setSubmitting(false);
  };

  const handleDismiss = async () => {
    if (usingProxy || !canRespond || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await dismiss({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        requestId: userInput.requestId,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to dismiss the question.`);
    }
    if (result._tag === "Failure") setSubmitting(false);
  };

  const handleOptionClick = (optionValue: string) => {
    if (disabled) return;
    const nextDraft = togglePendingUserInputOptionSelection(
      activeQuestion,
      answers[activeQuestion.id],
      optionValue,
    );
    const nextAnswers = { ...answers, [activeQuestion.id]: nextDraft };
    setAnswers(nextAnswers);
    setError(null);
  };

  const handleAdvanceOrSubmit = () => {
    if (disabled) return;
    if (!isLastQuestion) {
      if (progress.canAdvance) {
        setQuestionIndex((current) => Math.min(totalQuestions - 1, current + 1));
      }
      return;
    }
    void submitAnswers(answers);
  };

  const canSubmitNow = buildPendingUserInputAnswers(userInput.questions, answers) !== null;
  return (
    <section
      data-question-card=""
      aria-label={gt`Question from ${{ title: entry.title }}`}
      data-testid="child-thread-user-input-card"
      className="px-3 pb-3 text-xs"
    >
      <ComposerPendingUserInputCard
        prompt={displayPrompt}
        threadRef={entry.thread}
        cwd={undefined}
        disabled={!canRespond || !active}
        isResponding={submitting}
        answers={answers}
        questionIndex={questionIndex}
        customAnswer={{
          onChange: (nextValue) => {
            setAnswers((current) => ({
              ...current,
              [activeQuestion.id]: setPendingUserInputCustomAnswer(
                activeQuestion,
                current[activeQuestion.id],
                nextValue,
              ),
            }));
            setError(null);
          },
          onSubmit: handleAdvanceOrSubmit,
        }}
        onDismiss={() => void handleDismiss()}
        onToggleOption={(_, value) => {
          handleOptionClick(value);
          return true;
        }}
      />
      {!isAnswerable ? (
        <p className="mt-2 text-2xs text-warning-foreground">
          <T>Provider process is gone. Open the worker thread to continue.</T>
        </p>
      ) : null}
      {usingProxy && !proxySupported ? (
        <p className="mt-2 text-2xs text-muted-foreground">
          <T>Update the host environment or connect directly to answer this question.</T>
        </p>
      ) : null}
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <div>
          {progress.questionIndex > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={submitting}
              onClick={() => setQuestionIndex((current) => Math.max(0, current - 1))}
            >
              <ChevronLeftIcon aria-hidden />
              <T>Back</T>
            </Button>
          ) : null}
        </div>
        <Button
          size="xs"
          disabled={disabled || (isLastQuestion ? !canSubmitNow : !progress.canAdvance)}
          onClick={handleAdvanceOrSubmit}
        >
          {submitting ? <Spinner size="xs" /> : null}
          {isLastQuestion ? (
            <T>Submit answer</T>
          ) : (
            <>
              <T>Next</T>
              <ChevronRightIcon aria-hidden />
            </>
          )}
        </Button>
      </div>

      {error !== null ? (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 text-2xs text-destructive"
        >
          <p className="min-w-0 flex-1">{error}</p>
          {usingProxy && onProxyFallbackConnect !== undefined ? (
            <Button size="micro" variant="outline" onClick={onProxyFallbackConnect}>
              <PlugIcon aria-hidden />
              <T>Connect to respond</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
