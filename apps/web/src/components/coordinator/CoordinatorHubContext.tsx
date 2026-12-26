import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext, type ContextType, type ReactNode } from "react";
import { HiddenThreadContext } from "../chat/backgroundThread";
import type { CoordinatorWorkerCardModel } from "./coordinatorHub.logic";

export const CoordinatorHubContext = createContext<{
  readonly openWorker: (ref: ScopedThreadRef) => void;
} | null>(null);

export const CoordinatorWorkersContext = createContext<{
  readonly cards: ReadonlyMap<string, CoordinatorWorkerCardModel>;
  readonly operable: ReadonlySet<string>;
  readonly stop: (card: CoordinatorWorkerCardModel) => Promise<void>;
} | null>(null);

export function CoordinatorHubScope(props: {
  readonly children: ReactNode;
  readonly background: boolean;
  readonly openWorker: (ref: ScopedThreadRef) => void;
  readonly workers: ContextType<typeof CoordinatorWorkersContext>;
}) {
  return (
    <CoordinatorHubContext value={{ openWorker: props.openWorker }}>
      <CoordinatorWorkersContext value={props.workers}>
        <HiddenThreadContext value={props.background}>{props.children}</HiddenThreadContext>
      </CoordinatorWorkersContext>
    </CoordinatorHubContext>
  );
}
