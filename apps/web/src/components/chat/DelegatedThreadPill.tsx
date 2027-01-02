import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { CoordinatorHubContext } from "../coordinator/CoordinatorHubContext";
import { CoordinatorThreadPill } from "../coordinator/CoordinatorThreadPill";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { formatHostedThreadLink } from "@t3tools/shared/threadLinks";
import { useGT, useMessages } from "gt-react";
import { MessagesSquareIcon, SquareIcon } from "lucide-react";
import { createContext, use, useState } from "react";
import { useDelegatedStop } from "./useDelegatedStop";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { cn } from "../../lib/utils";
import { useAssistantMessageText, useQuietThreadShell } from "../../state/entities";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { textDirection } from "../../textDirection";
import { ContextChip, ContextChipAction, ContextChipLabel } from "../ContextChip";
import { resolveShellAttention, type DelegatedThread } from "../coordinator/coordinatorHub.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { chatThreadLinkKeys, linkedChildKeys } from "./chatThreadLinks";
import type { TimelineRow, TimelineRowSharedState } from "./timelineRowContext";
import { toSubagentElapsedInput } from "./threadSubagentsPanel.logic";
import { subagentStatusVisual } from "./V2LifecycleRow.logic";

export interface Delegation {
  readonly byChild: ReadonlyMap<string, DelegatedThread>;
  readonly byTaskId?: ReadonlyMap<NodeId, DelegatedThread> | undefined;
  readonly parent: ScopedThreadRef;
  readonly projectId?: string | undefined;
  readonly inspect: ((ref: ScopedThreadRef) => void) | undefined;
  readonly open: TimelineRowSharedState["onOpenThread"];
  readonly stop: ((target: ScopedThreadRef, subagentId?: NodeId) => Promise<void>) | undefined;
}

export const DelegationContext = createContext<Delegation | undefined>(undefined);

interface DelegatedThreadPillProps {
  delegation: Delegation;
  child: DelegatedThread;
  label?: string | null;
}

export function DelegatedThreadPill(props: DelegatedThreadPillProps) {
  const hub = use(CoordinatorHubContext);
  const gt = useGT();
  if (!hub) return <ClassicDelegatedThreadPill {...props} />;
  const { ref, task } = props.child;
  return (
    <CoordinatorThreadPill
      threadRef={ref}
      title={task.title || task.remoteChild?.title || props.label || gt`Subagent`}
      task={task}
      openWorker={hub.openWorker}
      delegation={props.delegation}
    />
  );
}

function ClassicDelegatedThreadPill({ delegation, child, label }: DelegatedThreadPillProps) {
  const { ref, task } = child;
  const gt = useGT();
  const m = useMessages();
  const shell = useQuietThreadShell(ref);
  const title = formatSubagentDisplayTitle(
    shell?.title.trim() || label || task.title || task.remoteChild?.title || gt`Subagent`,
  );
  const remote = useLinkedThreadOpener(delegation.parent, task.remoteChild, title);
  const trigger = useSideThreadTrigger();
  const active = isOrchestrationV2WorkActive(task.status);
  const request = active ? resolveShellAttention(shell) : null;
  const visual = subagentStatusVisual(task.status);
  const status =
    request === "approval" ? gt`Needs approval` : request ? gt`Needs input` : m(visual.label);
  const [stopping, setStopping] = useState(false);
  const action = useDelegatedStop(ref, task, delegation);
  const stopLabel = action?.stopsAll ? gt`Stop all` : gt`Stop subagent ${{ threadTitle: title }}`;
  return (
    <ContextChip
      kind="thread"
      className="gap-0 rounded-md bg-muted/60 align-middle"
      data-markdown-copy={formatHostedThreadLink(ref, title, configuredHostedAppUrl())}
    >
      <SharedTooltipTrigger
        label={title}
        render={
          <button
            type="button"
            className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            aria-label={gt`Open ${{ title }}`}
            aria-description={status}
            {...trigger(
              (intent) => {
                if (delegation.inspect && (intent === "primary" || intent === "panel")) {
                  delegation.inspect(ref);
                } else if (remote) {
                  remote.open(delegation.inspect ? "main" : intent);
                } else {
                  delegation.open(ref.threadId, undefined, delegation.inspect ? "main" : intent);
                }
              },
              { panel: !!delegation.inspect || remote?.mode !== "direct" },
            )}
          >
            <MessagesSquareIcon aria-hidden />
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
            {task.remoteChild && (
              <span className="text-muted-foreground">{task.remoteChild.label}</span>
            )}
            <span
              className={cn(
                "flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground",
                request && "text-warning",
                task.status === "failed" && "text-destructive",
              )}
            >
              <span
                aria-hidden
                className={cn("size-1.5 rounded-full", request ? "bg-warning" : visual.dotClass)}
              />
              {status}
              {active && (
                <AgentElapsed
                  environmentId={ref.environmentId}
                  agent={toSubagentElapsedInput(task)}
                  compact
                />
              )}
            </span>
          </button>
        }
      />
      {action && (
        <SharedTooltipTrigger
          label={stopLabel}
          render={
            <ContextChipAction
              className="m-0 size-6 hover:text-destructive disabled:opacity-50"
              aria-label={stopLabel}
              disabled={stopping}
              onClick={(event) => {
                setStopping(true);
                void action.stop(event).finally(() => setStopping(false));
              }}
            >
              <SquareIcon aria-hidden fill="currentColor" />
            </ContextChipAction>
          }
        />
      )}
    </ContextChip>
  );
}

// Streamed text updates its own row, not the timeline. Read it only while there is a
// fallback to retire, so a partial Markdown destination never costs the user Stop.
export function DelegatedThreadFallback({
  delegation,
  childrenWithoutLinks,
  streaming,
}: {
  delegation: Delegation;
  childrenWithoutLinks: readonly DelegatedThread[];
  streaming: Extract<TimelineRow, { kind: "message" }> | undefined;
}) {
  const text = useAssistantMessageText(delegation.parent, streaming?.projectedItem?.item.id);
  const linked = linkedChildKeys(
    text ? chatThreadLinkKeys(text, delegation.parent.environmentId, undefined, true) : [],
    delegation,
  );
  const remaining = childrenWithoutLinks.filter((child) => !linked.has(scopedThreadKey(child.ref)));
  if (!remaining.length) return null;
  return (
    <div className="chat-content-lane flex flex-wrap gap-1 py-1 text-sm">
      {remaining.map((child) => (
        <DelegatedThreadPill key={child.task.id} delegation={delegation} child={child} />
      ))}
    </div>
  );
}
