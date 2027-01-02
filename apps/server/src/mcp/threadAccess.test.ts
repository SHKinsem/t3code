import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  NodeId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ThreadShortRefs from "./ThreadShortRefs.ts";
import { threadCode } from "@t3tools/shared/threadShortId";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { assertTargetWithinLimits, readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

const makeThreadsLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-access" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
  );
};

const readBare = (
  existing: ReadonlyArray<ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [index, id] of existing.entries()) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${index}:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:thread-access"),
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    return yield* readThread(threadId).pipe(Effect.flip);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(makeThreadsLayer()),
  );

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("points an attached thread's thread_ context id at the thread it names", () =>
  Effect.gen(function* () {
    const error = yield* readBare([bareId], client, ThreadId.make(`thread_${bareId}`));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect("tells callers when an environmentId was passed as threadId", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], client, ThreadId.make(client.environmentId));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain("this environment's id, not a thread id");
    expect(error.message).toContain("t3-thread://v2/<environmentId>/<threadId>");
    expect(error.message).not.toContain("t3_environment_links");
  }),
);

it.effect(
  "resolves durable project codes before dispatch, including peers, collisions and old links",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("repo");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:caller"),
        threadId: bareId,
        projectId,
        title: "caller",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const scope = {
        ...client,
        client: undefined,
        thread: {
          threadId: bareId,
          providerSessionId: "one",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      };
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM thread_short_refs`;
      const refs = yield* ThreadShortRefs.make;
      const foreignId = ThreadId.make("thread:private");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:foreign"),
        threadId: foreignId,
        projectId: ProjectId.make("other"),
        title: "private",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* sql`DELETE FROM thread_short_refs WHERE project_id='other'`;
      const foreign = { threadId: `t3://other/${threadCode(scope.environmentId, foreignId)}` };
      expect(
        (yield* Effect.flip(Effect.asVoid(refs.expand(scope, "t3_thread_read", foreign, true))))
          .code,
      ).toBe("capability_denied");
      expect(yield* sql`SELECT * FROM thread_short_refs WHERE project_id='other'`).toEqual([]);
      const oldCode = threadCode(client.environmentId, bareId).slice(0, 6);
      expect(yield* refs.expand(client, "t3_thread_read", { threadId: oldCode }, true)).toEqual({
        threadId: bareId,
      });
      expect(
        yield* refs.expand(
          { ...client, client: { ...claudeCode, linked: true } },
          "t3_thread_read",
          { threadId: "t3://" + oldCode },
          true,
        ),
      ).toEqual({ threadId: bareId });
      const id = "thread:delegated-task:child%3A1";
      const environmentId = EnvironmentId.make("peer");
      const code = threadCode(environmentId, id);
      const result = { remoteChild: { environmentId, threadId: id, label: "Peer" }, link: "old" };
      const compact = yield* refs.compact(scope, "delegate_task", {}, result);
      expect(compact).toMatchObject({
        link: `t3://${code.slice(0, 6)}`,
        remoteChild: { threadId: code.slice(0, 6) },
      });
      const mapped = "thread:mapped-review";
      const mappedCode = threadCode(environmentId, mapped).slice(0, 6);
      expect(
        yield* refs.compact(
          scope,
          "t3_thread_search",
          { environmentId },
          {
            matches: [{ projectId: "mapped-project", threadId: mapped, link: "old" }],
          },
        ),
      ).toMatchObject({ matches: [{ threadId: mappedCode, link: `t3://${mappedCode}` }] });
      expect(
        yield* refs.compact(
          scope,
          "t3_project_history_search",
          { environmentId },
          {
            environmentId,
            projectId: "mapped-project",
            hits: [
              {
                source: "message",
                threadId: mapped,
                messageId: "msg-h1",
                link: "old",
                title: "Mapped",
                timestamp: "2026-12-01T00:00:00.000Z",
                snippet: "found",
              },
              {
                source: "memory",
                id: "pmem_1",
                title: "Decision",
                category: "decision",
                timestamp: "2026-12-01T00:00:00.000Z",
                snippet: "keep",
              },
            ],
          },
        ),
      ).toMatchObject({
        hits: [
          {
            source: "message",
            threadId: mappedCode,
            messageId: "msg-h1",
            link: `t3://${mappedCode}`,
          },
          {
            source: "memory",
            id: "pmem_1",
          },
        ],
      });
      const restarted = yield* ThreadShortRefs.make;
      const localCode = threadCode(scope.environmentId, bareId).slice(0, 6);
      expect(
        yield* restarted.expand(scope, "t3_thread_read", { threadId: localCode }, true),
      ).toEqual({ threadId: bareId });
      expect(
        yield* restarted.expand(
          scope,
          "delegate_task",
          {
            task: "follow up",
            references: [
              { threadId: mappedCode, messageId: "msg-h1", note: "remote hit" },
              { threadId: `t3://repo/${localCode}`, itemId: "item-1" },
            ],
          },
          true,
        ),
      ).toEqual({
        task: "follow up",
        references: [
          {
            environmentId,
            threadId: mapped,
            messageId: "msg-h1",
            note: "remote hit",
          },
          {
            threadId: bareId,
            itemId: "item-1",
          },
        ],
      });
      expect(
        (yield* Effect.flip(
          Effect.asVoid(
            restarted.expand(
              scope,
              "delegate_task",
              {
                task: "follow up",
                references: [{ threadId: `t3://other/${code.slice(0, 6)}`, messageId: "m" }],
              },
              true,
            ),
          ),
        )).code,
      ).toBe("capability_denied");
      expect(
        (yield* Effect.flip(
          Effect.asVoid(
            restarted.expand(
              { ...scope, linkedEnvironments: false },
              "delegate_task",
              {
                task: "follow up",
                references: [{ threadId: mappedCode, messageId: "m" }],
              },
              false,
            ),
          ),
        )).code,
      ).toBe("thread_not_found");
      expect(
        (yield* Effect.flip(
          Effect.asVoid(
            restarted.expand(
              { ...scope, linkedEnvironments: false },
              "delegate_task",
              {
                task: "follow up",
                references: [{ threadId: `t3-thread://v2/peer/${id}`, messageId: "m" }],
              },
              false,
            ),
          ),
        )).code,
      ).toBe("capability_denied");
      const expand = (threadId: string) =>
        restarted.expand(scope, "t3_thread_send", { threadId }, true);
      expect(yield* expand(mappedCode)).toEqual({ environmentId, threadId: mapped });
      expect(yield* expand(code.slice(0, 6))).toEqual({ environmentId, threadId: id });
      expect(yield* expand(`[child](t3-thread://v2/peer/${id})`)).toEqual({
        environmentId,
        threadId: id,
      });
      expect(yield* expand(id)).toEqual({ threadId: id });
      expect(yield* expand(`t3://repo/${code.slice(0, 6)}`)).toEqual({
        environmentId,
        threadId: id,
      });
      expect(
        (yield* Effect.flip(Effect.asVoid(expand(`t3://other/${code.slice(0, 6)}`)))).code,
      ).toBe("capability_denied");
      const read = (visible: boolean, linked: boolean) =>
        ThreadShortRefs.readThreadCodes(
          sql,
          [localCode, code.slice(0, 6), code].map((code) => ({ projectId, code })),
          scope.environmentId,
          new Set(visible ? [projectId] : []),
          Effect.succeed(linked ? [{ environmentId, label: "Peer" }] : []),
        );
      const missing = { status: "not_found" };
      expect(yield* read(false, true)).toEqual([missing, missing, missing]);
      expect(yield* read(true, false)).toMatchObject([
        { status: "resolved", threadId: bareId, title: "caller" },
        missing,
        missing,
      ]);
      const collision = code.slice(0, 7) + (code.endsWith("a") ? "b" : "a");
      yield* sql`INSERT INTO thread_short_refs VALUES ('repo','another','other-thread',${collision})`;
      expect(yield* read(true, true)).toMatchObject([
        { status: "resolved" },
        { status: "ambiguous" },
        { status: "resolved", environmentId, threadId: id, title: null },
      ]);
      expect((yield* Effect.flip(Effect.asVoid(expand(code.slice(0, 6))))).message).toContain(
        "Ambiguous",
      );
      expect(yield* refs.compact(scope, "delegate_task", {}, result)).toMatchObject({
        link: `t3://${code}`,
      });
      expect(yield* expand(code)).toEqual({ environmentId, threadId: id });
      yield* sql`DELETE FROM thread_short_refs WHERE environment_id=${environmentId}`;
      const restored = yield* ThreadShortRefs.make;
      const taskId = NodeId.make("task:restored");
      const localId = ThreadId.make("local-child");
      const localTaskId = NodeId.make("task:local");
      const childCode = threadCode(scope.environmentId, localId);
      const other = childCode.slice(0, 6) + (childCode[6] === "a" ? "b" : "a") + "0";
      yield* sql`INSERT INTO thread_short_refs VALUES ('repo',${scope.environmentId},'ordinary-thread',${other})`;
      const links = yield* restored.completionLinks(bareId, scope.environmentId, [
        { id: localTaskId, childThreadId: localId },
        {
          id: taskId,
          childThreadId: null,
          remoteChild: { environmentId, threadId: ThreadId.make(id), label: "Peer" },
        },
      ]);
      expect(links.get(localTaskId)).toBe("t3://" + childCode.slice(0, 7));
      expect(
        yield* restarted.expand(
          scope,
          "t3_thread_read",
          { threadId: links.get(localTaskId) },
          true,
        ),
      ).toEqual({ threadId: localId });
      expect(links.get(taskId)).toBe("t3://" + code);
      expect(
        yield* restarted.expand(scope, "t3_thread_read", { threadId: links.get(taskId) }, true),
      ).toEqual({ environmentId, threadId: id });
      expect(
        yield* restarted.expand(
          scope,
          "t3_thread_send",
          { environmentId, threadId: code.slice(0, 6) },
          true,
        ),
      ).toEqual({ environmentId, threadId: id });
      expect(
        (yield* Effect.flip(
          Effect.asVoid(restarted.expand(scope, "local", { threadId: code }, false)),
        )).code,
      ).toBe("invalid_request");
    }).pipe(Effect.provide(makeThreadsLayer())),
);
