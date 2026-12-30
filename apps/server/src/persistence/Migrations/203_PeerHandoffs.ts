import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS peer_channels (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, local_thread TEXT NOT NULL,
    other_thread TEXT NOT NULL, other_env TEXT NOT NULL,
    extra INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'open',
    coordinator TEXT, home TEXT, summary TEXT
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS peer_rounds (
    request_id TEXT PRIMARY KEY, channel TEXT NOT NULL, sender TEXT NOT NULL,
    target TEXT NOT NULL, run_id TEXT NOT NULL, warning TEXT NOT NULL, excerpt TEXT NOT NULL,
    pending INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS peer_history ON peer_rounds(channel)`;
  yield* sql`CREATE TABLE IF NOT EXISTS peer_activity (
    seq INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, message_id TEXT UNIQUE NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS peer_activity_thread ON peer_activity(thread_id,seq)`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS peer_message AFTER INSERT ON orchestration_v2_projection_messages
    WHEN NEW.role='user' AND NEW.payload_json->>'$.scheduledTaskId' IS NULL AND NEW.payload_json->>'$.notification' IS NULL
      AND NEW.payload_json->>'$.context.guest' IS NULL AND (NEW.payload_json->>'$.createdBy'='user'
      OR NEW.payload_json->>'$.senderThreadId' IS NOT NULL OR NEW.payload_json->>'$.linkedSender' IS NOT NULL)
    BEGIN INSERT OR IGNORE INTO peer_activity(thread_id,message_id) VALUES(NEW.thread_id,NEW.message_id); END`;
  const existing =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_subscriptions'`;
  yield* sql`CREATE TABLE IF NOT EXISTS peer_subscriptions (
    coordinator TEXT NOT NULL, environment TEXT NOT NULL, target TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(coordinator,environment,target)
  ) WITHOUT ROWID`;
  // Keep the original return path for work delegated before this upgrade.
  // pull() rechecks the Coordinator and the worker's ownership on both ends.
  // Replaying this backfill would resubscribe peers explicitly removed since Mod 190.
  if (existing.length === 0)
    yield* sql`INSERT OR IGNORE INTO peer_subscriptions(coordinator,environment,target)
    SELECT thread_id, payload_json->>'$.remoteChild.environmentId', payload_json->>'$.remoteChild.threadId'
    FROM orchestration_v2_projection_subagents
    WHERE json_valid(payload_json)
      AND payload_json->>'$.remoteChild.environmentId' IS NOT NULL
      AND payload_json->>'$.remoteChild.threadId' IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS peer_pending ON peer_rounds(pending) WHERE pending = 1`;
  yield* sql`CREATE TABLE IF NOT EXISTS peer_inbox (
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, source TEXT NOT NULL,
    message_id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(project_id, source, message_id)
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS peer_reads (
    coordinator TEXT NOT NULL, source TEXT NOT NULL, message_id TEXT NOT NULL,
    PRIMARY KEY(coordinator, source, message_id)
  ) WITHOUT ROWID`;
});
