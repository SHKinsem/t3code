import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  type DelegatedTaskIcon,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { Delegation } from "../chat/DelegatedThreadPill";
import { useDelegatedStop } from "../chat/useDelegatedStop";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  formatSubagentDisplayTitle,
  subagentDetailPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { normalizeSubagentStatus } from "@t3tools/client-runtime/state/thread-subagents";
import { delegatedTaskIcon } from "@t3tools/shared/delegatedTaskIcon";
import { formatModelSlugName, getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { formatHostedThreadLink } from "@t3tools/shared/threadLinks";
import { T, useGT, useMessages } from "gt-react";
import { PanelRightIcon, ServerIcon, SquareIcon } from "lucide-react";
import { use, useState } from "react";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentLabel } from "~/state/environments";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { AgentElapsed } from "../chat/AgentElapsed";
import { QuestionText } from "../chat/QuestionText";
import { toSubagentElapsedInput } from "../chat/threadSubagentsPanel.logic";
import { subagentStatusVisual } from "../chat/V2LifecycleRow.logic";
import { Button } from "../ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { CoordinatorWorkersContext } from "./CoordinatorHubContext";
import { resolveShellAttention } from "./coordinatorHub.logic";
import { WorkerIcon } from "./WorkerIcon";

interface CoordinatorThreadPillProps {
  threadRef: ScopedThreadRef;
  title: string;
  openWorker: (ref: ScopedThreadRef) => void;
  task?: OrchestrationV2Subagent;
  runStatus?: OrchestrationV2RunStatus | null | undefined;
  icon?: DelegatedTaskIcon | undefined;
  environmentLabel?: string | undefined;
  delegation?: Delegation;
  unreadable?: boolean | undefined;
  copyMarkdown?: string | undefined;
}

function usePillStatus(
  status: OrchestrationV2Subagent["status"],
  request: ReturnType<typeof resolveShellAttention>,
  offline = false,
) {
  const gt = useGT();
  const m = useMessages();
  const visual = subagentStatusVisual(status);
  const description = offline
    ? gt`Offline`
    : request === "approval"
      ? gt`Needs approval`
      : request
        ? gt`Needs input`
        : m(visual.label);
  const dot = offline ? "bg-muted-foreground" : request ? "bg-warning" : visual.dotClass;
  return { description, dot };
}

export function CoordinatorThreadPill(props: CoordinatorThreadPillProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const ref = props.threadRef;
  const shell = useQuietThreadShell(ref);
  const title = formatSubagentDisplayTitle(shell?.title.trim() || props.title);
  const icon =
    props.icon ?? delegatedTaskIcon(props.task ?? shell?.delegatedFrom ?? shell?.lineage);
  const status = normalizeSubagentStatus(
    props.task?.status ?? shell?.latestRun?.status ?? props.runStatus,
  );
  const request = resolveShellAttention(shell);
  const { description, dot } = usePillStatus(status, request);
  const warning = props.unreadable
    ? gt`On another machine, so this machine's agent can't read it. Remove it or switch back to send.`
    : null;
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
            aria-description={warning ?? description}
            {...(warning ? { state: "invalid" as const } : {})}
            data-markdown-copy={
              props.copyMarkdown ?? formatHostedThreadLink(ref, title, configuredHostedAppUrl())
            }
            className="min-w-0 max-w-[min(100%,16rem)] gap-1.5 rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 align-middle text-xs whitespace-nowrap text-foreground data-[state=invalid]:text-destructive hover:bg-muted"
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
                !request &&
                  isOrchestrationV2WorkActive(status) &&
                  "motion-safe:animate-status-pulse",
              )}
            />
          </ContextChip>
        }
      />
      {open && (
        <PreviewCardPopup variant="glass" align="center">
          <WorkerDetails
            {...props}
            title={title}
            icon={icon}
            shell={shell}
            status={status}
            warning={warning}
            inspect={inspect}
            stopping={stopping}
            onStop={(stop) => {
              setOpen(false);
              setStopping(true);
              void stop().finally(() => setStopping(false));
            }}
          />
        </PreviewCardPopup>
      )}
    </PreviewCard>
  );
}

function WorkerDetails(
  props: CoordinatorThreadPillProps & {
    shell: EnvironmentThreadShell | null;
    status: OrchestrationV2Subagent["status"];
    icon: DelegatedTaskIcon;
    warning: string | null;
    inspect: () => void;
    stopping: boolean;
    onStop: (action: () => Promise<void>) => void;
  },
) {
  const gt = useGT();
  const { threadRef: ref, shell, title, icon, inspect } = props;
  const workers = use(CoordinatorWorkersContext);
  const card = workers?.cards.find(
    ({ threadRef }) =>
      threadRef?.environmentId === ref.environmentId && threadRef.threadId === ref.threadId,
  );
  const environment = useEnvironmentLabel(ref.environmentId);
  const task = props.task ?? card?.subagent;
  const status = normalizeSubagentStatus(card?.status ?? props.status);
  const offline = card?.remoteConnectionState === "offline";
  const { description, dot } = usePillStatus(
    status,
    card?.attentionKind ?? resolveShellAttention(shell),
    offline,
  );
  const selection = shell?.modelSelection ?? task?.modelSelection;
  const model =
    shell?.modelSelection.model ??
    task?.executedModel ??
    selection?.model ??
    card?.modelSlug ??
    task?.model;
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
  const delegated = useDelegatedStop(ref, props.task, props.delegation);
  const stop =
    delegated?.stop ??
    (card && workers?.operable.has(ref.environmentId) && !offline
      ? () => workers.stop(card)
      : undefined);
  return (
    <div className="flex max-h-(--available-height) w-80 max-w-(--available-width) flex-col gap-2 overflow-y-auto p-3 text-xs wrap-anywhere">
      <div className="flex items-start gap-2 font-medium">
        <WorkerIcon icon={icon} />
        <span dir={textDirection(title)}>{title}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <span aria-hidden className={cn("size-1.5 rounded-full", dot)} />
        {description}
        <AgentElapsed environmentId={ref.environmentId} agent={timing} compact />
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
      {props.warning && <div className="text-warning">{props.warning}</div>}
      {summary && (
        <div className="line-clamp-3 text-muted-foreground" dir="auto">
          <QuestionText text={summary} threadRef={ref} />
        </div>
      )}
      <div className="flex items-center justify-between border-t border-border/60 pt-2">
        <Button size="micro" variant="outline" onClick={inspect}>
          <PanelRightIcon aria-hidden />
          <T>View in right panel</T>
        </Button>
        {isOrchestrationV2WorkActive(status) && stop && (
          <Button
            size="micro"
            variant="ghost-destructive"
            disabled={props.stopping}
            onClick={(event) => props.onStop(() => stop(event))}
          >
            <SquareIcon aria-hidden fill="currentColor" />
            {delegated?.stopsAll ? gt`Stop all` : gt`Stop`}
          </Button>
        )}
      </div>
    </div>
  );
}
