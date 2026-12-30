import type { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { use } from "react";
import { CoordinatorHubContext } from "./coordinator/CoordinatorHubContext";
import { CoordinatorThreadPill } from "./coordinator/CoordinatorThreadPill";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { useEnvironmentLabel } from "~/state/environments";
import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useProjectIconFallbacks } from "~/state/projects";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { readThreadShell, useProject } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";
import {
  bindAndOpenCoordinatorHub,
  resolveCoordinatorHubRouteFromState,
} from "./coordinator/coordinatorNavigation";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";
import { ThreadHoverCardPopup } from "./ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;

function shellStatus(shell: EnvironmentThreadShell | null) {
  return shell ? resolveThreadListStatus(shell) : null;
}

function threadDot(status: ReturnType<typeof shellStatus> | OrchestrationV2RunStatus) {
  switch (status) {
    case "approval":
    case "input":
    case "action":
      return "bg-warning";
    case "failed":
      return "bg-destructive";
    case "offline":
    case "reconnecting":
      return "bg-muted-foreground";
    case "preparing":
    case "working":
    case "waiting":
    case "running":
    case "starting":
    case "queued":
      return "bg-primary";
    default:
      return null;
  }
}

interface ThreadContextChipProps {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  unreadable?: boolean;
  messageEnvironmentId?: EnvironmentId;
  runStatus?: OrchestrationV2RunStatus | null;
  onInspect?: ((ref: ScopedThreadRef) => void) | undefined;
}

export function ThreadContextChip(props: ThreadContextChipProps) {
  const hub = use(CoordinatorHubContext);
  if (!hub) return <ClassicThreadContextChip {...props} />;
  const { environmentId, threadId, title } = props.record;
  return (
    <CoordinatorThreadPill
      threadRef={{ environmentId, threadId }}
      title={title}
      runStatus={props.runStatus}
      unreadable={props.unreadable}
      copyMarkdown={props.copyMarkdown}
      openWorker={hub.openWorker}
    />
  );
}

function ClassicThreadContextChip(props: ThreadContextChipProps) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const threadRef = { environmentId, threadId };
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const shellTitle = useAtomValue(shellAtom, selectShellTitle);
  const shellProjectId = useAtomValue(shellAtom, selectShellProjectId);
  const status = useAtomValue(shellAtom, shellStatus);
  const dot = props.messageEnvironmentId && threadDot(status ?? props.runStatus ?? null);
  const machine = useEnvironmentLabel(
    props.messageEnvironmentId && props.messageEnvironmentId !== environmentId
      ? environmentId
      : null,
  );
  const lookup = useEnvironmentQuery(
    shellTitle === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shellProjectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title = shellTitle || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const view = useOwnerWindow();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            {...(props.unreadable ? { state: "invalid" as const } : {})}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                onClick={(event) => {
                  if (
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  )
                    return;
                  const shell = readThreadShell(threadRef);
                  const hub = resolveCoordinatorHubRouteFromState({
                    threadRef,
                    threadShell: shell,
                  });
                  if (hub) {
                    event.preventDefault();
                    bindAndOpenCoordinatorHub(navigate, hub);
                    return;
                  }
                  if (props.onInspect) {
                    event.preventDefault();
                    props.onInspect(threadRef);
                    return;
                  }
                  if (shell?.lineage.sideChat !== true) return;
                  // A side chat opens as a tab beside its parent, not as its own page.
                  event.preventDefault();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      resolveThreadOpenRoute(threadRef, shell, view !== window),
                    ),
                  });
                }}
                draggable={false}
              />
            }
            aria-label={gt`Thread, ${{ title }}`}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            {project ? (
              <ProjectFavicon
                project={project}
                fallbackProjects={iconFallbacks}
                className="size-[1em] self-center"
              />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
            {machine && <span className="text-muted-foreground">{machine}</span>}
            {dot && (
              <span
                aria-hidden
                data-thread-status={status ?? props.runStatus}
                className={`size-1.5 shrink-0 rounded-full ${dot}`}
              />
            )}
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <ThreadChipHoverCard
          threadRef={threadRef}
          title={title}
          project={project}
          iconFallbacks={iconFallbacks}
          unreadable={props.unreadable === true}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
