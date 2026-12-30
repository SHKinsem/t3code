import type { EnvironmentId, ThreadId, ProjectId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { PeerUpdate } from "@t3tools/contracts/orchestratorMcp";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { containsSensitiveToolOutput } from "../mcp/ToolOutputGuard.ts";

const safe = (text: string) =>
  containsSensitiveToolOutput(text) ? "[sensitive content withheld]" : text;

export const activity = Effect.fn("PeerActivity.activity")(function* (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  scope: { coordinator: ThreadId } | { threadId: ThreadId; cursor: number },
) {
  const rows = yield* sql<{
    seq: number;
    messageId: MessageId;
    threadId: ThreadId;
    created: string;
    sender: string | null;
    text: string;
    files: string;
    terminal: number;
    output: string | null;
  }>`
    SELECT a.seq,a.message_id AS messageId,a.thread_id AS threadId,m.created_at AS created,
      coalesce(m.payload_json->>'$.senderThreadId',m.payload_json->>'$.linkedSender.threadId') AS sender,
      m.payload_json->>'$.text' AS text,
      (SELECT json_group_array(json_object('id',f.value->>'id','name',f.value->>'name'))
       FROM json_each(m.payload_json,'$.attachments') f) AS files,
      run.status IN ('completed','failed','interrupted','cancelled','rolled_back') AS terminal,
      (SELECT r.payload_json->>'$.text' FROM orchestration_v2_projection_messages r
       WHERE r.thread_id=m.thread_id AND r.run_id=m.run_id AND r.role='assistant' AND r.streaming=0 ORDER BY r.created_at DESC LIMIT 1) AS output
    FROM peer_activity a JOIN orchestration_v2_projection_messages m ON a.message_id=m.message_id
    LEFT JOIN orchestration_v2_projection_runs run ON run.run_id=m.run_id AND run.thread_id=m.thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=a.thread_id
    WHERE t.project_id=${project} AND t.deleted_at IS NULL AND t.payload_json->>'$.lineage.sideChat' IS NOT 1
      AND m.payload_json->>'$.senderThreadId' IS NOT t.thread_id
      AND (m.payload_json->>'$.createdBy'='user' OR (
        m.payload_json->>'$.senderThreadId' IS NOT t.payload_json->>'$.lineage.parentThreadId'
        OR m.payload_json->>'$.linkedSender.threadId' IS NOT t.payload_json->>'$.delegatedFrom.threadId'))
      ${
        "coordinator" in scope
          ? sql`AND (terminal OR output IS NOT NULL) AND a.thread_id!=${scope.coordinator}
        AND m.payload_json->>'$.senderThreadId' IS NOT ${scope.coordinator}
        AND NOT EXISTS(SELECT 1 FROM peer_reads d WHERE d.coordinator=${scope.coordinator} AND d.source=a.thread_id AND d.message_id=a.message_id)`
          : sql`AND a.thread_id=${scope.threadId} AND a.seq>${scope.cursor}`
      }
    ORDER BY a.seq LIMIT 16`;
  // A remote cursor acknowledges a prefix. A later completed run must not skip an earlier one.
  const pending = rows.findIndex((row) => !row.terminal && row.output === null);
  return (pending < 0 ? rows : rows.slice(0, pending)).map((row) => {
    const original = safe(row.text);
    const text =
      original.length > 6000
        ? `${original.slice(0, 3000)}\n[… omitted, expand messageId ${row.messageId} …]\n${original.slice(-3000)}`
        : original;
    const body = [
      `${row.created} messageId=${row.messageId} ${row.sender ? `Peer ${row.sender}` : "User"}`,
      text,
      `Attachments: ${safe(row.files).slice(0, 1800)}`,
      `Thread output: ${row.output ? safe(row.output).slice(-800) : "(no reply)"}`,
    ].join("\n");
    return {
      threadId: row.threadId,
      seq: row.seq,
      messageId: row.messageId,
      body,
    } satisfies PeerUpdate & { threadId: ThreadId };
  });
});

export const prepare = Effect.fn("PeerActivity.prepare")(function* (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  coordinator: ThreadId,
) {
  const local = yield* activity(sql, project, { coordinator });
  const remote = yield* sql<{
    source: string;
    messageId: string;
    body: string;
  }>`SELECT source,message_id AS messageId,body FROM peer_inbox i
    WHERE project_id=${project} AND NOT EXISTS(SELECT 1 FROM peer_reads d WHERE d.coordinator=${coordinator} AND d.source=i.source AND d.message_id=i.message_id)
    ORDER BY id LIMIT 16`;
  const entries = [
    ...local.map((item) => ({
      ...item,
      source: item.threadId,
      link: formatThreadLink({ threadId: item.threadId, environmentId: null }),
    })),
    ...remote.map((item) => ({ ...item, link: item.source })),
  ];
  const kept: typeof entries = [];
  let size = 0;
  for (const entry of entries) {
    size += entry.body.length;
    if (size > 24000) break;
    kept.push(entry);
  }
  const groups = Array.from(
    Map.groupBy(kept, (entry) => entry.link),
    ([link, items]) => [link, ...items.map((item) => item.body)].join("\n\n"),
  );
  return {
    text: groups.length
      ? `<user_side_conversations>\n${groups.join("\n\n")}\n</user_side_conversations>`
      : "",
    accepted: Effect.forEach(
      kept,
      (item) =>
        sql`INSERT OR IGNORE INTO peer_reads VALUES(${coordinator},${item.source},${item.messageId})`,
      { discard: true },
    ),
  };
});

export const sourceLink = (environmentId: EnvironmentId, threadId: ThreadId) =>
  formatThreadLink({ environmentId, threadId });
