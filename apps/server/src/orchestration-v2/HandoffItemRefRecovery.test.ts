import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  compactHandoffItemRef,
  handoffCoverage,
  historicalMessage,
  isHandoffItemRef,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeRun,
  makeThread,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect(
  "recovers omitted short IDs and legacy long encoded IDs via both iref and full itemId in local and forked timelines",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-12-23T00:00:00.000Z");
      const driver = ProviderDriverKind.make("codex");

      const parentThreadId = ThreadId.make("thread:handoff-recovery-parent");
      const parentRunId = RunId.make("run:handoff-recovery-1");
      const shortItemId = IdAllocator.derive.turnItemFromProviderItem({
        driver,
        nativeItemId: "call_short_recovery_item",
      });
      const legacyLongItemId = TurnItemId.make(
        `turn-item:provider:codex:native-item:provider-thread%25253Aprovider%25253Acodex%25253Anative-thread%25253A019f1000-0000-7000-8000-000000000001%25253Acall_${"x".repeat(90)}`,
      );
      const compactLegacyRef = TurnItemId.make(compactHandoffItemRef(legacyLongItemId));

      assert.isTrue(isHandoffItemRef(compactLegacyRef));
      assert.strictEqual(compactHandoffItemRef(shortItemId), shortItemId);

      const parentThread = makeThread(parentThreadId, now);
      const parentRun = makeRun(parentThreadId, parentRunId, now, { ordinal: 1 });
      const shortItem = makeTurnItem(parentThreadId, shortItemId, now, {
        type: "assistant_message",
        runId: parentRunId,
        ordinal: 1,
        messageId: MessageId.make("msg_short_recovery"),
        text: "SHORT_ITEM_RECOVERY_PAYLOAD",
        streaming: false,
      });
      const legacyLongItem = makeTurnItem(parentThreadId, legacyLongItemId, now, {
        type: "assistant_message",
        runId: parentRunId,
        ordinal: 2,
        messageId: MessageId.make("message:legacy:long:payload"),
        text: `LEGACY_LONG_RECOVERY_PAYLOAD ${"z".repeat(4_000)}`,
        streaming: false,
      });

      yield* store.apply(threadCreatedEvent("event:parent:thread", parentThread, now));
      yield* store.apply(runEvent("event:parent:run", "run.created", parentRun, now));
      yield* store.apply(turnItemUpdatedEvent("event:parent:item-short", shortItem, now));
      yield* store.apply(turnItemUpdatedEvent("event:parent:item-legacy", legacyLongItem, now));

      // Budget forces legacyLongItem to be omitted and listed via compact iref in selected.context.
      const coverage = handoffCoverage({
        threadId: parentThreadId,
        coveredRunOrdinals: { from: 1, to: 1 },
        items: [shortItem, legacyLongItem],
      });
      const selected = selectHistory({
        messages: [historicalMessage(shortItem)!, historicalMessage(legacyLongItem)!],
        coverage,
        budget: 2_000,
      });
      assert.deepStrictEqual(selected.omittedItemIds, [legacyLongItemId]);
      assert.include(selected.context, compactLegacyRef);
      assert.notInclude(selected.context, legacyLongItemId);

      // Local timeline lookup succeeds with: (1) new short ID, (2) compact iref, (3) full legacy ID.
      const byShort = yield* store.getTimelinePage(parentThreadId, {
        view: "activity",
        itemId: shortItemId,
        limit: 10,
      });
      assert.lengthOf(byShort.items, 1);
      assert.strictEqual(byShort.items[0]?.sourceItemId, shortItemId);

      const byCompactRef = yield* store.getTimelinePage(parentThreadId, {
        view: "activity",
        itemId: compactLegacyRef,
        limit: 10,
      });
      assert.lengthOf(byCompactRef.items, 1);
      assert.strictEqual(byCompactRef.items[0]?.sourceItemId, legacyLongItemId);
      assert.strictEqual(
        byCompactRef.items[0]?.item.type === "assistant_message"
          ? byCompactRef.items[0].item.text
          : "",
        legacyLongItem.text,
      );

      const byLegacyFull = yield* store.getTimelinePage(parentThreadId, {
        view: "activity",
        itemId: legacyLongItemId,
        limit: 10,
      });
      assert.lengthOf(byLegacyFull.items, 1);
      assert.strictEqual(byLegacyFull.items[0]?.sourceItemId, legacyLongItemId);

      // Forked child thread inherits parent items (whole-timeline path) and also recovers via iref and full ID.
      const forkThreadId = ThreadId.make("thread:handoff-recovery-fork");
      const forkThread = makeThread(forkThreadId, now, {
        forkedFrom: {
          type: "run",
          threadId: parentThreadId,
          runId: parentRunId,
        },
      });
      yield* store.apply(threadCreatedEvent("event:fork:thread", forkThread, now));

      const forkByCompactRef = yield* store.getTimelinePage(forkThreadId, {
        view: "activity",
        itemId: compactLegacyRef,
        limit: 10,
      });
      assert.lengthOf(forkByCompactRef.items, 1);
      assert.strictEqual(forkByCompactRef.items[0]?.sourceItemId, legacyLongItemId);

      const forkByLegacyFull = yield* store.getTimelinePage(forkThreadId, {
        view: "activity",
        itemId: legacyLongItemId,
        limit: 10,
      });
      assert.lengthOf(forkByLegacyFull.items, 1);
      assert.strictEqual(forkByLegacyFull.items[0]?.sourceItemId, legacyLongItemId);

      // Unknown iref returns empty cleanly.
      const unknownRef = yield* store.getTimelinePage(parentThreadId, {
        view: "activity",
        itemId: TurnItemId.make("iref:0000000000000000"),
        limit: 10,
      });
      assert.lengthOf(unknownRef.items, 0);
    }).pipe(Effect.provide(layerTest)),
);
