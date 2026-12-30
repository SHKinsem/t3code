import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { DelegatedQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";

/** Strict Unicode code-point comparison (never locale-dependent). */
function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  const leftIter = left[Symbol.iterator]();
  const rightIter = right[Symbol.iterator]();
  while (true) {
    const leftNext = leftIter.next();
    const rightNext = rightIter.next();
    if (leftNext.done && rightNext.done) return 0;
    if (leftNext.done) return -1;
    if (rightNext.done) return 1;
    const leftCp = leftNext.value.codePointAt(0)!;
    const rightCp = rightNext.value.codePointAt(0)!;
    if (leftCp !== rightCp) return leftCp < rightCp ? -1 : 1;
  }
}

export function sortRuntimeRequestIds<T extends string>(ids: Iterable<T>): Array<T> {
  return [...ids].toSorted(compareCodePoints);
}

export function sortByRuntimeRequestId<T extends { readonly requestId: string }>(
  entries: Iterable<T>,
): Array<T> {
  return [...entries].toSorted((left, right) => compareCodePoints(left.requestId, right.requestId));
}

export function runtimeRequestCursor(ids: Iterable<string>): string {
  return canonicalJsonDigest(sortRuntimeRequestIds(ids));
}

export function questionCursor(
  ids: Iterable<string>,
  questions: ReadonlyArray<Pick<DelegatedQuestion, "requestId" | "triageState">> = [],
) {
  const states = new Map(questions.map((q) => [q.requestId as string, q.triageState]));
  return runtimeRequestCursor(
    Array.from(ids, (id) => (states.has(id) ? JSON.stringify([id, states.get(id)]) : id)),
  );
}

export const REMOTE_QUESTION_MESSAGE_PREFIX = "message:remote-question:";
export const REMOTE_APPROVAL_MESSAGE_PREFIX = "message:remote-approval:";

export function remoteQuestionPrefix(taskId: string) {
  return `remote-question:${encodeURIComponent(taskId)}:`;
}

export function remoteQuestionMessagePrefix(taskId: string) {
  return `message:${remoteQuestionPrefix(taskId)}`;
}

export function remoteApprovalPrefix(taskId: string) {
  return `remote-approval:${encodeURIComponent(taskId)}:`;
}

export function remoteApprovalMessagePrefix(taskId: string) {
  return `message:${remoteApprovalPrefix(taskId)}`;
}
const answerIt = (environmentId: string, threadId: string, requestId: string) =>
  `Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise escalate the original question to the user. Never re-ask.`;

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
  options?: { readonly nonBlocking?: boolean },
) {
  const situation =
    options?.nonBlocking === true
      ? `Delegated task ${taskId} asked a question and is still working.`
      : `Delegated task ${taskId} is blocked on a question.`;
  return `${situation} Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })}. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Include a short reason. Otherwise use action escalate if supported, optionally with recommendation {optionIndex (zero-based), reason}. Leave the original visible. Never re-ask.`;
}

export function remoteApprovalNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
  kind: ProviderRequestKind,
) {
  return `Delegated task ${taskId} is blocked waiting for user approval (${kind}) in linked environment ${environmentId}, thread ${threadId} (requestId ${requestId}). Agents cannot approve permission requests on the user's behalf: briefly notify the user to review and approve or decline it in that thread (do not wait or poll; once the user responds, the task will continue and wake you when done). If it is no longer pending, it was already resolved.`;
}

/** Names the questions linked tasks left open, for completion messages and task results. */
export function openQuestionsText(
  tasks: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly remoteChild?:
      | { readonly environmentId: string; readonly threadId: string }
      | undefined;
    readonly openQuestionRequestIds?: ReadonlyArray<string> | undefined;
  }>,
) {
  return tasks
    .flatMap(({ id, status, remoteChild, openQuestionRequestIds = [] }) =>
      // Someone stopped an interrupted task on purpose, and an answer would start it again.
      remoteChild === undefined || (status !== "completed" && status !== "failed")
        ? []
        : openQuestionRequestIds.map(
            (requestId) =>
              `Delegated task (…${id.slice(-4)}) left a question open. ${answerIt(remoteChild.environmentId, remoteChild.threadId, requestId)}\n\n`,
          ),
    )
    .join("");
}

/** That opening, kept when a short form replaces the message. A child's result cannot fake it. */
export function openQuestionsOpening(text: string) {
  return /^(?:Delegated task \(….{4}\) left a question open\. .*\n\n)+/.exec(text)?.[0] ?? "";
}
