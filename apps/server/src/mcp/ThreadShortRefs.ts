import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadCodeQuery,
  DelegatedTaskIcon,
  ThreadCodeResult,
  OrchestrationV2RunStatus,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import {
  parseShortThreadId,
  shortThreadLink,
  threadCode,
  uniqueThreadCode,
} from "@t3tools/shared/threadShortId";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { peerProjectDenied } from "./threadAccess.ts";

interface Ref {
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly code: string;
}

const encodeRefs = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// Unlike MCP issuance this never seeds a project. Count stale/expired matches too so
// an ambiguous link cannot silently change targets when a machine disconnects.
export const readThreadCodes = Effect.fn("ThreadShortRefs.readThreadCodes")(function* (
  sql: SqlClient.SqlClient,
  queries: readonly ThreadCodeQuery[],
  local: EnvironmentId,
  visibleProjects: ReadonlySet<string>,
  peers: Effect.Effect<
    readonly { readonly environmentId: EnvironmentId; readonly label: string }[],
    PeerLinkError
  >,
) {
  const allowed = queries.flatMap((q, index) =>
    visibleProjects.has(q.projectId) ? [{ ...q, index }] : [],
  );
  const results: ThreadCodeResult[] = queries.map(() => ({ status: "not_found" }));
  if (!allowed.length) return results;
  const rows = yield* sql<{
    idx: number;
    environmentId: EnvironmentId;
    threadId: ThreadId;
    title: string | null;
    icon: DelegatedTaskIcon | null;
    runStatus: OrchestrationV2RunStatus | null;
  }>`SELECT q.value->>'index' AS idx, r.environment_id AS environmentId, r.thread_id AS threadId,
      t.title, coalesce(t.payload_json->>'$.lineage.icon', t.payload_json->>'$.delegatedFrom.icon') AS icon,
      (SELECT status FROM orchestration_v2_projection_runs
        WHERE thread_id=t.thread_id ORDER BY requested_at DESC, run_id DESC LIMIT 1) AS runStatus
    FROM json_each(${encodeRefs(allowed)}) q CROSS JOIN thread_short_refs r
    LEFT JOIN orchestration_v2_projection_threads t ON r.environment_id=${local}
      AND t.thread_id=r.thread_id AND t.project_id=r.project_id AND t.deleted_at IS NULL
    WHERE r.project_id=q.value->>'projectId'
      AND r.code BETWEEN q.value->>'code' AND (q.value->>'code')||'zz'`;
  const linked = rows.some((row) => row.environmentId !== local)
    ? new Map(
        (yield* peers.pipe(Effect.orElseSucceed(() => []))).map((peer) => [
          peer.environmentId,
          peer.label,
        ]),
      )
    : undefined;
  const seen = new Set<number>();
  for (const { idx, icon, ...row } of rows) {
    if (seen.has(idx)) results[idx] = { status: "ambiguous" };
    else if (row.environmentId === local) {
      if (row.title !== null)
        results[idx] = { status: "resolved", ...row, ...(icon ? { icon } : {}) };
    } else {
      const environmentLabel = linked?.get(row.environmentId);
      if (environmentLabel !== undefined)
        results[idx] = { status: "resolved", ...row, environmentLabel };
    }
    seen.add(idx);
  }
  return results;
});

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not read thread references.",
  });
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const resultTools = new Set([
  "delegate_task",
  "task_status",
  "create_threads",
  "t3_thread_launch",
  "t3_peer_channel",
  "t3_thread_send",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_project_history_search",
  "t3_thread_wait",
  "t3_thread_interrupt",
  "t3_thread_force_stop",
  "run_scheduled_task_now",
]);

const hrefOf = (value: string) => /^\[.*?\]\((\S+)\)$/u.exec(value)?.[1] ?? value;

const hasShortThreadRef = (value: unknown) => {
  if (typeof value !== "string") return false;
  const href = hrefOf(value);
  return !!parseShortThreadId(href) || !!parseThreadLinkHref(href);
};

export const hasReference = (name: string, params: unknown) =>
  record(params) &&
  ((name === "task_status" ? ["taskId"] : ["threadId", "targetThreadId"]).some((field) =>
    hasShortThreadRef(params[field]),
  ) ||
    (Array.isArray(params.references) &&
      params.references.some((entry) => record(entry) && hasShortThreadRef(entry.threadId))));

function shortCode(ref: Ref, codes: readonly Ref[]) {
  return uniqueThreadCode(
    ref.code,
    codes
      .filter(
        (r) =>
          r.projectId === ref.projectId &&
          (r.threadId !== ref.threadId || r.environmentId !== ref.environmentId),
      )
      .map((r) => r.code),
  );
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectOf = Effect.fn("ThreadShortRefs.projectOf")(function* (threadId: string) {
    const [row] = yield* sql<{
      projectId: string;
    }>`SELECT project_id AS projectId FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
    return row?.projectId;
  }, Effect.mapError(unavailable));

  const register = Effect.fn("ThreadShortRefs.register")(function* (refs: readonly Ref[]) {
    if (refs.length === 0) return;
    yield* sql`INSERT OR IGNORE INTO thread_short_refs (project_id,environment_id,thread_id,code)
      SELECT value->>'projectId',value->>'environmentId',value->>'threadId',value->>'code'
      FROM json_each(${encodeRefs(refs)})`;
  }, Effect.mapError(unavailable));

  // Backfill old projects before issuing their first short link, including collisions
  // against threads that have never appeared in a tool result.
  const seeded = new Set<string>();
  const seedProject = Effect.fn("ThreadShortRefs.seedProject")(function* (
    projectId: string | undefined,
    environmentId: EnvironmentId,
  ) {
    const key = encodeRefs([projectId ?? null, environmentId]);
    if (seeded.has(key) || seeded.has(encodeRefs([null, environmentId]))) return;
    const missing = yield* sql<{
      threadId: ThreadId;
      projectId: string;
    }>`SELECT thread_id AS threadId,project_id AS projectId FROM orchestration_v2_projection_threads t
        WHERE ${projectId === undefined ? sql`` : sql`project_id = ${projectId} AND`} deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM thread_short_refs r WHERE r.project_id=t.project_id AND r.environment_id=${environmentId} AND r.thread_id=t.thread_id)`.pipe(
      Effect.mapError(unavailable),
    );
    yield* register(
      missing.map(({ threadId, projectId }) => ({
        projectId,
        threadId,
        environmentId: environmentId,
        code: threadCode(environmentId, threadId),
      })),
    );
    seeded.add(key);
  });

  const lookup = Effect.fn("ThreadShortRefs.lookup")(function* (
    projectId: string,
    code: string,
    environmentId?: string,
  ) {
    return yield* sql<Ref>`SELECT project_id AS projectId, environment_id AS environmentId, thread_id AS threadId, code
      FROM thread_short_refs WHERE project_id = ${projectId} AND code GLOB ${code + "*"}
      ${environmentId === undefined ? sql`` : sql`AND environment_id = ${environmentId}`}`;
  }, Effect.mapError(unavailable));

  const resolve = Effect.fn("ThreadShortRefs.resolve")(function* (
    scope: McpInvocationScope,
    value: string,
    explicit?: EnvironmentId,
  ) {
    const href = hrefOf(value);
    const link = parseThreadLinkHref(href);
    if (link !== null) {
      const env = link.environmentId ?? explicit ?? scope.environmentId;
      if (explicit !== undefined && explicit !== env)
        return yield* invalid("Thread link and environmentId disagree.");
      const candidates = threadLinkCandidates(link, env);
      if (env === scope.environmentId && candidates.length > 1) {
        for (const ref of candidates)
          if ((yield* projectOf(ref.threadId)) !== undefined) return ref;
      }
      return candidates[0];
    }
    const short = parseShortThreadId(href);
    if (!short) return undefined;
    if (
      !href.startsWith("t3://") &&
      (explicit === undefined || explicit === scope.environmentId) &&
      (yield* projectOf(value)) !== undefined
    )
      return undefined;
    const callerProject = scope.thread && (yield* projectOf(scope.thread.threadId));
    if (scope.thread && short.projectId !== undefined && short.projectId !== callerProject)
      return yield* peerProjectDenied;
    const projectId = short.projectId ?? callerProject;
    if (projectId === undefined && scope.thread === undefined) {
      if (explicit !== undefined && explicit !== scope.environmentId) return undefined;
      yield* seedProject(undefined, scope.environmentId);
      const rows =
        yield* sql<Ref>`SELECT project_id AS projectId, environment_id AS environmentId, thread_id AS threadId, code
        FROM thread_short_refs WHERE code GLOB ${short.code + "*"} AND environment_id=${scope.environmentId} LIMIT 2`.pipe(
          Effect.mapError(unavailable),
        );
      if (rows.length === 1) return rows[0];
      if (rows.length > 1)
        return yield* invalid(
          "Ambiguous thread code. Qualify the project with t3://<projectId>/<shortId>.",
        );
      if (rows.length === 0 && href === value && !href.startsWith("t3://")) return undefined;
    }
    if (!projectId) return yield* invalid("Use t3://<projectId>/<shortId> or a full threadId.");
    if (explicit === undefined || explicit === scope.environmentId)
      yield* seedProject(projectId, scope.environmentId);
    const rows = yield* lookup(
      projectId,
      short.code,
      explicit ?? (scope.linkedEnvironments === false ? scope.environmentId : undefined),
    );
    if (rows.length > 1)
      return yield* invalid(
        "Ambiguous thread code. Use the longer code from t3_thread_list or specify environmentId and full threadId.",
      );
    if (!rows.length) {
      if (explicit !== undefined && explicit !== scope.environmentId) return undefined;
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "Unknown thread code. Check t3_thread_list, projectId and environmentId.",
      });
    }
    return rows[0];
  });

  const expand = Effect.fn("ThreadShortRefs.expand")(function* (
    scope: McpInvocationScope,
    name: string,
    params: unknown,
    routable: boolean,
  ) {
    if (!record(params)) return params;
    const input = { ...params };
    const task = name === "task_status";
    for (const field of task ? ["taskId"] : ["threadId", "targetThreadId"]) {
      const value = input[field];
      if (typeof value !== "string") continue;
      const explicit =
        typeof input.environmentId === "string"
          ? EnvironmentId.make(input.environmentId)
          : undefined;
      if (task && !parseShortThreadId(value)) continue;
      const ref = yield* resolve(scope, value, explicit);
      if (ref === undefined) continue;
      if (task && scope.thread) {
        const [row] = yield* sql<{
          taskId: string;
        }>`SELECT subagent_id AS taskId FROM orchestration_v2_projection_subagents
          WHERE thread_id=${scope.thread.threadId} AND ${
            ref.environmentId === scope.environmentId
              ? sql`child_thread_id=${ref.threadId}`
              : sql`payload_json->>'$.remoteChild.environmentId'=${ref.environmentId} AND payload_json->>'$.remoteChild.threadId'=${ref.threadId}`
          }
          ORDER BY started_at DESC, rowid DESC LIMIT 1`.pipe(Effect.mapError(unavailable));
        if (!row)
          return yield* new OrchestratorMcpFailure({
            code: "task_not_found",
            message: "No task delegated to that thread by this caller.",
          });
        input[field] = row.taskId;
        continue;
      }
      if (ref.environmentId !== scope.environmentId) {
        if (!routable) return yield* invalid("This tool only accepts local threads.");
        input.environmentId = ref.environmentId;
      }
      input[field] = ref.threadId;
    }
    if (Array.isArray(input.references)) {
      const expandedReferences: Array<unknown> = [];
      for (const entry of input.references) {
        if (!record(entry) || typeof entry.threadId !== "string") {
          expandedReferences.push(entry);
          continue;
        }
        const explicit =
          typeof entry.environmentId === "string"
            ? EnvironmentId.make(entry.environmentId)
            : undefined;
        const ref = yield* resolve(scope, entry.threadId, explicit);
        if (ref === undefined) {
          expandedReferences.push(entry);
          continue;
        }
        if (ref.environmentId !== scope.environmentId) {
          if (scope.linkedEnvironments === false)
            return yield* PeerForwarding.linkedEnvironmentsOff;
          expandedReferences.push({
            ...entry,
            environmentId: ref.environmentId,
            threadId: ref.threadId,
          });
        } else {
          expandedReferences.push({ ...entry, threadId: ref.threadId });
        }
      }
      input.references = expandedReferences;
    }
    return input;
  });

  const registerAndLookup = Effect.fn("ThreadShortRefs.registerAndLookup")(function* (
    refs: readonly Ref[],
    localId: EnvironmentId,
  ) {
    for (const projectId of new Set(refs.map((ref) => ref.projectId)))
      yield* seedProject(projectId, localId);
    yield* register(refs);
    const codes =
      yield* sql<Ref>`SELECT DISTINCT r.project_id AS projectId, r.environment_id AS environmentId, r.thread_id AS threadId, r.code
      FROM json_each(${encodeRefs(refs)}) AS j CROSS JOIN thread_short_refs AS r
      WHERE r.project_id=j.value->>'projectId' AND r.code BETWEEN substr(j.value->>'code',1,6) AND substr(j.value->>'code',1,6)||'zz'`.pipe(
        Effect.mapError(unavailable),
      );
    return codes;
  });

  const completionLinks = Effect.fn("ThreadShortRefs.completionLinks")(function* (
    parentId: ThreadId,
    localId: EnvironmentId,
    tasks: readonly Pick<OrchestrationV2Subagent, "id" | "remoteChild" | "childThreadId">[],
  ) {
    const links = new Map<string, string>();
    const projectId = yield* projectOf(parentId);
    if (!projectId) return links;
    const refs = tasks.flatMap((task) => {
      const threadId = task.remoteChild?.threadId ?? task.childThreadId;
      const environmentId = task.remoteChild?.environmentId ?? localId;
      return threadId
        ? [
            {
              taskId: task.id,
              threadId,
              environmentId,
              projectId,
              code: threadCode(environmentId, threadId),
            },
          ]
        : [];
    });
    if (!refs.length) return links;
    const codes = yield* registerAndLookup(refs, localId);
    for (const ref of refs) {
      const short = shortCode(ref, codes);
      if (short) links.set(ref.taskId, shortThreadLink(short));
    }
    return links;
  });

  const compact = Effect.fn("ThreadShortRefs.compact")(function* (
    scope: McpInvocationScope,
    name: string,
    params: unknown,
    result: unknown,
  ) {
    // Peer RPC, analytics and outside clients still exchange canonical ids.
    if (!scope.thread || !resultTools.has(name) || !record(result)) return result;
    const current = yield* projectOf(scope.thread.threadId);
    if (!current) return result;
    const env =
      record(params) && typeof params.environmentId === "string"
        ? EnvironmentId.make(params.environmentId)
        : scope.environmentId;
    const refs: Ref[] = [];
    const edits: Array<(codes: readonly Ref[]) => void> = [];
    const add = (
      row: Record<string, unknown>,
      field: string,
      projectId: string,
      environmentId: EnvironmentId,
      link?: Record<string, unknown>,
    ) => {
      const id = row[field];
      if (typeof id !== "string") return;
      const code = threadCode(environmentId, id);
      const ref = { projectId, environmentId, threadId: ThreadId.make(id), code };
      refs.push(ref);
      edits.push((codes) => {
        const short = shortCode(ref, codes);
        if (!short) return;
        const href = shortThreadLink(short, projectId === current ? undefined : projectId);
        row[field] = projectId === current ? short : href;
        if (link) link.link = href;
      });
    };
    const item = (raw: unknown) => {
      if (!record(raw)) return raw;
      const row = { ...raw };
      // Remote projects can have different IDs. The caller resolves codes in its local namespace.
      const project =
        env === scope.environmentId && typeof row.projectId === "string" ? row.projectId : current;
      add(row, "threadId", project, env, "link" in row ? row : undefined);
      add(row, "parentThreadId", project, env);
      return row;
    };
    const output = { ...result };
    if (record(result.remoteChild) && typeof result.remoteChild.environmentId === "string") {
      const child = { ...result.remoteChild };
      output.remoteChild = child;
      add(child, "threadId", current, EnvironmentId.make(result.remoteChild.environmentId), output);
    } else if (typeof result.childThreadId === "string") {
      add(output, "childThreadId", current, env, output);
    } else if (record(result.thread)) output.thread = item(result.thread);
    else if (Array.isArray(result.threads)) output.threads = result.threads.map(item);
    else if (Array.isArray(result.matches)) output.matches = result.matches.map(item);
    else if (Array.isArray(result.hits)) output.hits = result.hits.map(item);
    else if (typeof result.threadId === "string") {
      const project =
        env !== scope.environmentId
          ? current
          : typeof result.projectId === "string"
            ? result.projectId
            : yield* projectOf(result.threadId);
      add(output, "threadId", project ?? current, env, "link" in output ? output : undefined);
    }
    add(output, "currentThreadId", current, scope.environmentId);
    if (!refs.length) return result;
    const codes = yield* registerAndLookup(refs, scope.environmentId);
    for (const edit of edits) edit(codes);
    return output;
  });
  return { expand, compact, completionLinks };
});
