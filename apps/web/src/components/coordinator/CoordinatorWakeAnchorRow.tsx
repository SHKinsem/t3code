import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { CheckIcon, XIcon } from "lucide-react";
import { Fragment, type ContextType } from "react";
import { cn } from "~/lib/utils";
import { useQuietThreadShellSelector, useThreadOutline } from "~/state/entities";
import type { Delegation } from "../chat/DelegatedThreadPill";
import {
  type CoordinatorHubContext,
  hubTopicChildren,
  hubTopicTasksById,
} from "./CoordinatorHubContext";
import { CoordinatorThreadPill } from "./CoordinatorThreadPill";
import {
  groupMixedCoordinatorWakeTargets,
  resolveCoordinatorWakeKind,
  resolveCoordinatorWakeTargets,
  wakeFallbackRunStatus,
  type CoordinatorWakeKind,
  type CoordinatorWakeNotificationItem,
  type CoordinatorWakeTarget,
} from "./coordinatorWakeAnchor.logic";

const selectShellTitle = (shell: EnvironmentThreadShell | null) => shell?.title.trim() || null;

const WAKE_STATUS_LABELS: Record<CoordinatorWakeKind, string | Msg> = {
  completed: msg({ context: "coordinator wake anchor status" })`Completed`,
  failed: msg({ context: "coordinator wake anchor status" })`Failed`,
  stopped: msg({ context: "coordinator wake anchor status" })`Stopped`,
  needs_input: msg({ context: "coordinator wake anchor status" })`Waiting for input`,
  needs_approval: msg({ context: "coordinator wake anchor status" })`Waiting for approval`,
  updated: msg({ context: "coordinator wake anchor status" })`Updated`,
  mixed: msg({ context: "coordinator wake anchor status" })`Mixed results`,
};

const WAKE_ARIA_LABELS: Record<CoordinatorWakeKind, (title: string) => string | Msg> = {
  completed: (title) => msg`Woken by ${{ title }}: completed`,
  failed: (title) => msg`Woken by ${{ title }}: failed`,
  stopped: (title) => msg`Woken by ${{ title }}: stopped`,
  needs_input: (title) => msg`Woken by ${{ title }}: waiting for input`,
  needs_approval: (title) => msg`Woken by ${{ title }}: waiting for approval`,
  updated: (title) => msg`Woken by ${{ title }}: updated`,
  mixed: (title) => msg`Woken by ${{ title }}: mixed results`,
};

export function CoordinatorWakeAnchorRow(props: {
  readonly item: CoordinatorWakeNotificationItem;
  readonly parentRef: ScopedThreadRef;
  readonly hub: NonNullable<ContextType<typeof CoordinatorHubContext>>;
  readonly delegation: Delegation | undefined;
}) {
  const { item, parentRef, hub, delegation } = props;
  const outline = useThreadOutline(delegation?.byTaskId === undefined ? parentRef : null);
  const targets = resolveCoordinatorWakeTargets({
    item,
    parentRef,
    byChild: delegation?.byChild,
    byTaskId: delegation?.byTaskId,
    topicChildren: hubTopicChildren(hub, parentRef),
    topicTasksById: hubTopicTasksById(hub, parentRef),
    subagents: outline?.projection.subagents ?? null,
  });
  if (targets.length === 0) return null;
  return (
    <CoordinatorWakeAnchorView
      kind={resolveCoordinatorWakeKind(item, targets)}
      targets={targets}
      openWorker={hub.openWorker}
      delegation={delegation}
    />
  );
}

function WakeOutcomeIcon({ kind }: { readonly kind: CoordinatorWakeKind }) {
  if (kind === "completed") {
    return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />;
  }
  if (kind === "failed") {
    return <XIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
  }
  return null;
}

function WakeTargetGroup(props: {
  readonly kind: CoordinatorWakeKind;
  readonly targets: ReadonlyArray<CoordinatorWakeTarget>;
  readonly defaultTitle: string;
  readonly statusLabel: string;
  readonly openWorker: NonNullable<ContextType<typeof CoordinatorHubContext>>["openWorker"];
  readonly delegation: Delegation | undefined;
}) {
  const { kind, targets, defaultTitle, statusLabel, openWorker, delegation } = props;
  const groupFallbackRunStatus = wakeFallbackRunStatus(kind);
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <WakeOutcomeIcon kind={kind} />
      {targets.map((target) => {
        const fallbackRunStatus =
          groupFallbackRunStatus ??
          (target.wakeKind === undefined ? undefined : wakeFallbackRunStatus(target.wakeKind));
        return (
          <CoordinatorThreadPill
            key={scopedThreadKey(target.ref)}
            threadRef={target.ref}
            title={target.fallbackTitle || defaultTitle}
            {...(target.task === undefined ? {} : { task: target.task })}
            {...(target.icon === undefined ? {} : { icon: target.icon })}
            {...(fallbackRunStatus === undefined ? {} : { runStatus: fallbackRunStatus })}
            {...(target.environmentLabel === undefined
              ? {}
              : { environmentLabel: target.environmentLabel })}
            openWorker={openWorker}
            {...(delegation === undefined ? {} : { delegation })}
          />
        );
      })}
      <span
        className={cn(
          "shrink-0 whitespace-nowrap",
          kind === "failed" && "text-destructive",
          (kind === "needs_input" || kind === "needs_approval") && "text-warning",
        )}
      >
        {statusLabel}
      </span>
    </span>
  );
}

function CoordinatorWakeAnchorView(props: {
  readonly kind: CoordinatorWakeKind;
  readonly targets: ReadonlyArray<CoordinatorWakeTarget>;
  readonly openWorker: NonNullable<ContextType<typeof CoordinatorHubContext>>["openWorker"];
  readonly delegation: Delegation | undefined;
}) {
  const { kind, targets, openWorker, delegation } = props;
  const gt = useGT();
  const m = useMessages();
  const singleTargetRef = targets.length === 1 ? (targets[0]?.ref ?? null) : null;
  const singleShellTitle = useQuietThreadShellSelector(singleTargetRef, selectShellTitle);
  const defaultTitle = gt`Subagent`;
  const statusLabel = m(WAKE_STATUS_LABELS[kind]);
  const mixedGroups = kind === "mixed" ? groupMixedCoordinatorWakeTargets(targets) : null;
  const ariaTitle =
    targets.length === 1
      ? formatSubagentDisplayTitle(singleShellTitle || targets[0]!.fallbackTitle || defaultTitle)
      : targets
          .map((target) => formatSubagentDisplayTitle(target.fallbackTitle || defaultTitle))
          .join(", ");
  const ariaLabel = m(WAKE_ARIA_LABELS[kind](ariaTitle));
  return (
    <div
      role="note"
      data-coordinator-wake-anchor=""
      data-wake-kind={kind}
      aria-label={ariaLabel}
      aria-description={statusLabel}
      className="flex min-h-6 flex-wrap items-center gap-1.5 py-0.5 text-xs text-muted-foreground"
    >
      {mixedGroups ? (
        mixedGroups.map((group, index) => (
          <Fragment key={group.kind}>
            {index > 0 ? (
              <span aria-hidden="true" className="text-muted-foreground/60">
                ·
              </span>
            ) : null}
            <WakeTargetGroup
              kind={group.kind}
              targets={group.targets}
              defaultTitle={defaultTitle}
              statusLabel={m(WAKE_STATUS_LABELS[group.kind])}
              openWorker={openWorker}
              delegation={delegation}
            />
          </Fragment>
        ))
      ) : (
        <WakeTargetGroup
          kind={kind}
          targets={targets}
          defaultTitle={defaultTitle}
          statusLabel={statusLabel}
          openWorker={openWorker}
          delegation={delegation}
        />
      )}
    </div>
  );
}
