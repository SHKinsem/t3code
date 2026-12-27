import type { ScopedThreadRef, OrchestrationV2DelegatedFrom } from "@t3tools/contracts";
import { createContext, type ContextType, type ReactNode } from "react";
import { HiddenThreadContext } from "../chat/backgroundThread";
import type { CoordinatorWorkerCardModel } from "./coordinatorHub.logic";

export const CoordinatorHubContext = createContext<{
  readonly coordinatorRef: ScopedThreadRef | null;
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

export const CoordinatorWorkersContext = createContext<{
  readonly cards: readonly CoordinatorWorkerCardModel[];
  readonly operable: ReadonlySet<string>;
  readonly stop: (card: CoordinatorWorkerCardModel) => Promise<void>;
} | null>(null);

export function CoordinatorHubScope(props: {
  readonly children: ReactNode;
  readonly background: boolean;
  readonly coordinatorRef: ScopedThreadRef | null;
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
  const navigation = {
    coordinatorRef,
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
