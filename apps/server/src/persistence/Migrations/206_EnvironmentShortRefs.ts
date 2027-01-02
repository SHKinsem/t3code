import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Historical environment snapshots keep old `t3://env/<code>` links degradable after unlink
  // and prevent newly linked machines from reusing an existing 6-char prefix.
  yield* sql`CREATE TABLE IF NOT EXISTS environment_short_refs (
    environment_id TEXT PRIMARY KEY NOT NULL,
    code TEXT NOT NULL,
    last_label TEXT NOT NULL,
    last_os TEXT,
    last_arch TEXT,
    last_machine_kind TEXT,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX IF NOT EXISTS environment_short_code ON environment_short_refs(code)`;
});
