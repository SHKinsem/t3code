import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { envCode, shortEnvLink } from "@t3tools/shared/envShortId";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Migrations from "../persistence/Migrations.ts";
import * as EnvironmentShortRefs from "./EnvironmentShortRefs.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

const HOST_ID = EnvironmentId.make("11111111-1111-4111-8111-111111111111");
const PEER_ID = EnvironmentId.make("22222222-2222-4222-8222-222222222222");
const UNLINKED_ID = EnvironmentId.make("33333333-3333-4333-8333-333333333333");

const HOST_DESCRIPTOR: Pick<
  ExecutionEnvironmentDescriptor,
  "environmentId" | "label" | "platform"
> = {
  environmentId: HOST_ID,
  label: "JaccobsLaptop",
  platform: { os: "darwin", arch: "arm64", machine: "laptop" },
};

const makeScope = (overrides?: Partial<McpInvocationScope>): McpInvocationScope => ({
  environmentId: HOST_ID,
  capabilities: new Set(["orchestration"]),
  requestNamespace: "test",
  thread: {
    threadId: ThreadId.make("thread:1"),
    providerSessionId: "provider:thread:1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    subagent: false,
    topicCoordinator: false,
    independentReview: false,
  },
  client: undefined,
  issuedAt: 0,
  ...overrides,
});

const withDb = <A, E, R>(effect: Effect.Effect<A, E, R | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* Migrations.runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("EnvironmentShortRefs", () => {
  it.effect(
    "issues deterministic codes, preserves unlinked snapshots, and resolves codes via RPC helper",
    () =>
      withDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* EnvironmentShortRefs.upsertEnvironmentShortRefs(sql, [
            {
              environmentId: PEER_ID,
              label: "GCP-DevBox",
              os: "linux",
              arch: "x64",
              machine: "cloud",
            },
            {
              environmentId: UNLINKED_ID,
              label: "OldDesktop",
              os: "windows",
              arch: "arm64",
              machine: "desktop",
            },
          ]);

          const issued = yield* EnvironmentShortRefs.issueEnvironmentCodes(sql, HOST_DESCRIPTOR);
          const hostIssued = issued.get(HOST_ID);
          const peerIssued = issued.get(PEER_ID);
          const unlinkedIssued = issued.get(UNLINKED_ID);
          expect(hostIssued?.shortCode).toBe(envCode(HOST_ID).slice(0, 6));
          expect(hostIssued?.link).toBe(shortEnvLink(envCode(HOST_ID).slice(0, 6)));
          expect(hostIssued?.arch).toBe("arm64");
          expect(peerIssued?.shortCode).toBe(envCode(PEER_ID).slice(0, 6));
          expect(peerIssued?.arch).toBe("x64");
          expect(unlinkedIssued?.label).toBe("OldDesktop");
          expect(unlinkedIssued?.arch).toBe("arm64");

          const results = yield* EnvironmentShortRefs.readEnvironmentCodes(
            sql,
            [
              { code: hostIssued!.shortCode },
              { code: peerIssued!.shortCode },
              { code: unlinkedIssued!.shortCode },
              { code: "zzzzzz" },
            ],
            { ...HOST_DESCRIPTOR, label: "RenamedLaptop" },
            Effect.succeed([{ environmentId: PEER_ID, label: "GCP-DevBox-v2" }]),
            new Set([PEER_ID]),
          );

          expect(results[0]).toEqual({
            status: "resolved",
            environmentId: HOST_ID,
            label: "RenamedLaptop",
            os: "darwin",
            machine: "laptop",
            active: true,
          });
          expect(results[1]).toEqual({
            status: "resolved",
            environmentId: PEER_ID,
            label: "GCP-DevBox-v2",
            os: "linux",
            machine: "cloud",
            active: true,
            hasWakeCommand: true,
          });
          expect(results[2]).toEqual({
            status: "resolved",
            environmentId: UNLINKED_ID,
            label: "OldDesktop",
            os: "windows",
            machine: "desktop",
            active: false,
          });
          expect(results[3]).toEqual({ status: "not_found" });
        }),
      ),
  );

  it.effect("expands short codes across top-level, nested target, JSON target, and threads[]", () =>
    withDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* EnvironmentShortRefs.upsertEnvironmentShortRefs(sql, [
          { environmentId: PEER_ID, label: "GCP-DevBox", os: "linux", machine: "cloud" },
        ]);
        const refs = yield* EnvironmentShortRefs.make;
        const scope = makeScope();
        const peerShort = envCode(PEER_ID).slice(0, 6);
        const hostShort = envCode(HOST_ID).slice(0, 6);

        // Top-level t3://env/<code>
        expect(
          yield* refs.expand(
            scope,
            { environmentId: shortEnvLink(peerShort), limit: 10 },
            HOST_DESCRIPTOR,
          ),
        ).toEqual({ environmentId: PEER_ID, limit: 10 });

        // Top-level labeled markdown link and bare short code
        expect(
          yield* refs.expand(
            scope,
            { environmentId: `[GCP](${shortEnvLink(peerShort)})` },
            HOST_DESCRIPTOR,
          ),
        ).toEqual({ environmentId: PEER_ID });
        expect(yield* refs.expand(scope, { environmentId: hostShort }, HOST_DESCRIPTOR)).toEqual({
          environmentId: HOST_ID,
        });

        // Nested delegate_task target (object and JSON string)
        expect(
          yield* refs.expand(
            scope,
            { task: "build", target: { environmentId: shortEnvLink(peerShort), model: "x" } },
            HOST_DESCRIPTOR,
          ),
        ).toEqual({ task: "build", target: { environmentId: PEER_ID, model: "x" } });
        expect(
          yield* refs.expand(
            scope,
            { task: "build", target: JSON.stringify({ environmentId: peerShort }) },
            HOST_DESCRIPTOR,
          ),
        ).toEqual({ task: "build", target: JSON.stringify({ environmentId: PEER_ID }) });

        // create_threads threads[].target.environmentId
        expect(
          yield* refs.expand(
            scope,
            { threads: [{ title: "t1", target: { environmentId: shortEnvLink(peerShort) } }] },
            HOST_DESCRIPTOR,
          ),
        ).toEqual({ threads: [{ title: "t1", target: { environmentId: PEER_ID } }] });

        // t3_project_library_register artifactEnvironmentId (P1-3) and case-insensitive scheme (P2-4)
        expect(
          EnvironmentShortRefs.hasEnvironmentReference({
            artifactEnvironmentId: shortEnvLink(peerShort),
          }),
        ).toBe(true);
        expect(
          yield* refs.expand(
            scope,
            { artifactEnvironmentId: `T3://ENV/${peerShort.toUpperCase()}` },
            HOST_DESCRIPTOR,
          ),
        ).toEqual({ artifactEnvironmentId: PEER_ID });

        // Literal 6-8 char environment_id stored in environment_short_refs passes through untouched (P2-4)
        const literalPeerId = EnvironmentId.make("devbox");
        yield* EnvironmentShortRefs.upsertEnvironmentShortRefs(sql, [
          { environmentId: literalPeerId, label: "Literal DevBox", os: "linux", arch: "x64" },
        ]);
        expect(
          yield* refs.expand(scope, { environmentId: literalPeerId }, HOST_DESCRIPTOR),
        ).toEqual({ environmentId: literalPeerId });

        // Full UUID passes through untouched
        expect(yield* refs.expand(scope, { environmentId: PEER_ID }, HOST_DESCRIPTOR)).toEqual({
          environmentId: PEER_ID,
        });
      }),
    ),
  );

  it.effect(
    "refuses every non-local code uniformly without touching SQLite when linkedEnvironments is false",
    () =>
      withDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* EnvironmentShortRefs.upsertEnvironmentShortRefs(sql, [
            { environmentId: PEER_ID, label: "GCP-DevBox", os: "linux", arch: "x64" },
          ]);
          const refs = yield* EnvironmentShortRefs.make;
          const localOnlyScope = makeScope({ linkedEnvironments: false });
          const hostShort = envCode(HOST_ID).slice(0, 6);
          const peerShort = envCode(PEER_ID).slice(0, 6);

          // Local host short code resolves cleanly without peers enabled.
          expect(
            yield* refs.expand(
              localOnlyScope,
              { environmentId: shortEnvLink(hostShort) },
              HOST_DESCRIPTOR,
            ),
          ).toEqual({ environmentId: HOST_ID });

          // Peer short code and non-existent short code both return the same capability_denied error (no oracle).
          const peerFailure = yield* refs
            .expand(localOnlyScope, { environmentId: shortEnvLink(peerShort) }, HOST_DESCRIPTOR)
            .pipe(Effect.asVoid, Effect.flip);
          const unknownFailure = yield* refs
            .expand(localOnlyScope, { environmentId: "t3://env/zzzzzz" }, HOST_DESCRIPTOR)
            .pipe(Effect.asVoid, Effect.flip);
          expect(peerFailure.code).toBe("capability_denied");
          expect(unknownFailure.code).toBe("capability_denied");
          expect(unknownFailure.message).toBe(peerFailure.message);
        }),
      ),
  );

  it.effect("rejects unknown and ambiguous environment codes with invalid_request", () =>
    withDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const refs = yield* EnvironmentShortRefs.make;
        const scope = makeScope();

        const unknownFailure = yield* refs
          .expand(scope, { environmentId: "t3://env/zzzzzz" }, HOST_DESCRIPTOR)
          .pipe(Effect.asVoid, Effect.flip);
        expect(unknownFailure.code).toBe("invalid_request");
        expect(unknownFailure.message).toContain("Unknown environment code");

        // Force a 6-char prefix collision in environment_short_refs to verify ambiguity detection.
        yield* sql`
          INSERT INTO environment_short_refs (environment_id, code, last_label, last_os, last_machine_kind, updated_at)
          VALUES
            ('env-collide-1', 'abc123aa', 'Box A', 'linux', 'cloud', '2027-01-01T00:00:00.000Z'),
            ('env-collide-2', 'abc123bb', 'Box B', 'linux', 'cloud', '2027-01-01T00:00:00.000Z')
        `;
        const ambiguousFailure = yield* refs
          .expand(scope, { environmentId: "t3://env/abc123" }, HOST_DESCRIPTOR)
          .pipe(Effect.asVoid, Effect.flip);
        expect(ambiguousFailure.code).toBe("invalid_request");
        expect(ambiguousFailure.message).toContain("Ambiguous environment code");

        // 7-char disambiguated prefix resolves cleanly.
        expect(
          yield* refs.expand(scope, { environmentId: "t3://env/abc123a" }, HOST_DESCRIPTOR),
        ).toEqual({ environmentId: "env-collide-1" });

        // RPC readEnvironmentCodes also flags the 6-char prefix as ambiguous.
        const rpcResults = yield* EnvironmentShortRefs.readEnvironmentCodes(
          sql,
          [{ code: "abc123" }, { code: "abc123a" }],
          HOST_DESCRIPTOR,
          Effect.succeed([]),
        );
        expect(rpcResults[0]).toEqual({ status: "ambiguous" });
        expect(rpcResults[1]).toEqual({
          status: "resolved",
          environmentId: "env-collide-1",
          label: "Box A",
          os: "linux",
          machine: "cloud",
          active: false,
        });
      }),
    ),
  );
});
