import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isEnvironmentMachineKind,
  type EnvironmentMachineKind,
  type ExecutionEnvironmentDescriptor,
  type ExecutionEnvironmentPlatformArch,
  type ExecutionEnvironmentPlatformOs,
} from "@t3tools/contracts/environment";
import type {
  EnvironmentCodeQuery,
  EnvironmentCodeResult,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError, PeerLinkName, PeerLinkStatus } from "@t3tools/contracts/peerLink";
import { envCode, parseShortEnvId, shortEnvLink, uniqueEnvCode } from "@t3tools/shared/envShortId";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

export interface EnvironmentShortRefSeed {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly os?: ExecutionEnvironmentPlatformOs | null | undefined;
  readonly arch?: ExecutionEnvironmentPlatformArch | null | undefined;
  readonly machine?: EnvironmentMachineKind | null | undefined;
}

export interface IssuedEnvironmentCode {
  readonly environmentId: EnvironmentId;
  readonly shortCode: string;
  readonly link: string;
  readonly label: string;
  readonly os?: ExecutionEnvironmentPlatformOs | undefined;
  readonly arch?: ExecutionEnvironmentPlatformArch | undefined;
  readonly machine?: EnvironmentMachineKind | undefined;
}

interface StoredEnvironmentShortRefRow {
  readonly environmentId: EnvironmentId;
  readonly code: string;
  readonly lastLabel: string;
  readonly lastOs: string | null;
  readonly lastArch: string | null;
  readonly lastMachineKind: string | null;
}

interface PeerLinkTableRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly expiresAt: string;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const OS_VALUES: ReadonlySet<string> = new Set<ExecutionEnvironmentPlatformOs>([
  "darwin",
  "linux",
  "windows",
  "unknown",
]);

const ARCH_VALUES: ReadonlySet<string> = new Set<ExecutionEnvironmentPlatformArch>([
  "arm64",
  "x64",
  "other",
]);

function parseOs(value: string | null | undefined): ExecutionEnvironmentPlatformOs | undefined {
  return value && OS_VALUES.has(value) ? (value as ExecutionEnvironmentPlatformOs) : undefined;
}

function parseArch(value: string | null | undefined): ExecutionEnvironmentPlatformArch | undefined {
  return value && ARCH_VALUES.has(value) ? (value as ExecutionEnvironmentPlatformArch) : undefined;
}

function parseMachine(value: string | null | undefined): EnvironmentMachineKind | undefined {
  return value && isEnvironmentMachineKind(value) ? value : undefined;
}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const linkedEnvironmentsOffDefault = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not read environment references.",
  });

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hrefOf = (value: string) => /^\[.*?\]\((\S+)\)$/u.exec(value)?.[1] ?? value;

function isShortEnvCandidate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return parseShortEnvId(hrefOf(value.trim())) !== undefined;
}

function parseJsonObject(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return record(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function targetHasEnvReference(target: unknown): boolean {
  if (typeof target === "string") {
    const parsed = parseJsonObject(target);
    return parsed !== undefined && isShortEnvCandidate(parsed.environmentId);
  }
  return record(target) && isShortEnvCandidate(target.environmentId);
}

/** Fast check for whether an MCP tool payload contains any environment short code candidate. */
export function hasEnvironmentReference(params: unknown): boolean {
  if (!record(params)) return false;
  if (isShortEnvCandidate(params.environmentId)) return true;
  if (isShortEnvCandidate(params.artifactEnvironmentId)) return true;
  if (targetHasEnvReference(params.target)) return true;
  if (Array.isArray(params.threads)) {
    for (const thread of params.threads) {
      if (record(thread) && targetHasEnvReference(thread.target)) return true;
    }
  }
  return false;
}

export const upsertEnvironmentShortRefs = Effect.fn(
  "EnvironmentShortRefs.upsertEnvironmentShortRefs",
)(function* (sql: SqlClient.SqlClient, entries: readonly EnvironmentShortRefSeed[]) {
  if (entries.length === 0) return;
  const deduped = new Map<EnvironmentId, EnvironmentShortRefSeed>();
  for (const entry of entries) {
    const existing = deduped.get(entry.environmentId);
    deduped.set(entry.environmentId, {
      environmentId: entry.environmentId,
      label: entry.label || existing?.label || entry.environmentId,
      os: entry.os ?? existing?.os ?? null,
      arch: entry.arch ?? existing?.arch ?? null,
      machine: entry.machine ?? existing?.machine ?? null,
    });
  }
  const now = DateTime.formatIso(yield* DateTime.now);
  const payload = [...deduped.values()].map((entry) => ({
    environmentId: entry.environmentId,
    code: envCode(entry.environmentId),
    lastLabel: entry.label,
    lastOs: entry.os ?? null,
    lastArch: entry.arch ?? null,
    lastMachineKind: entry.machine ?? null,
    updatedAt: now,
  }));
  yield* sql`
    INSERT INTO environment_short_refs (
      environment_id, code, last_label, last_os, last_arch, last_machine_kind, updated_at
    )
    SELECT
      value->>'environmentId',
      value->>'code',
      value->>'lastLabel',
      value->>'lastOs',
      value->>'lastArch',
      value->>'lastMachineKind',
      value->>'updatedAt'
    FROM json_each(${encodeJson(payload)})
    WHERE true
    ON CONFLICT (environment_id) DO UPDATE SET
      code = excluded.code,
      last_label = excluded.last_label,
      last_os = COALESCE(excluded.last_os, environment_short_refs.last_os),
      last_arch = COALESCE(excluded.last_arch, environment_short_refs.last_arch),
      last_machine_kind = COALESCE(excluded.last_machine_kind, environment_short_refs.last_machine_kind),
      updated_at = excluded.updated_at
  `;
});

const readPeerLinkTableRows = (sql: SqlClient.SqlClient) =>
  sql<PeerLinkTableRow>`
    SELECT environment_id AS environmentId, label, expires_at AS expiresAt
    FROM peer_environment_links
  `.pipe(Effect.orElseSucceed(() => [] as readonly PeerLinkTableRow[]));

const seedKnownEnvironments = Effect.fn("EnvironmentShortRefs.seedKnownEnvironments")(function* (
  sql: SqlClient.SqlClient,
  host?: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform"> | undefined,
  extra?: readonly EnvironmentShortRefSeed[] | undefined,
) {
  const peerRows = yield* readPeerLinkTableRows(sql);
  const seeds: EnvironmentShortRefSeed[] = [];
  if (host !== undefined) {
    seeds.push({
      environmentId: host.environmentId,
      label: host.label,
      os: host.platform.os,
      arch: host.platform.arch,
      machine: host.platform.machine ?? null,
    });
  }
  for (const peer of peerRows) {
    seeds.push({
      environmentId: peer.environmentId,
      label: peer.label,
    });
  }
  if (extra !== undefined) {
    for (const item of extra) seeds.push(item);
  }
  yield* upsertEnvironmentShortRefs(sql, seeds);
});

/**
 * Seeds the host and peer links, then issues collision-free 6–8 char short codes
 * against the full historical `environment_short_refs` set.
 */
export const issueEnvironmentCodes = Effect.fn("EnvironmentShortRefs.issueEnvironmentCodes")(
  function* (
    sql: SqlClient.SqlClient,
    host?: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform"> | undefined,
    extra?: readonly EnvironmentShortRefSeed[] | undefined,
  ) {
    yield* seedKnownEnvironments(sql, host, extra);
    const rows = yield* sql<StoredEnvironmentShortRefRow>`
      SELECT
        environment_id AS environmentId,
        code,
        last_label AS lastLabel,
        last_os AS lastOs,
        last_arch AS lastArch,
        last_machine_kind AS lastMachineKind
      FROM environment_short_refs
    `;
    const issued = new Map<EnvironmentId, IssuedEnvironmentCode>();
    for (const row of rows) {
      const otherCodes = rows
        .filter((candidate) => candidate.environmentId !== row.environmentId)
        .map((candidate) => candidate.code);
      const shortCode = uniqueEnvCode(row.code, otherCodes) ?? row.code;
      const os = parseOs(row.lastOs);
      const arch = parseArch(row.lastArch);
      const machine = parseMachine(row.lastMachineKind);
      issued.set(row.environmentId, {
        environmentId: row.environmentId,
        shortCode,
        link: shortEnvLink(shortCode),
        label: row.lastLabel,
        ...(os === undefined ? {} : { os }),
        ...(arch === undefined ? {} : { arch }),
        ...(machine === undefined ? {} : { machine }),
      });
    }
    return issued;
  },
);

/**
 * Computes the current host's unique short code (6–8 chars). Falls back to the
 * 6-char deterministic prefix when SQLite is unavailable.
 */
export const resolveHostShortCode = Effect.fn("EnvironmentShortRefs.resolveHostShortCode")(
  function* (
    sql: SqlClient.SqlClient | undefined,
    host: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform">,
  ) {
    const fallback = envCode(host.environmentId).slice(0, 6);
    if (sql === undefined) return fallback;
    const issued = yield* issueEnvironmentCodes(sql, host).pipe(
      Effect.orElseSucceed(() => new Map<EnvironmentId, IssuedEnvironmentCode>()),
    );
    return issued.get(host.environmentId)?.shortCode ?? fallback;
  },
);

/**
 * Resolves batched `orchestration.resolveEnvironmentCodes` queries from the host's
 * live descriptor, active peer links, and historical `environment_short_refs` snapshots.
 * Never performs outbound network probes.
 */
export const readEnvironmentCodes = Effect.fn("EnvironmentShortRefs.readEnvironmentCodes")(
  function* (
    sql: SqlClient.SqlClient,
    queries: readonly EnvironmentCodeQuery[],
    host: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform">,
    peers: Effect.Effect<readonly PeerLinkName[], PeerLinkError>,
    wakeCommandEnvironmentIds: ReadonlySet<string> = new Set(),
  ) {
    const results: EnvironmentCodeResult[] = queries.map(() => ({ status: "not_found" }));
    if (queries.length === 0) return results;

    const activePeers = yield* peers.pipe(
      Effect.orElseSucceed(() => [] as readonly PeerLinkName[]),
    );
    const peerById = new Map(activePeers.map((peer) => [peer.environmentId, peer]));

    // Keep host and active peers fresh in snapshots without failing read-only queries.
    yield* seedKnownEnvironments(
      sql,
      host,
      activePeers.map((peer) => ({ environmentId: peer.environmentId, label: peer.label })),
    ).pipe(Effect.ignore);

    const peerRows = yield* readPeerLinkTableRows(sql);
    const now = yield* DateTime.now;
    const expiredPeers = new Set<string>();
    for (const row of peerRows) {
      const parsed = DateTime.make(row.expiresAt);
      if (parsed._tag === "Some" && DateTime.isLessThanOrEqualTo(parsed.value, now)) {
        expiredPeers.add(row.environmentId);
      }
    }

    const indexed = queries.map((query, index) => ({ index, code: query.code }));
    const rows = yield* sql<{
      idx: number;
      environmentId: EnvironmentId;
      lastLabel: string;
      lastOs: string | null;
      lastMachineKind: string | null;
    }>`
    SELECT
      q.value->>'index' AS idx,
      r.environment_id AS environmentId,
      r.last_label AS lastLabel,
      r.last_os AS lastOs,
      r.last_machine_kind AS lastMachineKind
    FROM json_each(${encodeJson(indexed)}) q
    CROSS JOIN environment_short_refs r
    WHERE r.code BETWEEN q.value->>'code' AND (q.value->>'code') || 'zz'
  `;

    const seen = new Set<number>();
    for (const row of rows) {
      const idx = Number(row.idx);
      if (seen.has(idx)) {
        results[idx] = { status: "ambiguous" };
        continue;
      }
      seen.add(idx);
      if (row.environmentId === host.environmentId) {
        results[idx] = {
          status: "resolved",
          environmentId: host.environmentId,
          label: host.label,
          os: host.platform.os,
          ...(host.platform.machine === undefined ? {} : { machine: host.platform.machine }),
          active: true,
        };
        continue;
      }
      const os = parseOs(row.lastOs);
      const machine = parseMachine(row.lastMachineKind);
      const activePeer = peerById.get(row.environmentId);
      const hasWakeCommand = wakeCommandEnvironmentIds.has(row.environmentId);
      if (activePeer !== undefined) {
        const peerStatus: PeerLinkStatus | undefined = expiredPeers.has(row.environmentId)
          ? "expired"
          : undefined;
        results[idx] = {
          status: "resolved",
          environmentId: row.environmentId,
          label: activePeer.label || row.lastLabel,
          ...(os === undefined ? {} : { os }),
          ...(machine === undefined ? {} : { machine }),
          active: true,
          ...(peerStatus === undefined ? {} : { peerStatus }),
          ...(hasWakeCommand ? { hasWakeCommand: true } : {}),
        };
        continue;
      }
      results[idx] = {
        status: "resolved",
        environmentId: row.environmentId,
        label: row.lastLabel,
        ...(os === undefined ? {} : { os }),
        ...(machine === undefined ? {} : { machine }),
        active: false,
        ...(hasWakeCommand ? { hasWakeCommand: true } : {}),
      };
    }
    return results;
  },
);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const hasExactKnownEnvironment = Effect.fn("EnvironmentShortRefs.hasExactKnownEnvironment")(
    function* (environmentId: string) {
      const rows = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found FROM peer_environment_links WHERE environment_id = ${environmentId}
        UNION ALL
        SELECT 1 AS found FROM environment_short_refs WHERE environment_id = ${environmentId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as readonly { readonly found: number }[]));
      return rows.length > 0;
    },
  );

  const resolveOne = Effect.fn("EnvironmentShortRefs.resolveOne")(function* (
    scope: McpInvocationScope,
    raw: string,
    host?: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform"> | undefined,
    linkedEnvironmentsOff: OrchestratorMcpFailure = linkedEnvironmentsOffDefault,
  ) {
    const trimmed = raw.trim();
    const href = hrefOf(trimmed);
    const short = parseShortEnvId(href);
    if (short === undefined) return raw;

    const isExplicitEnvLink = /^t3:\/\/env\//i.test(href) || href !== trimmed;
    if (scope.linkedEnvironments === false) {
      if (!isExplicitEnvLink && trimmed === scope.environmentId) {
        return raw;
      }
      if (envCode(scope.environmentId).startsWith(short.code)) {
        return scope.environmentId;
      }
      // Refuse every non-local short code identically without touching SQLite so callers cannot probe peer codes.
      return yield* linkedEnvironmentsOff;
    }

    if (!isExplicitEnvLink) {
      // Preserve literal environment IDs that happen to be 6–8 alphanumeric characters.
      if (trimmed === scope.environmentId || (yield* hasExactKnownEnvironment(trimmed))) {
        return raw;
      }
    }

    const hostSeed: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform"> =
      host ?? {
        environmentId: scope.environmentId,
        label: scope.environmentId,
        platform: { os: "unknown", arch: "other" },
      };
    yield* seedKnownEnvironments(sql, hostSeed).pipe(Effect.mapError(unavailable));

    const rows = yield* sql<{ readonly environmentId: EnvironmentId }>`
      SELECT environment_id AS environmentId
      FROM environment_short_refs
      WHERE code GLOB ${short.code + "*"}
      LIMIT 2
    `.pipe(Effect.mapError(unavailable));

    if (rows.length > 1) {
      return yield* invalid(
        "Ambiguous environment code. Use the longer code from t3_environment_links or the full environmentId.",
      );
    }
    if (rows.length === 0) {
      return yield* invalid(
        "Unknown environment code. Check t3_environment_links for valid environment codes.",
      );
    }
    return rows[0]!.environmentId;
  });

  const expandTarget = Effect.fn("EnvironmentShortRefs.expandTarget")(function* (
    scope: McpInvocationScope,
    target: unknown,
    host?: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform"> | undefined,
    linkedEnvironmentsOff?: OrchestratorMcpFailure,
  ) {
    if (typeof target === "string") {
      const parsed = parseJsonObject(target);
      if (parsed === undefined || !isShortEnvCandidate(parsed.environmentId)) return target;
      const expandedId = yield* resolveOne(
        scope,
        parsed.environmentId,
        host,
        linkedEnvironmentsOff,
      );
      return encodeJson({ ...parsed, environmentId: expandedId });
    }
    if (!record(target) || !isShortEnvCandidate(target.environmentId)) return target;
    return {
      ...target,
      environmentId: yield* resolveOne(scope, target.environmentId, host, linkedEnvironmentsOff),
    };
  });

  const expand = Effect.fn("EnvironmentShortRefs.expand")(function* (
    scope: McpInvocationScope,
    params: unknown,
    host?: Pick<ExecutionEnvironmentDescriptor, "environmentId" | "label" | "platform"> | undefined,
    linkedEnvironmentsOff?: OrchestratorMcpFailure,
  ) {
    if (!record(params)) return params;
    const output: Record<string, unknown> = { ...params };
    if (isShortEnvCandidate(output.environmentId)) {
      output.environmentId = yield* resolveOne(
        scope,
        output.environmentId,
        host,
        linkedEnvironmentsOff,
      );
    }
    if (isShortEnvCandidate(output.artifactEnvironmentId)) {
      output.artifactEnvironmentId = yield* resolveOne(
        scope,
        output.artifactEnvironmentId,
        host,
        linkedEnvironmentsOff,
      );
    }
    if (targetHasEnvReference(output.target)) {
      output.target = yield* expandTarget(scope, output.target, host, linkedEnvironmentsOff);
    }
    if (Array.isArray(output.threads)) {
      const nextThreads: unknown[] = [];
      let changed = false;
      for (const item of output.threads) {
        if (record(item) && targetHasEnvReference(item.target)) {
          nextThreads.push({
            ...item,
            target: yield* expandTarget(scope, item.target, host, linkedEnvironmentsOff),
          });
          changed = true;
        } else {
          nextThreads.push(item);
        }
      }
      if (changed) output.threads = nextThreads;
    }
    return output;
  });

  return { expand };
});
