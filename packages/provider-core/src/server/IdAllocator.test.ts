import {
  CommandId,
  ProviderSessionId,
  ThreadId,
  MessageId,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "./IdAllocator.ts";

const EVENT_UUID_V7 = /^event:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("keeps recovery keys stable and generates compact non-encoded ids for new runs, attempts, roots and provider threads", () => {
  const { derive } = IdAllocator;
  const driver = ProviderDriverKind.make("replay");
  const threadId = ThreadId.make(`thread:provider:${"a".repeat(200)}`);
  const runId = derive.run({ threadId, ordinal: 1 });
  assert.match(runId, /^run:[A-Za-z0-9_-]{22}:1$/);
  assert.notInclude(runId, "%");
  const nativeThreadId = `pending:${runId}`;
  assert.equal(
    derive.providerThread({ driver, nativeThreadId }),
    `provider-thread:provider:replay:native-thread:${encodeURIComponent(nativeThreadId)}`,
  );

  const nextRunId = derive.run({ threadId, ordinal: 2 });
  const attempts = [
    derive.runAttempt({ runId, attemptOrdinal: 1 }),
    derive.runAttempt({ runId, attemptOrdinal: 2 }),
    derive.runAttempt({ runId: nextRunId, attemptOrdinal: 1 }),
  ];
  const ids = [
    runId,
    nextRunId,
    ...attempts,
    ...attempts.map((attemptId) => derive.pendingProviderThread({ driver, attemptId })),
    derive.rootNode({ runId }),
    derive.rootNodeAttempt({ runId, attemptOrdinal: 2 }),
    derive.rootNodeAttempt({ runId, attemptOrdinal: 3 }),
    derive.rootNode({ runId: nextRunId }),
  ];
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.isAtMost(id.length, 40);
});

it.effect("allocates compact monotonic UUIDv7 event ids across contexts", () =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const allocate = ids.allocate.event({
      threadId: ThreadId.make("thread:z"),
      commandId: CommandId.make("command:z"),
      providerSessionId: ProviderSessionId.make("provider-session:z"),
    });

    const first = yield* allocate;
    const second = yield* allocate;
    yield* TestClock.adjust("1 millis");
    const third = yield* ids.allocate.event({
      threadId: ThreadId.make("thread:a"),
    });

    assert.match(first, EVENT_UUID_V7);
    assert.isTrue(first < second && second < third);
  }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);

it.effect(
  "shrinks newly generated internal task/run/item/transfer ids by >= 60% without nested URL encoding",
  () =>
    Effect.gen(function* () {
      const ids = yield* IdAllocator.IdAllocatorV2;
      const driver = ProviderDriverKind.make("codex");
      const longCommandId = CommandId.make(
        "command:mcp:thread%3Adelegated-task%3Acommand%253Amcp%253Asession%253A019f1000-0000-7000-8000-000000000001:delegate-task:req-019f1000-0000-7000-8000-000000000002",
      );
      const parentThreadId = ThreadId.make(
        `thread:delegated-task:${encodeURIComponent(longCommandId)}`,
      );
      const childThreadId = ids.derive.delegatedTaskThread({ commandId: longCommandId });
      const taskNodeId = ids.derive.delegatedTaskNode({ commandId: longCommandId });
      const taskMessageId = ids.derive.delegatedTaskMessage({ commandId: longCommandId });
      const taskTurnItemId = ids.derive.delegatedTaskTurnItem({ commandId: longCommandId });
      const createdThreadTurnItemId = ids.derive.createdThreadTurnItem({
        commandId: longCommandId,
      });
      const runId = ids.derive.run({ threadId: childThreadId, ordinal: 1 });
      const allocatedMessageId = yield* ids.allocate.message({
        threadId: childThreadId,
        ordinal: 1,
      });
      const userTurnItemId = ids.derive.userTurnItem({ messageId: allocatedMessageId });
      const handoffId = yield* ids.allocate.contextHandoff({
        threadId: childThreadId,
        fromProviderInstanceId: ProviderInstanceId.make("codex-primary"),
        toProviderInstanceId: ProviderInstanceId.make("antigravity-primary"),
      });
      const transferId = yield* ids.allocate.contextTransfer({
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        type: "subagent_result",
      });
      const runSignalId = ids.derive.runSignalTurnItem({
        runId,
        signal: `context-handoff:${handoffId}`,
      });
      const nativeItemId = `provider-thread:provider:codex:native-thread:019f1000-0000-7000-8000-000000000001:call_019f1000-0000-7000-8000-000000000009:item_019f1000`;
      const providerTurnItemId = ids.derive.turnItemFromProviderItem({ driver, nativeItemId });
      const providerNodeId = ids.derive.nodeFromProviderItem({ driver, nativeItemId });
      const providerMessageId = ids.derive.messageFromProviderItem({ driver, nativeItemId });
      const runtimeRequestId = yield* ids.allocate.runtimeRequest({
        driver,
        nativeRequestId: "approval:tool_call_1234567890",
      });
      const approvalNodeId = ids.derive.approvalNode({ requestId: runtimeRequestId });
      const approvalTurnItemId = ids.derive.approvalTurnItem({ requestId: runtimeRequestId });

      const newIds = [
        taskNodeId,
        childThreadId,
        taskMessageId,
        taskTurnItemId,
        createdThreadTurnItemId,
        runId,
        allocatedMessageId,
        userTurnItemId,
        handoffId,
        transferId,
        runSignalId,
        providerTurnItemId,
        providerNodeId,
        providerMessageId,
        runtimeRequestId,
        approvalNodeId,
        approvalTurnItemId,
      ];

      for (const id of newIds) {
        assert.notInclude(id, "%25253A");
        assert.notInclude(id, "%253A");
        assert.notInclude(id, "%3A");
        assert.notInclude(id, "%");
      }

      assert.isTrue(IdAllocator.isDelegatedTaskThread(childThreadId));
      assert.isTrue(IdAllocator.isDelegatedTaskThread(parentThreadId));

      // Compare against the legacy encoded lengths for the exact same entity chain.
      const legacyTaskNode = IdAllocator.deriveLegacyDelegatedTaskNode({
        commandId: longCommandId,
      });
      assert.equal(legacyTaskNode, `node:delegated-task:${encodeURIComponent(longCommandId)}`);
      const legacyChildThread = `thread:delegated-task:${encodeURIComponent(longCommandId)}`;
      const legacyTaskMessage = `message:delegated-task:${encodeURIComponent(longCommandId)}`;
      const legacyTaskTurnItem = `turn-item:delegated-task:${encodeURIComponent(longCommandId)}`;
      const legacyCreatedTurnItem = `turn-item:created-thread:${encodeURIComponent(longCommandId)}`;
      const legacyRun = IdAllocator.deriveLegacyRunId({
        threadId: legacyChildThread as ThreadId,
        ordinal: 1,
      });
      const legacyAllocatedMessage = `message:thread:${encodeURIComponent(legacyChildThread)}:ordinal:1:00000000-0000-4000-8000-000000000001`;
      const legacyUserTurnItem = `turn-item:message:${encodeURIComponent(legacyAllocatedMessage)}`;
      const legacyHandoff = `context-handoff:thread:${encodeURIComponent(legacyChildThread)}:from-provider-instance:codex-primary:to-provider-instance:antigravity-primary:00000000-0000-4000-8000-000000000002`;
      const legacyTransfer = `context-transfer:type:subagent_result:source-thread:${encodeURIComponent(legacyChildThread)}:target-thread:${encodeURIComponent(parentThreadId)}:00000000-0000-4000-8000-000000000003`;
      const legacyRunSignal = IdAllocator.deriveLegacyRunSignalTurnItemId({
        runId: legacyRun,
        signal: `context-handoff:${legacyHandoff}`,
      });
      const legacyProviderTurnItem = IdAllocator.deriveLegacyTurnItemFromProviderItem({
        driver,
        nativeItemId,
      });
      const legacyProviderNode = IdAllocator.deriveLegacyNodeFromProviderItem({
        driver,
        nativeItemId,
      });
      const legacyProviderMessage = IdAllocator.deriveLegacyMessageFromProviderItem({
        driver,
        nativeItemId,
      });
      const legacyRuntimeRequest = `runtime-request:provider:codex:native-request:${encodeURIComponent("approval:tool_call_1234567890")}:00000000-0000-4000-8000-000000000004`;
      const legacyApprovalNode = `node:runtime-request:${encodeURIComponent(legacyRuntimeRequest)}`;
      const legacyApprovalTurnItem = `turn-item:runtime-request:${encodeURIComponent(legacyRuntimeRequest)}`;

      const legacyIds = [
        legacyTaskNode,
        legacyChildThread,
        legacyTaskMessage,
        legacyTaskTurnItem,
        legacyCreatedTurnItem,
        legacyRun,
        legacyAllocatedMessage,
        legacyUserTurnItem,
        legacyHandoff,
        legacyTransfer,
        legacyRunSignal,
        legacyProviderTurnItem,
        legacyProviderNode,
        legacyProviderMessage,
        legacyRuntimeRequest,
        legacyApprovalNode,
        legacyApprovalTurnItem,
      ];

      const oldMean = legacyIds.reduce((sum, id) => sum + id.length, 0) / legacyIds.length;
      const newMean = newIds.reduce((sum, id) => sum + id.length, 0) / newIds.length;
      const reduction = 1 - newMean / oldMean;
      assert.isAtLeast(
        reduction,
        0.6,
        `Expected >= 60% mean ID length reduction, got ${(reduction * 100).toFixed(1)}% (${oldMean.toFixed(1)} -> ${newMean.toFixed(1)})`,
      );
    }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);

it.effect(
  "preserves legacy derived ids when configured via layerWithLegacyIds or legacy parent ids",
  () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const threadId = ThreadId.make("thread:legacy-resume");
      const legacyRun = IdAllocator.deriveLegacyRunId({ threadId, ordinal: 3 });
      const legacyItem = IdAllocator.deriveLegacyTurnItemFromProviderItem({
        driver,
        nativeItemId: "native:item-42",
      });
      const legacyNode = IdAllocator.deriveLegacyNodeFromProviderItem({
        driver,
        nativeItemId: "native:item-42",
      });
      const legacyMessage = IdAllocator.deriveLegacyMessageFromProviderItem({
        driver,
        nativeItemId: "native:item-42",
      });

      const ids = yield* IdAllocator.IdAllocatorV2.pipe(
        Effect.provide(
          IdAllocator.layerWithLegacyIds({
            runIds: new Set([legacyRun]),
            turnItemIds: new Set([legacyItem]),
            nodeIds: new Set([legacyNode]),
            messageIds: new Set([legacyMessage]),
          }).pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        ),
      );

      assert.equal(ids.derive.run({ threadId, ordinal: 3 }), legacyRun);
      assert.match(ids.derive.run({ threadId, ordinal: 4 }), /^run:[A-Za-z0-9_-]{22}:4$/);
      assert.equal(
        ids.derive.turnItemFromProviderItem({ driver, nativeItemId: "native:item-42" }),
        legacyItem,
      );
      assert.match(
        ids.derive.turnItemFromProviderItem({ driver, nativeItemId: "native:item-43" }),
        /^ti:p:[A-Za-z0-9_-]{22}$/,
      );
      assert.equal(
        ids.derive.nodeFromProviderItem({ driver, nativeItemId: "native:item-42" }),
        legacyNode,
      );
      assert.equal(
        ids.derive.messageFromProviderItem({ driver, nativeItemId: "native:item-42" }),
        legacyMessage,
      );
      assert.match(
        ids.derive.messageFromProviderItem({ driver, nativeItemId: "native:item-43" }),
        /^msg_p_[A-Za-z0-9_-]{22}$/,
      );

      // Signals/approvals/messages derived from legacy parent IDs keep their legacy derived keys.
      assert.equal(
        ids.derive.runSignalTurnItem({ runId: legacyRun, signal: "interrupt-result" }),
        IdAllocator.deriveLegacyRunSignalTurnItemId({
          runId: legacyRun,
          signal: "interrupt-result",
        }),
      );
      const legacyReq = RuntimeRequestId.make("runtime-request:provider:codex:legacy-uuid");
      assert.equal(
        ids.derive.approvalTurnItem({ requestId: legacyReq }),
        `turn-item:runtime-request:${encodeURIComponent(legacyReq)}`,
      );
      const legacyMsg = MessageId.make("message:thread:thread%3A1:ordinal:1:uuid");
      assert.equal(
        ids.derive.userTurnItem({ messageId: legacyMsg }),
        `turn-item:message:${encodeURIComponent(legacyMsg)}`,
      );
      const shortRun = RunId.make("run:abcdefghijklmnopqrstuv:1");
      assert.match(
        ids.derive.runSignalTurnItem({ runId: shortRun, signal: "interrupt-result" }),
        /^ti:sig:[A-Za-z0-9_-]{22}$/,
      );
    }),
);
