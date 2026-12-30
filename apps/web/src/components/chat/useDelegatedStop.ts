import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import type { MouseEvent } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import type { Delegation } from "./DelegatedThreadPill";

export function useDelegatedStop(
  ref: ScopedThreadRef,
  task: OrchestrationV2Subagent | undefined,
  delegation: Delegation | undefined,
) {
  const gt = useGT();
  // subagent.stop only accepts local children. A read-only peer link can only
  // be stopped through the parent, which also interrupts its other work.
  const canStopRemote = useEnvironmentScope(
    task?.remoteChild?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const connected = useConnectedEnvironmentIds().includes(ref.environmentId);
  const stopsAll = !!task?.remoteChild && !(canStopRemote && connected);
  const stopTask = delegation?.stop;
  if (!task || !delegation || !stopTask || !isOrchestrationV2WorkActive(task.status)) return null;
  const stop = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!task.remoteChild) {
      await stopTask(delegation.parent, task.id);
    } else if (!stopsAll) {
      await stopTask(ref);
    } else if (
      await requestConfirmDialog(
        gt`This connection cannot stop just this worker. Stop the parent thread and all its tasks?`,
        { variant: "destructive" },
        event.currentTarget.ownerDocument.defaultView ?? window,
      )
    ) {
      await stopTask(delegation.parent);
    }
  };
  return { stop, stopsAll };
}
