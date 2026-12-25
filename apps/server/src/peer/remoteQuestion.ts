import { canonicalJsonDigest, type ProviderRequestKind } from "@t3tools/contracts";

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
  return `${situation} Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise ask the user first.`;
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
