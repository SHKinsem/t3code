import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- derive ids are synchronous, so the hash must be too.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { randomUuidV4 } from "./randomUuid.ts";

export const IdAllocatorV2Kind = Schema.Literals([
  "command",
  "event",
  "raw_event",
  "project",
  "thread",
  "message",
  "run",
  "run_attempt",
  "node",
  "provider_session",
  "provider_thread",
  "provider_turn",
  "runtime_request",
  "turn_item",
  "checkpoint_scope",
  "checkpoint",
  "context_handoff",
  "context_transfer",
  "plan",
]);
export type IdAllocatorV2Kind = typeof IdAllocatorV2Kind.Type;

export class IdAllocatorV2AllocationError extends Schema.TaggedError<IdAllocatorV2AllocationError>()(
  "IdAllocatorV2AllocationError",
  {
    kind: IdAllocatorV2Kind,
    input: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to allocate orchestration ${this.kind} id.`;
  }
}

export const IdAllocatorV2Error = Schema.Union([IdAllocatorV2AllocationError]);
export type IdAllocatorV2Error = typeof IdAllocatorV2Error.Type;

export interface IdAllocatorV2Allocate {
  readonly command: (input: {
    readonly fixtureName: string;
    readonly commandName: string;
  }) => Effect.Effect<CommandId, IdAllocatorV2Error>;
  readonly event: (input: {
    readonly threadId?: ThreadId;
    readonly commandId?: CommandId;
    readonly providerSessionId?: ProviderSessionId;
  }) => Effect.Effect<EventId, IdAllocatorV2Error>;
  readonly rawEvent: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly method: string | null;
  }) => Effect.Effect<RawEventId, IdAllocatorV2Error>;
  readonly project: (input: {
    readonly fixtureName: string;
  }) => Effect.Effect<ProjectId, IdAllocatorV2Error>;
  readonly thread: (input: {
    readonly fixtureName?: string;
    readonly projectId?: ProjectId;
  }) => Effect.Effect<ThreadId, IdAllocatorV2Error>;
  readonly message: (input: {
    readonly threadId: ThreadId;
    readonly ordinal: number;
  }) => Effect.Effect<MessageId, IdAllocatorV2Error>;
  readonly providerSession: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ProviderSessionId, IdAllocatorV2Error>;
  readonly runtimeRequest: (input: {
    readonly driver: ProviderDriverKind;
    readonly providerTurnId?: ProviderTurnId;
    readonly nativeRequestId?: string;
  }) => Effect.Effect<RuntimeRequestId, IdAllocatorV2Error>;
  readonly checkpointScope: (input: {
    readonly threadId: ThreadId;
    readonly name: string;
  }) => Effect.Effect<CheckpointScopeId, IdAllocatorV2Error>;
  readonly checkpoint: (input: {
    readonly checkpointScopeId: CheckpointScopeId;
    readonly name: string;
  }) => Effect.Effect<CheckpointId, IdAllocatorV2Error>;
  readonly contextHandoff: (input: {
    readonly threadId: ThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
  }) => Effect.Effect<ContextHandoffId, IdAllocatorV2Error>;
  readonly contextTransfer: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly type: string;
  }) => Effect.Effect<ContextTransferId, IdAllocatorV2Error>;
  readonly plan: (input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId;
    readonly driver: ProviderDriverKind;
  }) => Effect.Effect<PlanId, IdAllocatorV2Error>;
}

export interface IdAllocatorV2Derive {
  readonly providerSession: (input: {
    readonly providerInstanceId: ProviderInstanceId;
  }) => ProviderSessionId;
  readonly delegatedTaskNode: (input: { readonly commandId: CommandId }) => NodeId;
  readonly delegatedTaskThread: (input: { readonly commandId: CommandId }) => ThreadId;
  readonly delegatedTaskMessage: (input: { readonly commandId: CommandId }) => MessageId;
  readonly delegatedTaskTurnItem: (input: { readonly commandId: CommandId }) => TurnItemId;
  readonly createdThreadTurnItem: (input: { readonly commandId: CommandId }) => TurnItemId;
  readonly threadFromProviderThread: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeThreadId: string;
    readonly providerInstanceId?: ProviderInstanceId;
  }) => ThreadId;
  readonly subagentThread: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeThreadId: string;
    readonly providerInstanceId?: ProviderInstanceId;
  }) => ThreadId;
  readonly run: (input: { readonly threadId: ThreadId; readonly ordinal: number }) => RunId;
  readonly runAttempt: (input: {
    readonly runId: RunId;
    readonly attemptOrdinal: number;
  }) => RunAttemptId;
  readonly rootNode: (input: { readonly runId: RunId }) => NodeId;
  readonly rootNodeAttempt: (input: {
    readonly runId: RunId;
    readonly attemptOrdinal: number;
  }) => NodeId;
  readonly userTurnItem: (input: { readonly messageId: MessageId }) => TurnItemId;
  readonly runSignalTurnItem: (input: {
    readonly runId: RunId;
    readonly signal: string;
  }) => TurnItemId;
  readonly pendingProviderThread: (input: {
    readonly driver: ProviderDriverKind;
    readonly attemptId: RunAttemptId;
  }) => ProviderThreadId;
  readonly providerThread: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeThreadId: string;
    readonly providerInstanceId?: ProviderInstanceId;
  }) => ProviderThreadId;
  readonly providerTurn: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeTurnId: string;
  }) => ProviderTurnId;
  readonly nodeFromProviderItem: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeItemId: string;
  }) => NodeId;
  readonly messageFromProviderItem: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeItemId: string;
  }) => MessageId;
  readonly turnItemFromProviderItem: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeItemId: string;
  }) => TurnItemId;
  readonly approvalNode: (input: { readonly requestId: RuntimeRequestId }) => NodeId;
  readonly approvalTurnItem: (input: { readonly requestId: RuntimeRequestId }) => TurnItemId;
}

export class IdAllocatorV2 extends Context.Service<
  IdAllocatorV2,
  {
    readonly allocate: IdAllocatorV2Allocate;
    readonly derive: IdAllocatorV2Derive;
  }
>()("@t3tools/provider-core/server/IdAllocator/IdAllocatorV2") {}

const encodePart = (part: string | number): string => encodeURIComponent(String(part));

const joinId = (prefix: string, ...parts: ReadonlyArray<string | number>): string =>
  [prefix, ...parts.map(encodePart)].join(":");

export function deriveThreadFromProviderThread(input: {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly nativeThreadId: string;
}): ThreadId {
  return ThreadId.make(
    joinId(
      "thread",
      "provider",
      input.driver,
      ...(input.providerInstanceId === undefined
        ? []
        : ["provider-instance", input.providerInstanceId]),
      "native-thread",
      input.nativeThreadId,
    ),
  );
}

// Agents quote subagent thread ids back to thread tools, and the native id often
// nests the parent's encoded ids, so hash it to a short stable id instead. Adapters
// re-derive child ids on resume, so a child stored under its legacy id keeps it.
const makeDeriveSubagentThread =
  (legacyThreadIds: ReadonlySet<string>): IdAllocatorV2Derive["subagentThread"] =>
  (input) => {
    const legacy = deriveThreadFromProviderThread(input);
    if (legacyThreadIds.has(legacy)) return legacy;
    const digest = NodeCrypto.createHash("sha256").update(legacy).digest("hex").slice(0, 16);
    return ThreadId.make(`thread:subagent:${digest}`);
  };

function deriveProviderThread(input: {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly nativeThreadId: string;
}): ProviderThreadId {
  return ProviderThreadId.make(
    joinId(
      "provider-thread",
      "provider",
      input.driver,
      ...(input.providerInstanceId === undefined
        ? []
        : ["provider-instance", input.providerInstanceId]),
      "native-thread",
      input.nativeThreadId,
    ),
  );
}

export function deriveReimportedProviderThread(
  providerThreadId: ProviderThreadId,
  threadId: ThreadId,
): ProviderThreadId {
  return ProviderThreadId.make(joinId("provider-thread", "reimport", threadId, providerThreadId));
}

const uuidToCompactToken = (uuid: string): string =>
  Buffer.from(uuid.replaceAll("-", ""), "hex").toString("base64url");

const compactRandomId =
  <Id, Input>(input: {
    readonly kind: IdAllocatorV2Kind;
    readonly prefix: string;
    readonly separator?: ":" | "_" | undefined;
    readonly make: (value: string) => Id;
  }) =>
  (allocationInput: Input): Effect.Effect<Id, IdAllocatorV2Error> =>
    randomUuidV4.pipe(
      Effect.map((uuid) =>
        input.make(`${input.prefix}${input.separator ?? ":"}${uuidToCompactToken(uuid)}`),
      ),
      Effect.mapError(
        (cause) =>
          new IdAllocatorV2AllocationError({
            kind: input.kind,
            input: allocationInput,
            cause,
          }),
      ),
    );

const DELEGATED_TASK_THREAD_PREFIX = "thread:dt:";
const LEGACY_DELEGATED_TASK_THREAD_PREFIX = joinId("thread", "delegated-task", "");
const LEGACY_RUN_PREFIX = "run:thread:";
const LEGACY_RUNTIME_REQUEST_PREFIX = "runtime-request:";

export const isDelegatedTaskThread = (threadId: ThreadId): boolean =>
  threadId.startsWith(DELEGATED_TASK_THREAD_PREFIX) ||
  threadId.startsWith(LEGACY_DELEGATED_TASK_THREAD_PREFIX);

const compactDigest = (key: string) =>
  NodeCrypto.createHash("sha256").update(key).digest("base64url").slice(0, 22);

export function deriveLegacyDelegatedTaskNode(input: { readonly commandId: CommandId }): NodeId {
  return NodeId.make(joinId("node", "delegated-task", input.commandId));
}

export function deriveLegacyRunId(input: {
  readonly threadId: ThreadId;
  readonly ordinal: number;
}): RunId {
  return RunId.make(joinId("run", "thread", input.threadId, "ordinal", input.ordinal));
}

export function deriveLegacyRunSignalTurnItemId(input: {
  readonly runId: RunId;
  readonly signal: string;
}): TurnItemId {
  return TurnItemId.make(joinId("turn-item", "run", input.runId, "signal", input.signal));
}

export function deriveLegacyTurnItemFromProviderItem(input: {
  readonly driver: ProviderDriverKind;
  readonly nativeItemId: string;
}): TurnItemId {
  return TurnItemId.make(
    joinId("turn-item", "provider", input.driver, "native-item", input.nativeItemId),
  );
}

export function deriveLegacyNodeFromProviderItem(input: {
  readonly driver: ProviderDriverKind;
  readonly nativeItemId: string;
}): NodeId {
  return NodeId.make(joinId("node", "provider", input.driver, "native-item", input.nativeItemId));
}

export function deriveLegacyMessageFromProviderItem(input: {
  readonly driver: ProviderDriverKind;
  readonly nativeItemId: string;
}): MessageId {
  return MessageId.make(
    joinId("message", "provider", input.driver, "native-item", input.nativeItemId),
  );
}

export interface LegacyDerivedIdSets {
  readonly subagentThreadIds?: ReadonlySet<string> | undefined;
  readonly runIds?: ReadonlySet<string> | undefined;
  readonly turnItemIds?: ReadonlySet<string> | undefined;
  readonly nodeIds?: ReadonlySet<string> | undefined;
  readonly messageIds?: ReadonlySet<string> | undefined;
}

const makeDerive = (legacy: LegacyDerivedIdSets = {}): IdAllocatorV2Derive => {
  const legacySubagentThreads = legacy.subagentThreadIds ?? new Set<string>();
  const legacyRuns = legacy.runIds ?? new Set<string>();
  const legacyTurnItems = legacy.turnItemIds ?? new Set<string>();
  const legacyNodes = legacy.nodeIds ?? new Set<string>();
  const legacyMessages = legacy.messageIds ?? new Set<string>();

  return {
    providerSession: (input) =>
      ProviderSessionId.make(
        joinId("provider-session", "provider-instance", input.providerInstanceId, "shared"),
      ),
    delegatedTaskNode: (input) => NodeId.make(`node:dt:${compactDigest(input.commandId)}`),
    delegatedTaskThread: (input) =>
      ThreadId.make(`${DELEGATED_TASK_THREAD_PREFIX}${compactDigest(input.commandId)}`),
    delegatedTaskMessage: (input) => MessageId.make(`msg_dt_${compactDigest(input.commandId)}`),
    delegatedTaskTurnItem: (input) => TurnItemId.make(`ti:dt:${compactDigest(input.commandId)}`),
    createdThreadTurnItem: (input) => TurnItemId.make(`ti:ct:${compactDigest(input.commandId)}`),
    threadFromProviderThread: deriveThreadFromProviderThread,
    subagentThread: makeDeriveSubagentThread(legacySubagentThreads),
    // OpenCode re-derives run IDs on resume, so runs stored under their legacy id keep it.
    run: (input) => {
      const legacyId = deriveLegacyRunId(input);
      if (legacyRuns.has(legacyId)) return legacyId;
      return RunId.make(`run:${compactDigest(input.threadId)}:${input.ordinal}`);
    },
    runAttempt: (input) =>
      RunAttemptId.make(joinId("run-attempt", compactDigest(input.runId), input.attemptOrdinal)),
    rootNode: (input) => NodeId.make(joinId("node", "run", compactDigest(input.runId))),
    rootNodeAttempt: (input) =>
      NodeId.make(joinId("node", "run", compactDigest(input.runId), input.attemptOrdinal)),
    // New message IDs (`msg_*`) contain no colons so this stays unencoded while matching stored legacy items.
    userTurnItem: (input) => TurnItemId.make(joinId("turn-item", "message", input.messageId)),
    runSignalTurnItem: (input) => {
      if (input.runId.startsWith(LEGACY_RUN_PREFIX)) {
        return deriveLegacyRunSignalTurnItemId(input);
      }
      return TurnItemId.make(
        `ti:sig:${compactDigest(joinId("run-signal", input.runId, input.signal))}`,
      );
    },
    pendingProviderThread: ({ driver, attemptId }) =>
      ProviderThreadId.make(
        `provider-thread:${compactDigest(joinId("pending", driver, attemptId))}`,
      ),
    providerThread: deriveProviderThread,
    providerTurn: (input) =>
      ProviderTurnId.make(
        joinId("provider-turn", "provider", input.driver, "native-turn", input.nativeTurnId),
      ),
    nodeFromProviderItem: (input) => {
      const legacyId = deriveLegacyNodeFromProviderItem(input);
      if (legacyNodes.has(legacyId)) return legacyId;
      return NodeId.make(
        `nd:p:${compactDigest(joinId("provider-item", input.driver, input.nativeItemId))}`,
      );
    },
    messageFromProviderItem: (input) => {
      const legacyId = deriveLegacyMessageFromProviderItem(input);
      if (legacyMessages.has(legacyId)) return legacyId;
      return MessageId.make(
        `msg_p_${compactDigest(joinId("provider-item", input.driver, input.nativeItemId))}`,
      );
    },
    turnItemFromProviderItem: (input) => {
      const legacyId = deriveLegacyTurnItemFromProviderItem(input);
      if (legacyTurnItems.has(legacyId)) return legacyId;
      return TurnItemId.make(
        `ti:p:${compactDigest(joinId("provider-item", input.driver, input.nativeItemId))}`,
      );
    },
    approvalNode: (input) => {
      if (input.requestId.startsWith(LEGACY_RUNTIME_REQUEST_PREFIX)) {
        return NodeId.make(joinId("node", "runtime-request", input.requestId));
      }
      return NodeId.make(`nd:req:${compactDigest(input.requestId)}`);
    },
    approvalTurnItem: (input) => {
      if (input.requestId.startsWith(LEGACY_RUNTIME_REQUEST_PREFIX)) {
        return TurnItemId.make(joinId("turn-item", "runtime-request", input.requestId));
      }
      return TurnItemId.make(`ti:req:${compactDigest(input.requestId)}`);
    },
  };
};

export const derive: IdAllocatorV2Derive = makeDerive();

const make = Effect.gen(function* () {
  const secureRandom = yield* SecureRandom.SecureRandom;
  // Compact time-ordered IDs omit thread/command prefixes so new event_id index
  // writes stay clustered across threads instead of scattering across B-tree pages.
  const allocateEventId = secureRandom
    .uuidV7()
    .pipe(Effect.map((uuid) => EventId.make(`event:${uuid}`)));

  return IdAllocatorV2.of({
    allocate: {
      command: compactRandomId({
        kind: "command",
        prefix: "cmd",
        make: CommandId.make,
      }),
      event: () => allocateEventId,
      rawEvent: compactRandomId({
        kind: "raw_event",
        prefix: "re",
        make: RawEventId.make,
      }),
      project: compactRandomId({
        kind: "project",
        prefix: "project",
        make: ProjectId.make,
      }),
      thread: compactRandomId({
        kind: "thread",
        prefix: "thread",
        make: ThreadId.make,
      }),
      message: compactRandomId({
        kind: "message",
        prefix: "msg",
        separator: "_",
        make: MessageId.make,
      }),
      providerSession: compactRandomId({
        kind: "provider_session",
        prefix: "ps",
        make: ProviderSessionId.make,
      }),
      runtimeRequest: compactRandomId({
        kind: "runtime_request",
        prefix: "req",
        make: RuntimeRequestId.make,
      }),
      checkpointScope: (input) =>
        Effect.succeed(
          CheckpointScopeId.make(
            joinId("checkpoint-scope", "thread", input.threadId, "name", input.name),
          ),
        ),
      checkpoint: (input) =>
        Effect.succeed(
          CheckpointId.make(
            joinId("checkpoint", "scope", input.checkpointScopeId, "name", input.name),
          ),
        ),
      contextHandoff: compactRandomId({
        kind: "context_handoff",
        prefix: "ch",
        make: ContextHandoffId.make,
      }),
      contextTransfer: compactRandomId({
        kind: "context_transfer",
        prefix: "ct",
        make: ContextTransferId.make,
      }),
      plan: compactRandomId({
        kind: "plan",
        prefix: "plan",
        make: PlanId.make,
      }),
    },
    derive,
  });
});

export const layer = Layer.effect(IdAllocatorV2, make);

/** For adapters: entities already stored under legacy derived ids keep those ids when re-derived. */
export const layerWithLegacyIds = (
  legacy: LegacyDerivedIdSets,
): Layer.Layer<IdAllocatorV2, never, SecureRandom.SecureRandom> =>
  Layer.effect(
    IdAllocatorV2,
    Effect.gen(function* () {
      const base = yield* IdAllocatorV2;
      return IdAllocatorV2.of({
        allocate: base.allocate,
        derive: makeDerive(legacy),
      });
    }),
  ).pipe(Layer.provide(layer));

/** For adapters: subagent threads already stored under a legacy derived id keep that id. */
export const layerWithLegacySubagentThreads = (
  legacyThreadIds: ReadonlySet<string>,
): Layer.Layer<IdAllocatorV2, never, SecureRandom.SecureRandom> =>
  layerWithLegacyIds({ subagentThreadIds: legacyThreadIds });
