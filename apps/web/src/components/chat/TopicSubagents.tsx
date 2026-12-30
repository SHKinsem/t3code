import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isOrchestrationV2WorkActive, topicReviewHead } from "@t3tools/contracts/orchestrationV2";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { topicReview, type TopicTask } from "@t3tools/client-runtime/state/thread-subagents";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, GitForkIcon } from "lucide-react";
import { use, useState } from "react";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "~/state/vcs";
import { textDirection } from "~/textDirection";
import { CoordinatorHubContext } from "../coordinator/CoordinatorHubContext";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

const NO_WORKTREE = Atom.make(null);

export function TopicSubagents({
  tasks,
  topic,
  cwd: shellCwd,
}: {
  readonly tasks: readonly TopicTask[];
  readonly topic: ScopedThreadRef;
  readonly cwd: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const hub = use(CoordinatorHubContext);
  const gt = useGT();
  const m = useMessages();
  const latest = tasks.find((task) => task.assignment?.review);
  const canReadFiles = useEnvironmentScope(topic.environmentId, AuthFilesystemReadScope);
  // Settled children can be absent from the shell list until opened. Their topic
  // projection is already subscribed. Linked topics always use the owner's evidence.
  const direct = latest && !("reviewHead" in latest) && canReadFiles;
  const worktree = useAtomValue(
    direct && !shellCwd ? environmentThreadDetails.worktreePathAtom(topic) : NO_WORKTREE,
  );
  const cwd = shellCwd ?? worktree;
  const status = useAtomValue(
    direct && cwd
      ? chatGitStatusAtom(
          vcsEnvironment.status({
            environmentId: topic.environmentId,
            input: { cwd },
          }),
        )
      : NO_CHAT_GIT_STATUS_ATOM,
  );
  if (!tasks.length) return null;
  const running = tasks.filter((task) => isOrchestrationV2WorkActive(task.status)).length;
  const head = topicReviewHead(status);
  const review = latest && topicReview(latest, head, m);
  const count = tasks.length;
  return (
    <div className="relative z-10 min-w-0 text-2xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-muted-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset"
        >
          <GitForkIcon aria-hidden className="size-3" />
          {gt`Subtasks (${{ count }})`}
          {running ? <span className="text-info">{gt`${{ running }} running`}</span> : null}
          <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
        </button>
        {review && !expanded ? <ReviewBadge review={review} /> : null}
      </div>
      {expanded ? (
        <ul className="mt-1 max-h-64 divide-y divide-border/60 overflow-y-auto border-l border-border pl-2">
          {tasks.map((task) => {
            const ref = task.remoteChild
              ? scopeThreadRef(task.remoteChild.environmentId, task.remoteChild.threadId)
              : task.childThreadId && scopeThreadRef(topic.environmentId, task.childThreadId);
            const title = task.title || task.prompt;
            const result = topicReview(task, head, m);
            return (
              <li key={task.id} className="min-w-0 py-1.5">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
                    dir={textDirection(title)}
                    disabled={!ref || !hub}
                    onClick={() => ref && hub?.openWorker(ref)}
                  >
                    {title}
                  </button>
                  {result ? (
                    <ReviewBadge review={result} />
                  ) : (
                    <span className="max-w-[65%] truncate text-muted-foreground">
                      {threadRelationshipStatusLabel(task.status, m)}
                    </span>
                  )}
                </div>
                {result ? <ReviewReport review={result} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

type Review = NonNullable<ReturnType<typeof topicReview>>;

function ReviewBadge({ review }: { readonly review: Review }) {
  return (
    <SharedTooltipTrigger
      label={review.detail}
      side="top"
      render={
        <span
          className={cn(
            "max-w-full truncate rounded-full px-2 py-1 tabular-nums",
            review.state === "passed"
              ? "bg-success/10 text-success-foreground"
              : review.state === "blocked"
                ? "bg-destructive/10 text-destructive"
                : "bg-muted text-muted-foreground",
          )}
        >
          {review.summary}
        </span>
      }
    />
  );
}

export function ReviewReport({ review }: { readonly review: Review }) {
  if (!review.original) return null;
  return (
    <details className="mt-1 text-2xs text-muted-foreground">
      <summary className="cursor-pointer hover:text-foreground">
        <T>Original review</T> · {review.model}
      </summary>
      <code className="block select-text break-all py-1">{review.sha}</code>
      <pre
        dir="auto"
        className="select-text font-sans whitespace-pre-wrap break-words text-foreground"
      >
        {review.original}
      </pre>
    </details>
  );
}
