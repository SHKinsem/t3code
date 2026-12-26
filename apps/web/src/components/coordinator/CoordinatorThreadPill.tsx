import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  formatSubagentDisplayTitle,
  subagentDetailPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { normalizeSubagentStatus } from "@t3tools/client-runtime/state/thread-subagents";
import type {
  DelegatedTaskIcon,
  OrchestrationV2RunStatus,
  OrchestrationV2Subagent,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { delegatedTaskIcon } from "@t3tools/shared/delegatedTaskIcon";
import { formatModelSlugName, getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { formatHostedThreadLink } from "@t3tools/shared/threadLinks";
import { T, useGT, useMessages } from "gt-react";
import { PanelRightIcon, ServerIcon, SquareIcon } from "lucide-react";
import { use, useState, type MouseEvent } from "react";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentLabel } from "~/state/environments";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { AgentElapsed } from "../chat/AgentElapsed";
import { toSubagentElapsedInput } from "../chat/threadSubagentsPanel.logic";
import { subagentStatusVisual } from "../chat/V2LifecycleRow.logic";
import { Button } from "../ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { CoordinatorWorkersContext } from "./CoordinatorHubContext";
import { resolveShellAttention } from "./coordinatorHub.logic";
import { WorkerIcon } from "./WorkerIcon";

export function CoordinatorThreadPill(props: {
  threadRef: ScopedThreadRef;
  title: string;
  openWorker: (ref: ScopedThreadRef) => void;
  task?: OrchestrationV2Subagent;
  runStatus?: OrchestrationV2RunStatus | null | undefined;
  icon?: DelegatedTaskIcon | undefined;
  environmentLabel?: string | undefined;
  stop?: ((event: MouseEvent<HTMLButtonElement>) => Promise<void>) | undefined;
  stopping?: boolean;
  stopsAll?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const workers = use(CoordinatorWorkersContext);
  const ref = props.threadRef;
  const card = workers?.cards.get(scopedThreadKey(ref));
  const shell = useQuietThreadShell(ref);
  const environment = useEnvironmentLabel(ref.environmentId);
  const task = props.task ?? card?.subagent;
  const title = formatSubagentDisplayTitle(shell?.title.trim() || card?.title || props.title);
  const icon = props.icon ?? delegatedTaskIcon(task ?? shell?.delegatedFrom ?? shell?.lineage);
  const status = normalizeSubagentStatus(
    card?.status ?? task?.status ?? shell?.latestRun?.status ?? props.runStatus,
  );
  const request = card?.attentionKind ?? resolveShellAttention(shell);
  const offline = card?.remoteConnectionState === "offline";
  const visual = subagentStatusVisual(status);
  const description = offline
    ? gt`Offline`
    : request === "approval"
      ? gt`Needs approval`
      : request
        ? gt`Needs input`
        : m(visual.label);
  const dot = offline ? "bg-muted-foreground" : request ? "bg-warning" : visual.dotClass;
  const selection = shell?.modelSelection ?? task?.modelSelection;
  const model = task?.executedModel ?? selection?.model ?? card?.modelSlug ?? task?.model;
  const effort =
    getModelSelectionStringOptionValue(selection, "reasoningEffort") ??
    getModelSelectionStringOptionValue(selection, "effort") ??
    getModelSelectionStringOptionValue(selection, "thinkingLevel");
  const summary =
    card?.summary ??
    (task && subagentDetailPreview(task)) ??
    (shell?.source.latestVisibleMessage?.role === "assistant"
      ? shell.source.latestVisibleMessage.text
      : null);
  const timing =
    task && task.status === status
      ? toSubagentElapsedInput(task)
      : {
          status,
          startedAt: card?.startedAt ?? shell?.latestRun?.startedAt ?? null,
          completedAt: card?.completedAt ?? shell?.latestRun?.completedAt ?? null,
        };
  const stop =
    (props.task?.status === "running" ? props.stop : undefined) ??
    (card && workers?.operable.has(ref.environmentId) && !offline
      ? () => workers.stop(card)
      : undefined);
  const inspect = () => {
    setOpen(false);
    props.openWorker(ref);
  };
  return (
    <PreviewCard open={open} onOpenChange={setOpen}>
      <PreviewCardTrigger
        delay={260}
        closeDelay={220}
        render={
          <ContextChip
            kind="thread"
            render={<button type="button" onClick={inspect} />}
            aria-label={gt`Open ${{ title }}`}
            aria-description={description}
            data-markdown-copy={formatHostedThreadLink(ref, title, configuredHostedAppUrl())}
            className="min-w-0 max-w-[min(100%,16rem)] gap-1.5 rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 align-middle text-xs whitespace-nowrap text-foreground hover:bg-muted"
          >
            <WorkerIcon icon={icon} />
            <ContextChipLabel className="truncate" dir={textDirection(title)}>
              {title}
            </ContextChipLabel>
            <span
              aria-hidden
              data-thread-status={status}
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                dot,
                !offline && !request && status === "running" && "motion-safe:animate-status-pulse",
              )}
            />
          </ContextChip>
        }
      />
      <PreviewCardPopup variant="glass" align="center">
        <div className="flex max-h-(--available-height) w-80 max-w-(--available-width) flex-col gap-2 overflow-y-auto p-3 text-xs wrap-anywhere">
          <div className="flex items-start gap-2 font-medium">
            <WorkerIcon icon={icon} />
            <span dir={textDirection(title)}>{title}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span aria-hidden className={cn("size-1.5 rounded-full", dot)} />
            {description}
            <AgentElapsed agent={timing} compact />
          </div>
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <ServerIcon aria-hidden className="size-3 shrink-0" />
            {environment ??
              card?.remoteEnvironmentLabel ??
              task?.remoteChild?.label ??
              props.environmentLabel ??
              ref.environmentId}
          </div>
          {model && <div>{[formatModelSlugName(model), effort].filter(Boolean).join(" · ")}</div>}
          {summary && (
            <div className="line-clamp-3 text-muted-foreground" dir="auto">
              {summary}
            </div>
          )}
          <div className="flex items-center justify-between border-t border-border/60 pt-2">
            <Button size="micro" variant="outline" onClick={inspect}>
              <PanelRightIcon aria-hidden />
              <T>View in right panel</T>
            </Button>
            {status === "running" && stop && (
              <Button
                size="micro"
                variant="ghost-destructive"
                disabled={props.stopping}
                onClick={stop}
              >
                <SquareIcon aria-hidden fill="currentColor" />
                {props.stopsAll && stop === props.stop ? gt`Stop all` : gt`Stop`}
              </Button>
            )}
          </div>
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
