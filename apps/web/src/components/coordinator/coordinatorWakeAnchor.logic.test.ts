import { EnvironmentId, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { delegatedTasksById, delegatedThreads } from "./coordinatorHub.logic";
import {
  collectCoordinatorWakeTaskIds,
  isCoordinatorWakeNotification,
  resolveCoordinatorWakeKind,
  resolveCoordinatorWakeTargets,
  wakeFallbackRunStatus,
  type CoordinatorWakeNotificationItem,
} from "./coordinatorWakeAnchor.logic";

const ENV = EnvironmentId.make("env-local");
const PEER = EnvironmentId.make("env-peer");
const PARENT = { environmentId: ENV, threadId: ThreadId.make("coord-1") };
const CREATED_AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

function makeTask(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: PARENT.threadId,
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make("child-1"),
    nativeTaskRef: null,
    prompt: "Check routes",
    title: "Check routes",
    model: "gpt-5",
    status: "completed",
    result: "All routes passed",
    startedAt: CREATED_AT,
    completedAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...rest,
  };
}

function makeNotification(
  overrides: Partial<CoordinatorWakeNotificationItem>,
): CoordinatorWakeNotificationItem {
  return {
    id: TurnItemId.make("turn-item:wake-1"),
    threadId: PARENT.threadId,
    runId: RunId.make("run-2"),
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: CREATED_AT,
    completedAt: CREATED_AT,
    updatedAt: CREATED_AT,
    type: "notification",
    source: { kind: "delegated_task", taskIds: [NodeId.make("task-1")] },
    outcome: "completed",
    summary: 'Delegated task "Check routes" finished',
    ...overrides,
  };
}

describe("coordinatorWakeAnchor.logic", () => {
  it("classifies worker wake notifications without catching non-subagent notifications", () => {
    expect(isCoordinatorWakeNotification(makeNotification({}))).toBe(true);
    expect(
      isCoordinatorWakeNotification(
        makeNotification({
          source: { kind: "subagent", childThreadId: ThreadId.make("child-1") },
        }),
      ),
    ).toBe(true);
    expect(
      isCoordinatorWakeNotification(
        makeNotification({
          source: { kind: "subagent" },
          threads: [{ threadId: ThreadId.make("child-1"), title: "Worker" }],
        }),
      ),
    ).toBe(true);
    expect(isCoordinatorWakeNotification(makeNotification({ source: { kind: "subagent" } }))).toBe(
      false,
    );
    expect(isCoordinatorWakeNotification(makeNotification({ source: { kind: "system" } }))).toBe(
      false,
    );
    expect(isCoordinatorWakeNotification(makeNotification({ source: { kind: "monitor" } }))).toBe(
      false,
    );
    expect(isCoordinatorWakeNotification(makeNotification({ source: { kind: "command" } }))).toBe(
      false,
    );
  });

  it.each([
    {
      name: "completed outcome",
      item: { id: "ti:1", outcome: "completed" as const, summary: 'Delegated task "A" finished' },
      expected: "completed",
      fallbackStatus: "completed",
    },
    {
      name: "unknown outcome falls back to completed",
      item: { id: "ti:2", outcome: "unknown" as const, summary: 'Delegated task "A" finished' },
      expected: "completed",
      fallbackStatus: "completed",
    },
    {
      name: "failed outcome",
      item: { id: "ti:3", outcome: "failed" as const, summary: 'Delegated task "A" failed' },
      expected: "failed",
      fallbackStatus: "failed",
    },
    {
      name: "cancelled outcome",
      item: { id: "ti:4", outcome: "cancelled" as const, summary: 'Delegated task "A" stopped' },
      expected: "stopped",
      fallbackStatus: "cancelled",
    },
    {
      name: "local approval wake by message id",
      item: {
        id: "turn-item:message:message:delegated-task-approval:coord-1:req-1",
        outcome: "updated" as const,
        summary: 'Delegated task "Deploy" needs approval',
      },
      expected: "needs_approval",
      fallbackStatus: undefined,
    },
    {
      name: "remote approval wake by message id",
      item: {
        id: "turn-item:message:message:remote-approval:task-1:req-2",
        outcome: "updated" as const,
        summary: "Delegated task needs approval",
      },
      expected: "needs_approval",
      fallbackStatus: undefined,
    },
    {
      name: "local question wake by summary",
      item: {
        id: "ti:question",
        outcome: "updated" as const,
        summary: 'Delegated task "API design" has a question',
      },
      expected: "needs_input",
      fallbackStatus: undefined,
    },
    {
      name: "remote question wake by message id",
      item: {
        id: "turn-item:message:message:remote-question:task-1:req-3",
        outcome: "updated" as const,
        summary: "Delegated task has a question",
      },
      expected: "needs_input",
      fallbackStatus: undefined,
    },
    {
      name: "generic updated outcome",
      item: {
        id: "ti:updated",
        outcome: "updated" as const,
        summary: 'Delegated task "Build" updated',
      },
      expected: "updated",
      fallbackStatus: undefined,
    },
  ])("resolves $name", ({ item, expected, fallbackStatus }) => {
    const kind = resolveCoordinatorWakeKind({
      ...item,
      id: TurnItemId.make(item.id),
    });
    expect(kind).toBe(expected);
    expect(wakeFallbackRunStatus(kind)).toBe(fallbackStatus);
  });

  it("resolves remote delegated_task without childThreadId via taskIds lookup", () => {
    const remoteTask = makeTask({
      id: "task-remote",
      title: "Build firmware",
      icon: "wrench",
      childThreadId: null,
      remoteChild: {
        environmentId: PEER,
        threadId: ThreadId.make("remote-child-1"),
        label: "GCP-DevBox",
      },
    });
    const byChild = delegatedThreads(PARENT, [remoteTask]);
    const byTaskId = delegatedTasksById(PARENT, [remoteTask]);
    const targets = resolveCoordinatorWakeTargets({
      item: makeNotification({
        source: { kind: "delegated_task", taskIds: [remoteTask.id] },
        outcome: "failed",
        summary: 'Delegated task "Build firmware" failed',
      }),
      parentRef: PARENT,
      byChild,
      byTaskId,
    });
    expect(targets).toEqual([
      {
        ref: { environmentId: PEER, threadId: ThreadId.make("remote-child-1") },
        task: remoteTask,
        icon: "wrench",
        fallbackTitle: "Build firmware",
        environmentLabel: "GCP-DevBox",
      },
    ]);
  });

  it("resolves an older taskId on a rerun worker and attaches the latest live task for HoverCard", () => {
    const firstTask = makeTask({
      id: "task-old",
      title: "Review PR",
      icon: "shield",
      status: "completed",
      startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
    });
    const rerunTask = makeTask({
      id: "task-rerun",
      title: "Review PR",
      status: "running",
      result: null,
      startedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
    });
    const byChild = delegatedThreads(PARENT, [firstTask, rerunTask]);
    const byTaskId = delegatedTasksById(PARENT, [firstTask, rerunTask]);
    expect(byTaskId.has(firstTask.id)).toBe(true);
    expect(byTaskId.has(rerunTask.id)).toBe(true);

    const targets = resolveCoordinatorWakeTargets({
      item: makeNotification({
        source: { kind: "delegated_task", taskIds: [firstTask.id] },
        outcome: "completed",
      }),
      parentRef: PARENT,
      byChild,
      byTaskId,
    });
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      ref: { environmentId: ENV, threadId: ThreadId.make("child-1") },
      task: rerunTask,
      icon: "shield",
      fallbackTitle: "Review PR",
    });
  });

  it("resolves batched wakes without childThreadId, deduplicates targets, and falls back to item.threads", () => {
    const first = makeTask({
      id: "task-a",
      title: "Audit API",
      childThreadId: ThreadId.make("child-a"),
    });
    const second = makeTask({
      id: "task-b",
      title: "Fix tests",
      childThreadId: null,
      remoteChild: {
        environmentId: PEER,
        threadId: ThreadId.make("child-b"),
        label: "Cloud",
      },
    });
    const byChild = delegatedThreads(PARENT, [first, second]);
    const byTaskId = delegatedTasksById(PARENT, [first, second]);
    const targets = resolveCoordinatorWakeTargets({
      item: makeNotification({
        source: {
          kind: "delegated_task",
          taskIds: [first.id, second.id, NodeId.make("paged-task")],
        },
        threads: [
          { threadId: ThreadId.make("child-a"), title: "Audit API" },
          { environmentId: PEER, threadId: ThreadId.make("child-c"), title: "Off-page worker" },
        ],
      }),
      parentRef: PARENT,
      byChild,
      byTaskId,
    });
    expect(
      targets.map((target) => ({ ref: target.ref, fallbackTitle: target.fallbackTitle })),
    ).toEqual([
      {
        ref: { environmentId: ENV, threadId: ThreadId.make("child-a") },
        fallbackTitle: "Audit API",
      },
      {
        ref: { environmentId: PEER, threadId: ThreadId.make("child-b") },
        fallbackTitle: "Fix tests",
      },
      {
        ref: { environmentId: PEER, threadId: ThreadId.make("child-c") },
        fallbackTitle: "Off-page worker",
      },
    ]);
  });

  it("returns empty targets for unresolvable off-page batch notifications and collects known taskIds", () => {
    const targets = resolveCoordinatorWakeTargets({
      item: makeNotification({
        source: {
          kind: "delegated_task",
          taskIds: [NodeId.make("off-page-1"), NodeId.make("off-page-2")],
        },
      }),
      parentRef: PARENT,
    });
    expect(targets).toEqual([]);

    const task = makeTask({ id: "task-topic" });
    const ids = collectCoordinatorWakeTaskIds(undefined, {
      children: delegatedThreads(PARENT, [task]),
      tasksById: delegatedTasksById(PARENT, [task]),
    });
    expect(ids?.has(task.id)).toBe(true);
  });
});
