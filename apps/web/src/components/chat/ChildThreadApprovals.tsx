import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import {
  type ChildThreadApproval,
  type ChildThreadUserInput,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  MessageCircleQuestionIcon,
  PinIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";
import { linkedThreadSurface } from "~/linkedThreadSurface";
import { useConnectLinkedEnvironment } from "~/state/linkedThreadView";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import {
  childThreadApprovalsAtom,
  childThreadUserInputsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ApprovalText } from "./ApprovalText";
import { ChildUserInputCard, type ChildPendingThreadSource } from "./ChildThreadUserInputs";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

const EMPTY_EXTRA_PENDING_THREADS: ReadonlyArray<ChildPendingThreadSource> = [];
const FALSE_PERMISSION_ATOM = Atom.make(false);
const NULL_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null);

function ChildApproval({
  entry,
  onInspectThread,
  onOpenThread,
}: {
  entry: ChildThreadApproval;
  onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  return (
    <section aria-label={gt`Approval from ${{ title: entry.title }}`} className="px-3 pb-3 text-xs">
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding || approval.responseCapability !== "live") return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            if (result._tag === "Failure") setResponding(false);
            return result;
          }}
        />
        {onInspectThread || onOpenThread ? (
          <Button
            size="micro"
            variant="ghost-muted"
            onClick={() =>
              onInspectThread
                ? onInspectThread(entry.thread)
                : onOpenThread?.(entry.thread.threadId, entry.thread.environmentId)
            }
          >
            <T>View thread</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

type ChildRequest = (ChildThreadApproval | ChildThreadUserInput) &
  Pick<ChildPendingThreadSource, "linked">;

function ConnectWorker({
  entry,
  linked,
}: {
  entry: ChildRequest;
  linked: NonNullable<ChildPendingThreadSource["linked"]>;
}) {
  const { state, connect } = useConnectLinkedEnvironment(
    null,
    linkedThreadSurface({
      ...entry.thread,
      title: entry.title,
      label: linked.label,
      viaEnvironmentId: linked.via,
    }),
  );
  return (
    <div className="flex items-center gap-2 px-3 pb-2 text-xs">
      <Button
        size="xs"
        variant="outline"
        disabled={state.phase === "connecting"}
        onClick={() => void connect({ stayOnPage: true })}
      >
        <T>Connect to respond</T>
      </Button>
      {state.phase === "unreachable" ? (
        <span role="alert">
          <T>Environment unavailable</T>
        </span>
      ) : null}
    </div>
  );
}

function pendingChildRequests(
  threadRef: ScopedThreadRef,
  extraPendingThreads: ReadonlyArray<ChildPendingThreadSource>,
) {
  return Atom.make((get) => {
    const entries = new Map<string, ChildRequest>();
    function add(entry: ChildRequest) {
      if ("userInput" in entry && entry.userInput.triageState === "awaiting_coordinator") return;
      const id = "approval" in entry ? entry.approval.requestId : entry.userInput.requestId;
      const key = JSON.stringify([entry.thread.environmentId, entry.thread.threadId, id]);
      if (!entries.has(key)) entries.set(key, entry);
    }
    for (const entry of get(childThreadApprovalsAtom(threadRef))) add(entry);
    for (const entry of get(childThreadUserInputsAtom(threadRef))) add(entry);
    for (const {
      thread,
      title,
      hasPendingApprovals,
      hasPendingUserInput,
      linked,
    } of extraPendingThreads) {
      if (!hasPendingApprovals && !hasPendingUserInput) continue;
      const pending = linked?.pending ?? get(environmentThreadDetails.pendingRequestsAtom(thread));
      if (!pending) continue;
      if (hasPendingApprovals) {
        for (const approval of pending.approvals)
          add({ thread, title, approval, ...(linked ? { linked } : {}) });
      }
      if (hasPendingUserInput) {
        for (const userInput of pending.userInputs)
          add({ thread, title, userInput, ...(linked ? { linked } : {}) });
      }
    }
    return [...entries];
  });
}

function ChildRequestRow({
  coordinator,
  entry,
  expanded,
  toggle,
  onInspectThread,
  onOpenThread,
}: {
  entry: ChildRequest;
  coordinator: ScopedThreadRef;
  expanded: boolean;
  toggle: () => void;
  onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const gt = useGT();
  const environment = useEnvironment(entry.thread.environmentId);
  const approval = "approval" in entry;
  const linkedQuestion = !approval ? entry.linked : undefined;
  const [proxyFailed, setProxyFailed] = useState(false);
  const proxyPermitted = useAtomValue(
    linkedQuestion !== undefined
      ? peerLinkEnvironment.answerPendingQuestion.permissionAtom(linkedQuestion.via)
      : FALSE_PERMISSION_ATOM,
  );
  const proxyHostConfig = useAtomValue(
    linkedQuestion !== undefined
      ? serverEnvironment.configValueAtom(linkedQuestion.via)
      : NULL_SERVER_CONFIG_ATOM,
  );
  const canProxyQuestion =
    linkedQuestion !== undefined &&
    proxyPermitted &&
    proxyHostConfig?.environment.capabilities.linkPendingQuestionProxy === true;
  const Icon = approval ? ShieldCheckIcon : MessageCircleQuestionIcon;
  const parent = approval ? undefined : entry.userInput.triageCoordinator;
  const sourceTitle =
    parent?.title && parent.threadId !== coordinator.threadId
      ? `${parent.title} · ${entry.title}`
      : entry.title;
  const inspect = onInspectThread
    ? () => onInspectThread(entry.thread)
    : onOpenThread
      ? () => onOpenThread(entry.thread.threadId, entry.thread.environmentId)
      : undefined;
  return (
    <div className="border-t border-border/60">
      <div className="relative flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-accent/50">
        {!approval ? (
          <button
            type="button"
            disabled={!inspect}
            onClick={inspect}
            aria-label={gt`Open ${{ title: sourceTitle }}`}
            className="relative z-10 inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-2 py-1 hover:bg-accent"
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{sourceTitle}</span>
            <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
          </button>
        ) : (
          <>
            <Icon aria-hidden className="size-3.5 shrink-0 text-warning" />
            {onInspectThread ? (
              <button
                type="button"
                aria-label={gt`Open ${{ title: entry.title }}`}
                className="relative z-10 min-w-0 cursor-pointer truncate font-medium hover:underline"
                onClick={() => onInspectThread(entry.thread)}
              >
                {entry.title}
              </button>
            ) : (
              <strong className="min-w-0 truncate font-medium">{entry.title}</strong>
            )}
          </>
        )}
        <button
          type="button"
          className="absolute inset-0 cursor-pointer"
          aria-label={entry.title}
          aria-expanded={expanded}
          onClick={toggle}
        />
        <span
          className={
            approval
              ? "shrink-0 rounded bg-warning/10 px-1.5 py-0.5 text-2xs text-warning-foreground"
              : "shrink-0 text-2xs text-muted-foreground"
          }
        >
          {approval ? (
            <T>Needs approval</T>
          ) : entry.userInput.triageState === "escalated_to_user" ? (
            gt`CO passed this to you`
          ) : entry.userInput.responseMode === "message" ? (
            <T>Optional reply</T>
          ) : (
            <T>Needs input</T>
          )}
        </span>
        <span className="ml-auto max-w-36 truncate text-2xs text-muted-foreground">
          {environment?.label ?? entry.linked?.label ?? entry.thread.environmentId}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={expanded ? "size-3.5 shrink-0 rotate-180" : "size-3.5 shrink-0"}
        />
      </div>
      <div hidden={!expanded}>
        {expanded && entry.linked && (approval || !canProxyQuestion || proxyFailed) ? (
          <ConnectWorker entry={entry} linked={entry.linked} />
        ) : null}
        {approval ? (
          <ChildApproval
            entry={entry}
            onInspectThread={onInspectThread}
            onOpenThread={onOpenThread}
          />
        ) : (
          <ChildUserInputCard
            entry={entry}
            active={expanded}
            linkedProxy={
              entry.linked
                ? {
                    viaEnvironmentId: entry.linked.via,
                    coordinatorThreadId: coordinator.threadId,
                    label: entry.linked.label,
                  }
                : undefined
            }
            onProxyError={() => setProxyFailed(true)}
          />
        )}
      </div>
    </div>
  );
}

export function ChildThreadRequests({
  threadRef,
  extraPendingThreads = EMPTY_EXTRA_PENDING_THREADS,
  onInspectThread,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef;
  extraPendingThreads?: ReadonlyArray<ChildPendingThreadSource> | undefined;
  onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const requests = useAtomValue(pendingChildRequests(threadRef, extraPendingThreads));
  const [expanded, setExpanded] = useState<string | null>();
  const [collapsed, setCollapsed] = useState(false);
  const gt = useGT();
  if (requests.length === 0) return null;
  const active =
    expanded === null
      ? null
      : requests.some(([key]) => key === expanded)
        ? expanded
        : requests.find(
            ([, entry]) =>
              "userInput" in entry && entry.userInput.triageState === "escalated_to_user",
          )?.[0];
  return (
    <div className="mx-auto w-full max-w-(--chat-content-max-width) shrink-0 px-3 py-1">
      <section className="max-h-[min(42dvh,26rem)] overflow-y-auto rounded-xl border border-warning/35 bg-card shadow-xs">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
          className="sticky top-0 z-10 flex w-full items-center gap-2 bg-card px-3 py-2 text-xs font-medium hover:bg-accent"
        >
          <PinIcon aria-hidden className="size-3.5 text-warning" />
          {gt`Needs your attention · ${{ count: requests.length }}`}
          <ChevronDownIcon
            aria-hidden
            className={collapsed ? "ml-auto size-3.5 -rotate-90" : "ml-auto size-3.5"}
          />
        </button>
        <div hidden={collapsed}>
          {requests.map(([key, entry]) => (
            <ChildRequestRow
              key={key}
              entry={entry}
              coordinator={threadRef}
              expanded={!collapsed && key === active}
              toggle={() => setExpanded(key === active ? null : key)}
              onInspectThread={onInspectThread}
              onOpenThread={onOpenThread}
            />
          ))}
        </div>
      </section>
    </div>
  );
}
