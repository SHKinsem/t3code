import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keep ambiguous prefixes, even when a peer disconnects. An old short link
  // must never silently start resolving to the other thread.
  yield* sql`CREATE TABLE IF NOT EXISTS thread_short_refs (
    project_id TEXT NOT NULL, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    code TEXT NOT NULL, PRIMARY KEY(project_id, environment_id, thread_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX IF NOT EXISTS thread_short_code ON thread_short_refs(project_id, code)`;
});
