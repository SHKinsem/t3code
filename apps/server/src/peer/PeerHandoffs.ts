import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpThreadSendResult,
  type PeerChannelInput,
  type PeerChannelResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { peerProjectDenied as denied } from "../mcp/threadAccess.ts";
import { containsSensitiveToolOutput } from "../mcp/ToolOutputGuard.ts";
import { isCoordinatorThread } from "../orchestration-v2/CoordinatorRollover.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerActivity from "../orchestration-v2/PeerActivity.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

export { denied };

type Thread = OrchestrationV2ThreadProjection["thread"];
interface Subscription {
  coordinator: ThreadId;
  environment: EnvironmentId;
  target: ThreadId;
  cursor: number;
}

interface Pending {
  requestId: string;
  projectId: ProjectId;
  sender: ThreadId;
  target: ThreadId;
  environmentId: EnvironmentId | "";
  runId: RunId;
}

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Unable to track this peer handoff.",
  });
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const excerpt = (text: string) =>
  containsSensitiveToolOutput(text) ? "[sensitive content withheld]" : text.slice(0, 300);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const lifetime = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<string>();
  const watching = new Set<string>();

  const notice = Effect.fn("PeerHandoffs.notice")(function* (
    threadId: ThreadId,
    key: string,
    text: string,
    target: ThreadId,
    environmentId: EnvironmentId | "",
  ) {
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:peer:${key}`),
      messageId: MessageId.make(`message:peer:${key}`),
      threadId,
      text,
      notification: {
        source: { kind: "system" },
        threads: [{ threadId: target, ...(environmentId ? { environmentId } : {}) }],
        summary: text.slice(0, 120),
        outcome: "updated",
      },
      dispatchMode: { type: "queue_after_active" },
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const follow = Effect.fn("PeerHandoffs.follow")(function* (job: Pending, here: EnvironmentId) {
    const { sender, target, runId, environmentId, projectId } = job;
    const caller = yield* threads.getThreadShell(sender);
    if (
      caller &&
      caller.archivedAt === null &&
      caller.deletedAt === null &&
      caller.projectId === projectId
    ) {
      const wait = { threadId: target, runId, timeoutMs: 45000, untilDelegatedWorkSettled: true };
      const scope: McpInvocationScope = {
        environmentId: here,
        requestNamespace: `peer:${sender}`,
        issuedAt: 0,
        client: undefined,
        capabilities: new Set(["orchestration"]),
        thread: {
          threadId: sender,
          providerInstanceId: caller.providerInstanceId,
          providerSessionId: `peer:${runId}`,
        },
      };
      const result = environmentId
        ? yield* forwarding.waitForThread(scope, environmentId, wait).pipe(
            Effect.flatMap((r) =>
              Effect.gen(function* () {
                if (r.timedOut) return undefined;
                if (!r.resultRun || r.resultRun.runId === r.runId) return r;
                return (yield* links.resolve(environmentId)).capabilities.runScopedThreadWait
                  ? r.resultRun
                  : r;
              }),
            ),
          )
        : yield* threads.waitForThread({ ...wait, projectId }).pipe(
            Effect.map((r) => {
              const run = r.resultRun ?? r.run;
              return r.timedOut
                ? undefined
                : { status: run ? runOutcome(run) : ("idle" as const), runId: run?.id };
            }),
          );
      if (
        !result ||
        (result.status &&
          result.status !== "idle" &&
          !ThreadManagement.isTerminalRunStatus(result.status))
      )
        return false;
      const answerId = result.runId ?? runId;
      // A newer turn may already have started. Never quote its answer in this callback.
      const answer = environmentId
        ? yield* forwarding
            .readThread(scope, environmentId, {
              threadId: target,
              limit: 8,
              runLimit: 1,
              maxCharsPerItem: 2000,
            })
            .pipe(
              Effect.map(
                (page) =>
                  page.items.findLast(
                    (item) =>
                      item.runId === answerId &&
                      item.type === "assistant_message" &&
                      item.sourceThreadId === target,
                  )?.text,
              ),
              Effect.timeout("3 seconds"),
              Effect.orElseSucceed(() => undefined),
            )
        : yield* threads
            .getProjectThreadRecords({ threadId: target, projectId }, ["messages"], {
              messageRoles: ["assistant"],
              messageRunIds: [answerId],
            })
            .pipe(
              Effect.map((records) => records.messages.findLast((m) => !m.streaming)?.text),
              Effect.orElseSucceed(() => undefined),
            );
      const source = { threadId: target, ...(environmentId ? { environmentId } : {}) };
      const key = canonicalJsonDigest([sender, environmentId, target, runId]);
      yield* notice(
        sender,
        key,
        `Peer run ${answerId} ended (${result.status ?? "unknown"}). Read its result with t3_thread_read ${encode(source)}. No reply is required.${answer ? `\nPeer output: ${excerpt(answer)}` : ""}`,
        target,
        environmentId,
      );
    }
    return true;
  });

  const watch = (job: Pending, here: EnvironmentId) =>
    Effect.suspend(() => {
      if (watching.has(job.requestId)) return Effect.void;
      watching.add(job.requestId);
      return follow(job, here).pipe(
        Effect.catchIf(
          (error) =>
            error._tag === "ThreadManagementThreadNotFoundError" ||
            error._tag === "ThreadManagementThreadArchivedError" ||
            error._tag === "ThreadManagementRunNotFoundError" ||
            (error._tag === "PeerLinkError" && error.reason === "unknown_link") ||
            (error._tag === "OrchestratorMcpFailure" &&
              (error.code === "thread_not_found" ||
                error.code === "run_not_found" ||
                error.code === "capability_denied" ||
                error.code === "invalid_request")),
          () => Effect.succeed(true),
        ),
        Effect.repeat({ while: (done) => !done, schedule: Schedule.spaced("1 second") }),
        Effect.andThen(sql`UPDATE peer_rounds SET pending=0 WHERE request_id=${job.requestId}`),
        Effect.retry({ times: 3, schedule: Schedule.exponential("2 seconds") }),
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => watching.delete(job.requestId))),
        Effect.forkIn(lifetime),
        Effect.asVoid,
      );
    });

  const subscribe = Effect.fn("PeerHandoffs.subscribe")(function* (
    parent: Thread,
    environment: EnvironmentId,
    target: ThreadId,
  ) {
    if (
      !isCoordinatorThread(
        parent,
        (yield* settings.getSettings).providerInstances[parent.modelSelection.instanceId]
          ?.displayName,
      )
    )
      return;
    yield* sql`INSERT OR IGNORE INTO peer_subscriptions(coordinator,environment,target) VALUES(${parent.id},${environment},${target})`;
  });
  const updates = Effect.fn("PeerHandoffs.updates")(function* (
    scope: McpInvocationScope,
    thread: Thread,
    cursor: number,
  ) {
    const owner = thread.delegatedFrom;
    const source = scope.client?.senderThread;
    if (
      !scope.client?.linked ||
      !source ||
      !owner ||
      owner.environmentId !== source.environmentId ||
      owner.threadId !== source.threadId ||
      (thread.linkOrigin && thread.linkOrigin.sessionId !== scope.client.sessionId)
    )
      return yield* denied;
    const peerUpdates = yield* PeerActivity.activity(sql, thread.projectId, {
      threadId: thread.id,
      cursor,
    }).pipe(Effect.mapError(unavailable));
    const [peerPause] = yield* sql<{
      id: string;
      summary: string;
    }>`SELECT id,summary FROM peer_channels
      WHERE state='paused' AND project_id=${thread.projectId} AND home=${source.environmentId} AND coordinator=${source.threadId}
      AND (local_thread=${thread.id} OR (other_env='' AND other_thread=${thread.id})) LIMIT 1`.pipe(
      Effect.mapError(unavailable),
    );
    return { peerUpdates, ...(peerPause ? { peerPause } : {}) };
  });

  // The initiating machine owns the link. Its delegated workers need no reverse credential,
  // including after their original delegated tasks have settled.
  const pull = Effect.fn("PeerHandoffs.pull")(function* (
    here: EnvironmentId,
    { coordinator, environment, target, cursor }: Subscription,
    resolve: Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError> = links.resolve(environment),
  ) {
    const unsubscribe =
      sql`DELETE FROM peer_subscriptions WHERE coordinator=${coordinator} AND environment=${environment} AND target=${target}`.pipe(
        Effect.asVoid,
      );
    const owner = yield* threads.getThreadShell(coordinator);
    if (
      !owner ||
      owner.deletedAt ||
      owner.archivedAt ||
      !isCoordinatorThread(
        owner,
        (yield* settings.getSettings).providerInstances[owner.modelSelection.instanceId]
          ?.displayName,
      )
    )
      return yield* unsubscribe;
    if (links.disabled !== undefined) return;
    const resolved = yield* resolve.pipe(
      Effect.catchIf(
        (error) => error.reason === "unknown_link",
        () => unsubscribe,
      ),
    );
    if (!resolved || !resolved.capabilities.peerActivity) return;
    const result = yield* forwarding
      .readThread(
        {
          environmentId: here,
          requestNamespace: `peer-home:${coordinator}`,
          issuedAt: 0,
          client: undefined,
          capabilities: new Set(["orchestration"]),
          thread: {
            threadId: coordinator,
            providerInstanceId: owner.providerInstanceId,
            providerSessionId: `peer-home:${target}`,
          },
        },
        environment,
        { threadId: target, limit: 1, runLimit: 1, maxCharsPerItem: 1, peerCursor: cursor },
        { resolved },
      )
      .pipe(
        Effect.catchIf(
          (error) => error.code === "thread_not_found",
          () => unsubscribe,
        ),
      );
    if (!result) return;
    if (
      result.thread.archived ||
      result.thread.threadId !== target ||
      result.thread.delegatedFrom?.environmentId !== here ||
      result.thread.delegatedFrom.threadId !== coordinator ||
      result.thread.delegatedFrom.projectId !== owner.projectId
    )
      return yield* unsubscribe;
    const remoteTitle = result.thread.title.trim();
    if (remoteTitle.length > 0) {
      yield* threads
        .getThreadRecords(coordinator, ["subagents"], {
          subagentRemoteChild: { environmentId: environment, threadId: target },
        })
        .pipe(
          Effect.flatMap(({ subagents }) => {
            const stale = subagents.some(
              (task) =>
                task.origin === "app_owned" &&
                task.remoteChild?.environmentId === environment &&
                task.remoteChild.threadId === target &&
                (task.title !== remoteTitle || task.remoteChild.title !== remoteTitle),
            );
            if (!stale) return Effect.void;
            return random.uuidV4().pipe(
              Effect.flatMap((attempt) =>
                threads.dispatch({
                  type: "delegated_task.remote.metadata",
                  commandId: CommandId.make(
                    `server:peer-title:${encodeURIComponent(coordinator)}:${encodeURIComponent(target)}:${attempt}`,
                  ),
                  parentThreadId: coordinator,
                  remoteChild: { environmentId: environment, threadId: target },
                  title: TrimmedNonEmptyString.make(remoteTitle),
                }),
              ),
              Effect.asVoid,
            );
          }),
          Effect.ignoreCause({ log: true }),
        );
    }
    const source = PeerActivity.sourceLink(environment, target);
    for (const item of result.peerUpdates ?? []) {
      yield* sql`INSERT OR IGNORE INTO peer_inbox(project_id,source,message_id,body) VALUES(${owner.projectId},${source},${item.messageId},${containsSensitiveToolOutput(item.body) ? "[sensitive content withheld]" : item.body})`;
    }
    const last = result.peerUpdates?.at(-1);
    if (last)
      yield* sql`UPDATE peer_subscriptions SET cursor=max(cursor,${last.seq}) WHERE coordinator=${coordinator} AND environment=${environment} AND target=${target}`;
    if (result.peerPause) {
      const { id, summary } = result.peerPause;
      const key = canonicalJsonDigest([coordinator, environment, id, summary]);
      yield* notice(
        coordinator,
        `pause:${key}`,
        `Linked environment ${environment}. Use this environmentId for t3_peer_channel.\n${summary}`,
        target,
        environment,
      );
    }
  });
  const syncTarget = Effect.fn("PeerHandoffs.syncTarget")(function* (
    here: EnvironmentId,
    coordinator: ThreadId,
    environment: EnvironmentId,
    target: ThreadId,
  ) {
    const [row] =
      yield* sql<Subscription>`SELECT * FROM peer_subscriptions WHERE coordinator=${coordinator} AND environment=${environment} AND target=${target}`;
    if (row) yield* pull(here, row);
  });
  const sync = Effect.fn("PeerHandoffs.sync")(function* (here: EnvironmentId) {
    const rows = yield* sql<Subscription>`SELECT * FROM peer_subscriptions`;
    const routes = new Map<
      EnvironmentId,
      Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError>
    >();
    for (const { environment } of rows) {
      if (!routes.has(environment))
        routes.set(environment, yield* Effect.cached(links.resolve(environment)));
    }
    yield* Effect.forEach(
      rows,
      (row) => pull(here, row, routes.get(row.environment)).pipe(Effect.ignore),
      { concurrency: 3, discard: true },
    );
  });
  const recover = Effect.fn("PeerHandoffs.recover")(function* (here: EnvironmentId) {
    const pending = yield* sql<Pending>`SELECT r.request_id AS requestId,c.project_id AS projectId,
    sender,target,other_env AS environmentId,run_id AS runId FROM peer_rounds r JOIN peer_channels c ON c.id=r.channel WHERE pending=1`;
    yield* Effect.forEach(pending, (job) => watch(job, here), { discard: true });
  });

  const pause = Effect.fn("PeerHandoffs.pause")(function* (
    id: string,
    sender: Pick<Thread, "id" | "projectId" | "lineage" | "delegatedFrom">,
    target: ThreadId,
    round: number,
    env: EnvironmentId | "",
  ) {
    const history = yield* sql<{
      sender: string;
      excerpt: string;
    }>`SELECT sender,excerpt FROM peer_rounds WHERE channel=${id} ORDER BY rowid DESC LIMIT 4`;
    const other = env ? null : yield* threads.getThreadShell(target);
    const home = sender.delegatedFrom ?? other?.delegatedFrom;
    const participant = sender.delegatedFrom || !other?.delegatedFrom ? sender.id : target;
    const config = yield* settings.getSettings;
    const candidates = home
      ? []
      : (yield* threads.getShellSnapshot({ projectId: sender.projectId })).threads.filter(
          (t) =>
            t.deletedAt === null &&
            t.archivedAt === null &&
            isCoordinatorThread(
              t,
              config.providerInstances[t.modelSelection.instanceId]?.displayName,
            ),
        );
    const coordinator =
      home?.threadId ??
      candidates.find(
        (t) => t.id === sender.lineage.parentThreadId || t.id === other?.lineage.parentThreadId,
      )?.id ??
      candidates[0]?.id;
    const summary = [
      `Peer channel paused after ${round} rounds: ${sender.id} ↔ ${target}.`,
      ...history.toReversed().map((row) => `${row.sender}: ${row.excerpt}`),
      `Decide with the user. Call t3_peer_channel with threadId ${participant}, chainId ${id}, action close or extend (rounds: N).`,
    ].join("\n");
    yield* sql`UPDATE peer_channels SET state='paused', coordinator=${coordinator ?? null},home=${home?.environmentId ?? null},summary=${summary} WHERE id=${id}`;
    if (coordinator && !home)
      yield* notice(coordinator, `pause:${id}:${round}`, summary, sender.id, "");
  }, Effect.mapError(unavailable));

  // Both admission and extension use the same live projection, including rollbacks after delivery.
  const budget = Effect.fn("PeerHandoffs.budget")(function* (id: string, projectId: ProjectId) {
    const limits = resolveProjectSettings(yield* settings.getSettings, projectId).settings
      .peerRounds;
    const [channel] = yield* sql<{ state: string; extra: number; used: number }>`
      SELECT c.state,c.extra,
        (SELECT count(*) FROM peer_rounds r
         LEFT JOIN orchestration_v2_projection_runs run
           ON c.other_env='' AND run.thread_id=r.target AND run.run_id=r.run_id
         WHERE r.channel=c.id AND (run.status IS NULL OR run.status NOT IN ('rolled_back','cancelled','failed')
           OR (run.status='cancelled' AND (run.payload_json->>'$.startedAt' IS NOT NULL
             OR run.payload_json->>'$.restartContinuationOfRunId' IS NOT NULL))))
        + CASE WHEN c.other_env='' THEN 0 ELSE (
          SELECT count(*) FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
          LEFT JOIN orchestration_v2_projection_runs run ON run.run_id=m.run_id AND run.thread_id=m.thread_id
          WHERE m.thread_id=c.local_thread AND m.role='user'
            AND m.payload_json->>'$.linkedSender.threadId'=c.other_thread
            AND m.payload_json->>'$.linkedSender.environmentId'=c.other_env
            AND (t.payload_json->>'$.delegatedFrom.threadId' IS NOT c.other_thread
              OR t.payload_json->>'$.delegatedFrom.environmentId' IS NOT c.other_env)
            AND (run.status IS NULL OR run.status NOT IN ('rolled_back','cancelled','failed'))
        ) END AS used
      FROM peer_channels c WHERE c.id=${id} AND c.project_id=${projectId}`;
    return channel && { ...channel, limits };
  }, Effect.mapError(unavailable));

  const send = Effect.fn("PeerHandoffs.send")(function* <R>(
    scope: McpInvocationScope,
    sender: Pick<Thread, "id" | "projectId" | "lineage" | "delegatedFrom">,
    target: ThreadId,
    env: EnvironmentId | "",
    request: string,
    text: string,
    deliver: (
      suffix: string,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure, R>,
  ) {
    const projectId = sender.projectId;
    const pair = env ? [sender.id, target] : [sender.id, target].toSorted();
    const id = canonicalJsonDigest([projectId, env, ...pair]);
    const requestId = canonicalJsonDigest([id, sender.id, scope.requestNamespace, request]);
    return yield* locks.withLock(
      id,
      Effect.gen(function* () {
        const [prior] = yield* sql<{
          warning: string;
        }>`SELECT warning FROM peer_rounds WHERE request_id=${requestId}`.pipe(
          Effect.mapError(unavailable),
        );
        if (prior)
          return yield* deliver(prior.warning).pipe(
            Effect.map((sent) => ({ ...sent, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT })),
          );
        yield* sql`INSERT OR IGNORE INTO peer_channels(id,project_id,local_thread,other_thread,other_env)
        VALUES(${id},${projectId},${sender.id},${target},${env})`.pipe(
          Effect.mapError(unavailable),
        );
        const channel = yield* budget(id, projectId);
        if (!channel) return yield* unavailable();
        const { used, limits } = channel;
        if (channel.state !== "open" || used >= limits.limit + channel.extra) {
          if (channel.state === "open") yield* pause(id, sender, target, used, env);
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Peer channel ${id} ${channel.state === "closed" ? "closed" : "paused"} after ${used} rounds. Stop here and await the Coordinator's decision.`,
          });
        }
        const warning =
          used + 1 >= limits.warn
            ? `\n\n[T3 Code] 已往来 ${used + 1} 轮，请收窄范围，聚焦核心问题，准备收口。`
            : "";
        const sent = yield* deliver(warning);
        // Several steers can share a run. Keep each round but persist only one callback.
        const [round] = yield* sql<{ pending: number }>`INSERT OR IGNORE INTO peer_rounds
          VALUES(${requestId},${id},${sender.id},${target},${sent.runId},${warning},${excerpt(text)},
            NOT EXISTS(SELECT 1 FROM peer_rounds WHERE channel=${id} AND sender=${sender.id}
              AND target=${target} AND run_id=${sent.runId} AND pending=1)) RETURNING pending`.pipe(
          Effect.mapError(unavailable),
        );
        if (round?.pending)
          yield* watch(
            {
              requestId,
              projectId,
              sender: sender.id,
              target,
              environmentId: env,
              runId: sent.runId,
            },
            scope.environmentId,
          );
        return { ...sent, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
      }),
    );
  });

  const decide = Effect.fn("PeerHandoffs.decide")(function* (
    scope: McpInvocationScope,
    input: PeerChannelInput,
  ): Effect.fn.Return<PeerChannelResult, OrchestratorMcpFailure> {
    const { action, chainId, threadId, rounds } = input;
    if ((action === "extend") !== (rounds !== undefined))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Only extend requires a positive rounds count.",
      });
    const who = scope.thread?.threadId ?? scope.client?.senderThread?.threadId;
    const home = scope.client?.senderThread?.environmentId;
    if (!who || (!scope.thread && !scope.client?.linked)) return yield* denied;
    const target = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    if (!target) return yield* denied;
    if (
      !scope.thread &&
      (!home ||
        target.delegatedFrom?.environmentId !== home ||
        target.delegatedFrom.threadId !== who ||
        (target.linkOrigin && target.linkOrigin.sessionId !== scope.client?.sessionId))
    )
      return yield* denied;
    if (scope.thread) {
      if (!scope.thread.coordinator) return yield* denied;
      const caller = yield* threads.getThreadShell(who).pipe(Effect.mapError(unavailable));
      if (
        !caller ||
        caller.deletedAt !== null ||
        caller.archivedAt !== null ||
        caller.projectId !== target.projectId ||
        !isCoordinatorThread(
          caller,
          (yield* settings.getSettings.pipe(Effect.mapError(unavailable))).providerInstances[
            caller.modelSelection.instanceId
          ]?.displayName,
        )
      )
        return yield* denied;
    }
    return yield* locks.withLock(
      chainId,
      Effect.gen(function* () {
        const channel = yield* budget(chainId, target.projectId);
        if (!channel || channel.state !== "paused") return yield* denied;
        const { used, limits } = channel;
        const state = action === "close" ? "closed" : "open";
        const extra =
          rounds === undefined
            ? channel.extra
            : Math.max(channel.extra, used - limits.limit) + rounds;
        const rows = yield* sql`UPDATE peer_channels SET extra=${extra},state=${state}
        WHERE id=${chainId} AND project_id=${target.projectId} AND state='paused'
        AND (local_thread=${threadId} OR (other_env='' AND other_thread=${threadId}))
        AND home IS ${home ?? null} AND (home IS NULL OR coordinator=${who}) RETURNING id`.pipe(
          Effect.mapError(unavailable),
        );
        if (!rows.length) return yield* denied;
        return {
          state,
          remaining: state === "closed" ? 0 : limits.limit + extra - used,
        } satisfies PeerChannelResult;
      }),
    );
  });
  const owns = Effect.fn("PeerHandoffs.owns")(function* (
    sender: ThreadId,
    env: EnvironmentId,
    target: ThreadId,
  ) {
    const rows =
      yield* sql`SELECT 1 FROM orchestration_v2_projection_subagents WHERE thread_id=${sender}
      AND payload_json->>'$.remoteChild.environmentId'=${env} AND payload_json->>'$.remoteChild.threadId'=${target} LIMIT 1`;
    return rows.length > 0;
  }, Effect.mapError(unavailable));
  const authorizeDecision = Effect.fn("PeerHandoffs.authorizeDecision")(function* (
    scope: McpInvocationScope,
    env: EnvironmentId,
    target: ThreadId,
  ) {
    if (!scope.thread?.coordinator || !(yield* owns(scope.thread.threadId, env, target)))
      return yield* denied;
  });
  const mapping = Effect.fn("PeerHandoffs.mapping")(function* (
    projectId: ProjectId,
    env: EnvironmentId,
  ) {
    const mapped = (yield* settings.getSettings).projectSettingsOverrides[projectId]
      ?.defaultDelegateEnvironment;
    return mapped?.environmentId === env ? mapped.projectId : undefined;
  }, Effect.mapError(unavailable));
  return {
    send,
    decide,
    recover,
    owns,
    mapping,
    subscribe,
    updates,
    sync,
    syncTarget,
    authorizeDecision,
  };
});
