import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { t3ToolResultIndicatesFailure } from "@t3tools/client-runtime/t3ToolSummary";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";
import { useGT, T } from "gt-react";
import { CloudIcon, ClockIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { tickTextContent } from "~/lib/tickTextContent";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useThreadTitle } from "~/state/threadTitles";
import { Button } from "../ui/button";

type ToolCall = Extract<ThreadStructure["turnItems"][number], { type: "dynamic_tool" }>;

function fields(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function active(call: ToolCall) {
  return call.status === "running" || call.status === "waiting" || call.status === "pending";
}

// Link management stays on the host. PeerForwarding never wakes machines for capability probes.
const LOCAL_OR_PASSIVE_TOOLS = new Set([
  "orchestrator_capabilities",
  "t3_environment_read",
  "t3_environment_links",
  "t3_environment_link",
  "t3_environment_unlink",
]);

export function remoteThreadActivity(
  items: ThreadStructure["turnItems"],
  runId: RunId,
  host: EnvironmentId,
) {
  const peers = new Map<EnvironmentId, ToolCall[]>();
  const waits: Array<{ call: ToolCall; thread: ScopedThreadRef }> = [];
  for (const item of items) {
    if (item.runId !== runId || item.type !== "dynamic_tool") continue;
    const tool = resolveT3McpToolId(item.toolName);
    if (!tool || LOCAL_OR_PASSIVE_TOOLS.has(tool)) continue;
    const input = fields(item.input);
    const args = fields(input?.args) ?? input;
    const target = tool === "delegate_task" ? fields(args?.target) : null;
    const env = args?.environmentId ?? target?.environmentId;
    const environmentId =
      typeof env === "string" && env.trim() ? EnvironmentId.make(env.trim()) : host;
    if (
      tool === "t3_thread_wait" &&
      active(item) &&
      typeof args?.threadId === "string" &&
      args.threadId.trim()
    ) {
      waits.push({
        call: item,
        thread: { environmentId, threadId: ThreadId.make(args.threadId.trim()) },
      });
    }
    if (environmentId === host || item.status === "cancelled" || item.status === "interrupted")
      continue;
    const calls = peers.get(environmentId);
    if (calls) calls.push(item);
    else peers.set(environmentId, [item]);
  }
  return { peers, waits };
}

function WaitingThread({
  call,
  thread,
  host,
}: {
  call: ToolCall;
  thread: ScopedThreadRef;
  host: EnvironmentId;
}) {
  const gt = useGT();
  const title = useThreadTitle(thread, host) ?? thread.threadId;
  const start = DateTime.toEpochMillis(call.startedAt ?? call.updatedAt);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <ClockIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{gt`Waiting for thread “${{ title }}”`}</span>
      <span
        className="shrink-0 tabular-nums"
        ref={tickTextContent((now) => {
          const seconds = Math.max(0, Math.floor((now - start) / 1000));
          const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
          return gt`Waited ${{ elapsed }}`;
        }, true)}
      />
    </div>
  );
}

type RetryWake = (environmentId: EnvironmentId) => void;

// The peer returns a textual MCP error, including when the provider marks the tool completed.
function wakeFailure(output: unknown, depth = 0): "unconfigured" | "timeout" | "failed" | null {
  if (depth > 4) return null;
  if (typeof output === "string") {
    const error = output.slice(0, 4096);
    if (/No wake command is configured for/i.test(error)) return "unconfigured";
    if (
      /wake command timed out|did not become reachable within .* after running the wake command/i.test(
        error,
      )
    )
      return "timeout";
    if (
      /Failed to run wake command|Wake command for .* exited with code|Wake attempt for .* was interrupted/i.test(
        error,
      )
    )
      return "failed";
    return null;
  }
  if (Array.isArray(output)) return wakeFailure(output[0], depth + 1);
  const record = fields(output);
  return record
    ? wakeFailure(
        record.error ?? record.message ?? record.content ?? record.text ?? record.structuredContent,
        depth + 1,
      )
    : null;
}

export function PeerActivity({
  link,
  environmentId,
  calls,
  onRetry,
}: {
  link?: Pick<PeerLinkSummary, "status" | "hasWakeCommand" | "label"> | undefined;
  environmentId: EnvironmentId;
  calls: ToolCall[];
  onRetry: RetryWake | null;
}) {
  const gt = useGT();
  const running = calls.filter(active);
  const [observed, setObserved] = useState<{ id: string; name: string } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const latest = running.at(-1) ?? calls.at(-1);
  if (!latest || dismissed === latest.id) return null;
  const waiting = active(latest);
  const count = running.length;
  const observedHere = observed?.id === latest.id;
  if (waiting && link?.status === "unreachable" && link.hasWakeCommand && !observedHere) {
    setObserved({ id: latest.id, name: link.label });
  }
  const name = link?.label ?? (observedHere ? observed.name : environmentId);
  const failed = waiting || latest.outputOmitted ? null : wakeFailure(latest.output);
  const ready =
    observedHere &&
    (link?.status === "reachable" ||
      (latest.status === "completed" &&
        !latest.outputOmitted &&
        !failed &&
        !t3ToolResultIndicatesFailure(latest.output)));
  if (!failed && !ready && !(waiting && observedHere)) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2">
      <CloudIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 wrap-anywhere">
        {ready
          ? gt`Reconnected to ${{ name }}`
          : failed === "unconfigured"
            ? gt`Automatic wake is not configured for ${{ name }}. Check the environment settings.`
            : failed === "timeout"
              ? gt`Timed out waiting for ${{ name }} to wake. Check the connection and try again.`
              : failed
                ? gt`Could not connect to ${{ name }}. Check the wake settings and try again.`
                : count > 1
                  ? gt`Waiting for ${{ name }} to wake. ${{ count }} requests share one wake attempt.`
                  : gt`Waiting for ${{ name }} to wake. Your request will continue when it connects.`}
      </span>
      {failed && failed !== "unconfigured" && onRetry ? (
        <Button size="xs" variant="outline" onClick={() => onRetry(environmentId)}>
          <T>Draft wake retry</T>
        </Button>
      ) : null}
      <Button
        size="icon-micro"
        variant="ghost"
        aria-label={gt`Dismiss notice`}
        onClick={() => setDismissed(latest.id)}
      >
        <XIcon aria-hidden />
      </Button>
    </div>
  );
}

export function RemoteThreadActivity({
  hideWaits,
  items,
  host,
  runId,
  onRetry,
}: {
  hideWaits?: boolean;
  items: ThreadStructure["turnItems"];
  host: EnvironmentId;
  runId: RunId;
  onRetry: RetryWake | null;
}) {
  const { peers, waits: pending } = remoteThreadActivity(items, runId, host);
  const waits = hideWaits ? [] : pending;
  const permitted = useEnvironmentScope(host, AuthAccessReadScope);
  // This read only probes reachability. The explicit MCP operation owns wake and replay.
  const links = useEnvironmentQuery(
    permitted && Array.from(peers.values()).some((calls) => calls.some(active))
      ? peerLinkEnvironment.list({ environmentId: host, input: {} })
      : null,
  );
  if (!peers.size && !waits.length) return null;
  return (
    <div className="mx-auto max-h-28 w-full max-w-(--chat-content-max-width) shrink-0 space-y-1 overflow-y-auto px-4 text-xs text-muted-foreground [&:not(:empty)]:py-1.5">
      {Array.from(peers, ([environmentId, calls]) => (
        <PeerActivity
          key={environmentId}
          link={links.data?.links.find((peer) => peer.environmentId === environmentId)}
          environmentId={environmentId}
          calls={calls}
          onRetry={onRetry}
        />
      ))}
      {waits.map(({ call, thread }) => (
        <WaitingThread key={call.id} call={call} thread={thread} host={host} />
      ))}
    </div>
  );
}
