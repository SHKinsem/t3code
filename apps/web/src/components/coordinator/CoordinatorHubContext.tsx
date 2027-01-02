import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2DelegatedFrom } from "@t3tools/contracts/orchestrationV2";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createContext, type ContextType, type ReactNode } from "react";
import { HiddenThreadContext } from "../chat/backgroundThread";
import {
  delegatedTasksById,
  delegatedThreads,
  type CoordinatorWorkerCardModel,
  type DelegatedThread,
} from "./coordinatorHub.logic";

export const CoordinatorHubContext = createContext<{
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly activeTopic?: {
    readonly key: string;
    readonly children: ReadonlyMap<string, DelegatedThread>;
    readonly tasksById?: ReadonlyMap<NodeId, DelegatedThread>;
  } | null;
  readonly readOnly?: boolean;
  readonly openFile?:
    | ((ref: ScopedThreadRef, path: string, line?: number | null) => void)
    | undefined;
  readonly openWorker: (
    ref: ScopedThreadRef,
    delegatedFrom?: OrchestrationV2DelegatedFrom | null,
  ) => void;
} | null>(null);

// Navigation spans both panes. Only the coordinator's own work is represented on the board.
export function isHubCoordinator(
  hub: ContextType<typeof CoordinatorHubContext>,
  ref: ScopedThreadRef | null,
) {
  const parent = hub?.coordinatorRef;
  return (
    !!parent &&
    !!ref &&
    parent.environmentId === ref.environmentId &&
    parent.threadId === ref.threadId
  );
}

export function hubTopicChildren(
  hub: ContextType<typeof CoordinatorHubContext>,
  ref: ScopedThreadRef | null,
) {
  return ref && hub?.activeTopic?.key === scopedThreadKey(ref) ? hub.activeTopic.children : null;
}

export function hubTopicTasksById(
  hub: ContextType<typeof CoordinatorHubContext>,
  ref: ScopedThreadRef | null,
) {
  return ref && hub?.activeTopic?.key === scopedThreadKey(ref)
    ? (hub.activeTopic.tasksById ?? null)
    : null;
}

export const CoordinatorWorkersContext = createContext<{
  readonly cards: readonly CoordinatorWorkerCardModel[];
  readonly operable: ReadonlySet<string>;
  readonly stop: (card: CoordinatorWorkerCardModel) => Promise<void>;
} | null>(null);

export function CoordinatorHubScope(props: {
  readonly children: ReactNode;
  readonly background: boolean;
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly activeTopic?: CoordinatorWorkerCardModel | undefined;
  readonly readOnly?: boolean;
  readonly openFile?:
    | ((ref: ScopedThreadRef, path: string, line?: number | null) => void)
    | undefined;
  readonly openWorker: (
    ref: ScopedThreadRef,
    delegatedFrom?: OrchestrationV2DelegatedFrom | null,
  ) => void;
  readonly workers: ContextType<typeof CoordinatorWorkersContext>;
}) {
  const environmentId = props.coordinatorRef?.environmentId;
  const threadId = props.coordinatorRef?.threadId;
  const coordinatorRef = environmentId && threadId ? { environmentId, threadId } : null;
  const topic = props.activeTopic;
  const navigation = {
    coordinatorRef,
    activeTopic:
      topic?.threadRef && topic.topicTasks?.length
        ? {
            key: scopedThreadKey(topic.threadRef),
            children: delegatedThreads(topic.threadRef, topic.topicTasks),
            tasksById: delegatedTasksById(topic.threadRef, topic.topicTasks),
          }
        : null,
    readOnly: props.readOnly === true,
    openWorker: props.openWorker,
    openFile: props.openFile,
  };
  return (
    <CoordinatorHubContext value={navigation}>
      <CoordinatorWorkersContext value={props.workers}>
        <HiddenThreadContext value={props.background}>{props.children}</HiddenThreadContext>
      </CoordinatorWorkersContext>
    </CoordinatorHubContext>
  );
}
