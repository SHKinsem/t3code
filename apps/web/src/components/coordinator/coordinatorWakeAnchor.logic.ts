import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DelegatedTaskIcon,
  OrchestrationV2RunStatus,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { Delegation } from "../chat/DelegatedThreadPill";
import { delegatedTaskRef, type DelegatedThread } from "./coordinatorHub.logic";

export type CoordinatorWakeNotificationItem = Extract<
  OrchestrationV2TurnItem,
  { type: "notification" }
>;

export type SingleCoordinatorWakeKind =
  | "completed"
  | "failed"
  | "stopped"
  | "needs_input"
  | "needs_approval"
  | "updated";

export type CoordinatorWakeKind = SingleCoordinatorWakeKind | "mixed";

export interface CoordinatorWakeTarget {
  readonly ref: ScopedThreadRef;
  /** Latest task record for live HoverCard/Stop, falling back to the matched task. */
  readonly task?: OrchestrationV2Subagent | undefined;
  readonly icon?: DelegatedTaskIcon | undefined;
  readonly fallbackTitle: string;
  readonly environmentLabel?: string | undefined;
  /** Settled outcome of the specific matched task in this wake notification, when known. */
  readonly wakeKind?: SingleCoordinatorWakeKind | undefined;
}

export interface CoordinatorWakeGroup {
  readonly kind: SingleCoordinatorWakeKind;
  readonly targets: ReadonlyArray<CoordinatorWakeTarget>;
}

export function isCoordinatorWakeNotification(
  item: OrchestrationV2TurnItem | undefined,
): item is CoordinatorWakeNotificationItem {
  if (item?.type !== "notification") return false;
  if (item.source.kind === "delegated_task") return true;
  return (
    item.source.kind === "subagent" &&
    (item.source.childThreadId !== undefined || (item.threads?.length ?? 0) > 0)
  );
}

const APPROVAL_ID_MARKERS = ["delegated-task-approval:", "remote-approval:"];
const QUESTION_ID_MARKERS = ["delegated-task-question:", "remote-question:"];

function settledTaskWakeKind(
  task: Pick<OrchestrationV2Subagent, "status"> | undefined,
): SingleCoordinatorWakeKind | undefined {
  if (!task) return undefined;
  switch (task.status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
    default:
      return undefined;
  }
}

function summaryIndicatesMixedOutcomes(summary: string): boolean {
  // Strip parenthesized task titles so words inside titles (e.g. "(Fix failed test)") do not match.
  const withoutTitles = summary.replace(/\([^)]*\)/g, " ");
  const header = withoutTitles.includes("delegated tasks:")
    ? withoutTitles.slice(withoutTitles.indexOf("delegated tasks:") + "delegated tasks:".length)
    : (withoutTitles.split(":")[0] ?? withoutTitles);
  const matched = new Set<string>();
  if (/\b\d+(?:\s+delegated\s+tasks?)?\s+failed\b/i.test(header)) matched.add("failed");
  if (/\b\d+(?:\s+delegated\s+tasks?)?\s+(?:(?:was|were)\s+)?stopped\b/i.test(header)) {
    matched.add("stopped");
  }
  if (/\b\d+(?:\s+delegated\s+tasks?)?\s+finished\b/i.test(header)) matched.add("completed");
  if (/\b\d+(?:\s+delegated\s+tasks?)?\s+updated\b/i.test(header)) matched.add("updated");
  return matched.size > 1;
}

function resolveBaseCoordinatorWakeKind(
  item: Pick<CoordinatorWakeNotificationItem, "id" | "outcome" | "summary">,
): SingleCoordinatorWakeKind {
  switch (item.outcome) {
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
    case "updated": {
      const id = String(item.id);
      const summary = item.summary.trim();
      if (
        APPROVAL_ID_MARKERS.some((marker) => id.includes(marker)) ||
        /\bneeds approval$/i.test(summary)
      ) {
        return "needs_approval";
      }
      if (
        QUESTION_ID_MARKERS.some((marker) => id.includes(marker)) ||
        /\bhas a question$/i.test(summary)
      ) {
        return "needs_input";
      }
      return "updated";
    }
    case "completed":
    case "unknown":
      return "completed";
  }
}

/**
 * Derive historical wake cause from the notification itself so a later rerun
 * on the same worker never rewrites why this coordinator turn began.
 */
export function resolveCoordinatorWakeKind(
  item: Pick<CoordinatorWakeNotificationItem, "id" | "outcome" | "summary">,
  targets?: ReadonlyArray<CoordinatorWakeTarget>,
): CoordinatorWakeKind {
  const baseKind = resolveBaseCoordinatorWakeKind(item);
  if (!targets || targets.length <= 1) return baseKind;
  if (baseKind !== "completed" && baseKind !== "failed" && baseKind !== "stopped") {
    return baseKind;
  }
  const targetKinds = new Set(
    targets
      .map((target) => target.wakeKind)
      .filter((kind): kind is SingleCoordinatorWakeKind => kind !== undefined),
  );
  if (targetKinds.size > 1 || summaryIndicatesMixedOutcomes(item.summary)) {
    return "mixed";
  }
  return baseKind;
}

/**
 * Groups targets by their individual settled outcome when a mixed batch knows every target's
 * outcome; returns `null` when any target lacks an individual outcome so callers fall back to a
 * neutral mixed summary.
 */
export function groupMixedCoordinatorWakeTargets(
  targets: ReadonlyArray<CoordinatorWakeTarget>,
): ReadonlyArray<CoordinatorWakeGroup> | null {
  if (targets.length <= 1) return null;
  const groups = new Map<SingleCoordinatorWakeKind, CoordinatorWakeTarget[]>();
  for (const target of targets) {
    if (target.wakeKind === undefined) return null;
    const list = groups.get(target.wakeKind) ?? [];
    list.push(target);
    groups.set(target.wakeKind, list);
  }
  if (groups.size <= 1) return null;
  return [...groups.entries()].map(([kind, groupedTargets]) => ({
    kind,
    targets: groupedTargets,
  }));
}

/** Settled-only fallback dot status when neither task nor live shell is available. */
export function wakeFallbackRunStatus(
  kind: CoordinatorWakeKind,
): OrchestrationV2RunStatus | undefined {
  switch (kind) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "cancelled";
    case "needs_input":
    case "needs_approval":
    case "updated":
    case "mixed":
      return undefined;
  }
}

export function collectCoordinatorWakeTaskIds(
  delegation: Pick<Delegation, "byChild" | "byTaskId"> | undefined,
  topic:
    | {
        readonly children: ReadonlyMap<string, DelegatedThread>;
        readonly tasksById?: ReadonlyMap<NodeId, DelegatedThread>;
      }
    | null
    | undefined,
): ReadonlySet<NodeId> | undefined {
  if (!delegation && !topic) return undefined;
  const ids = new Set<NodeId>();
  if (delegation?.byTaskId) {
    for (const id of delegation.byTaskId.keys()) ids.add(id);
  }
  if (delegation?.byChild) {
    for (const { task } of delegation.byChild.values()) ids.add(task.id);
  }
  if (topic?.tasksById) {
    for (const id of topic.tasksById.keys()) ids.add(id);
  }
  if (topic?.children) {
    for (const { task } of topic.children.values()) ids.add(task.id);
  }
  return ids.size > 0 ? ids : undefined;
}

export function resolveCoordinatorWakeTargets(input: {
  readonly item: CoordinatorWakeNotificationItem;
  readonly parentRef: ScopedThreadRef;
  readonly byChild?: ReadonlyMap<string, DelegatedThread> | undefined;
  readonly byTaskId?: ReadonlyMap<NodeId, DelegatedThread> | undefined;
  readonly topicChildren?: ReadonlyMap<string, DelegatedThread> | null | undefined;
  readonly topicTasksById?: ReadonlyMap<NodeId, DelegatedThread> | null | undefined;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | null | undefined;
}): ReadonlyArray<CoordinatorWakeTarget> {
  const { item, parentRef, byChild, byTaskId, topicChildren, topicTasksById, subagents } = input;
  const referenceTitleByKey = new Map<string, string>();
  for (const refSpec of item.threads ?? []) {
    const ref = scopeThreadRef(refSpec.environmentId ?? parentRef.environmentId, refSpec.threadId);
    const title = refSpec.title?.trim();
    if (title) referenceTitleByKey.set(scopedThreadKey(ref), title);
  }

  const findLiveChild = (key: string): DelegatedThread | undefined =>
    byChild?.get(key) ?? topicChildren?.get(key);

  const findByTaskId = (taskId: NodeId): DelegatedThread | undefined => {
    const direct = byTaskId?.get(taskId) ?? topicTasksById?.get(taskId);
    if (direct) return direct;
    if (byChild) {
      for (const entry of byChild.values()) {
        if (entry.task.id === taskId) return entry;
      }
    }
    if (topicChildren) {
      for (const entry of topicChildren.values()) {
        if (entry.task.id === taskId) return entry;
      }
    }
    const subagent = subagents?.find((candidate) => candidate.id === taskId);
    if (!subagent) return undefined;
    const ref = delegatedTaskRef(parentRef, subagent);
    return ref ? { ref, task: subagent } : undefined;
  };

  const findSubagentByChildThreadId = (
    threadId: ScopedThreadRef["threadId"],
    environmentId: ScopedThreadRef["environmentId"],
  ): OrchestrationV2Subagent | undefined => {
    if (!subagents?.length) return undefined;
    return subagents.findLast((candidate) =>
      environmentId === parentRef.environmentId
        ? candidate.childThreadId === threadId
        : candidate.remoteChild?.environmentId === environmentId &&
          candidate.remoteChild.threadId === threadId,
    );
  };

  const targets: CoordinatorWakeTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (
    ref: ScopedThreadRef,
    matchedTask?: OrchestrationV2Subagent,
    referenceTitle?: string,
  ) => {
    const key = scopedThreadKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    const liveTask =
      findLiveChild(key)?.task ?? findSubagentByChildThreadId(ref.threadId, ref.environmentId);
    const task = liveTask ?? matchedTask;
    const icon = liveTask?.icon ?? matchedTask?.icon;
    const wakeKind = settledTaskWakeKind(matchedTask);
    const fallbackTitle =
      liveTask?.title?.trim() ||
      liveTask?.remoteChild?.title?.trim() ||
      matchedTask?.title?.trim() ||
      matchedTask?.remoteChild?.title?.trim() ||
      referenceTitle?.trim() ||
      referenceTitleByKey.get(key) ||
      "";
    const environmentLabel = liveTask?.remoteChild?.label ?? matchedTask?.remoteChild?.label;
    targets.push({
      ref,
      ...(task === undefined ? {} : { task }),
      ...(icon === undefined ? {} : { icon }),
      fallbackTitle,
      ...(environmentLabel === undefined ? {} : { environmentLabel }),
      ...(wakeKind === undefined ? {} : { wakeKind }),
    });
  };

  if (item.source.kind === "delegated_task") {
    for (const taskId of item.source.taskIds) {
      const resolved = findByTaskId(taskId);
      if (resolved) addTarget(resolved.ref, resolved.task);
    }
    for (const refSpec of item.threads ?? []) {
      const ref = scopeThreadRef(
        refSpec.environmentId ?? parentRef.environmentId,
        refSpec.threadId,
      );
      addTarget(ref, undefined, refSpec.title);
    }
    if (targets.length === 0 && item.source.childThreadId !== undefined) {
      const ref = scopeThreadRef(parentRef.environmentId, item.source.childThreadId);
      addTarget(ref);
    }
  } else if (item.source.kind === "subagent") {
    if (item.source.childThreadId !== undefined) {
      const ref = scopeThreadRef(parentRef.environmentId, item.source.childThreadId);
      addTarget(ref);
    }
    for (const refSpec of item.threads ?? []) {
      const ref = scopeThreadRef(
        refSpec.environmentId ?? parentRef.environmentId,
        refSpec.threadId,
      );
      addTarget(ref, undefined, refSpec.title);
    }
  }

  return targets;
}
