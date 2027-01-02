import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelTiersConfig } from "@t3tools/contracts/modelTiers";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as QuotaPacingService from "../usage/QuotaPacingService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const environmentId = EnvironmentId.make("environment-mcp-model-tiers");
const environmentDescriptor = descriptorOf(environmentId, "MCP model tiers test");
const projectId = ProjectId.make("project-mcp-model-tiers");
const parentThreadId = ThreadId.make("thread-mcp-tiers-parent");
const parentRunId = RunId.make("run-mcp-tiers-parent");
const parentNodeId = NodeId.make("node-mcp-tiers-parent");
const childThreadId = ThreadId.make("thread-mcp-tiers-child");
const now = DateTime.makeUnsafe("2026-12-28T12:00:00.000Z");

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-tiers",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-tiers",
    providerInstanceId: codexId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-28T12:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [{ name: "GPT-6.1 Sol", slug: "gpt-6.1-sol", isCustom: false, capabilities: null }],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-28T12:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      { name: "Claude Opus 5.5", slug: "claude-opus-5-5", isCustom: false, capabilities: null },
    ],
  },
];

const modelTiers: ModelTiersConfig = {
  enabled: true,
  version: 3,
  tiers: {
    T1: {
      name: "顶级推理",
      scenario: "架构设计与疑难排错",
      candidates: [
        { id: "c-codex", cost: "high", selection: { instanceId: codexId, model: "gpt-6.1-sol" } },
        {
          id: "c-claude",
          cost: "high",
          selection: { instanceId: claudeId, model: "claude-opus-5-5" },
        },
      ],
      minRemainingPercent: 10,
      onExhausted: "ask",
    },
  },
};

function makeParentProjection(): OrchestrationV2ThreadProjection {
  const shell = {
    ...liveThreadShell(parentThreadId, { activeRunId: parentRunId }),
    projectId,
    title: "[Coordinator] Demo",
    providerInstanceId: codexId,
    modelSelection: { instanceId: codexId, model: "gpt-6.1-sol" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: parentThreadId,
    },
    status: "running" as const,
    latestRunId: parentRunId,
    createdAt: now,
    updatedAt: now,
  };
  return {
    ...idleThreadProjection(shell),
    runs: [
      makeRun(parentThreadId, parentRunId, now, {
        ordinal: 1,
        status: "running",
        modelSelection: shell.modelSelection,
        providerInstanceId: codexId,
        userMessageId: MessageId.make("msg-mcp-tiers-parent-1"),
        rootNodeId: parentNodeId,
      }),
    ],
    nodes: [
      {
        id: parentNodeId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId: null,
        rootNodeId: parentNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    ],
  };
}

describe("OrchestratorMcpService model tier wiring (#59)", () => {
  it.effect(
    "exposes compact modelTiers in capabilities and resolves delegate_task tier with explicit override precedence",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const parentProjection = makeParentProjection();
        const stubAdapter = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
          ({
            instanceId,
            driver,
            capabilities: {
              supportsStreaming: true,
              supportsSessionResume: true,
              supportsTurnInterrupt: true,
              supportsPlanMode: false,
              supportsReasoningEffort: false,
              supportsRuntimeModeSwitch: false,
              supportsApprovalRequests: false,
              supportsUserInputRequests: false,
              supportsMcp: true,
            },
            startSession: () => Effect.die("unused"),
            startTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.void,
            respondToRequest: () => Effect.void,
            disposeSession: () => Effect.void,
          }) as unknown as Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0][number];
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-mcp-model-tiers-",
          name: "mcp-model-tiers",
          environmentDescriptor,
          providerRegistry: ProviderRegistryMock.layer(providers),
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            stubAdapter(codexId, ProviderDriverKind.make("codex")),
            stubAdapter(claudeId, ProviderDriverKind.make("claudeAgent")),
          ]),
          settings: {
            modelTiers,
            projectSettingsOverrides: {
              [projectId]: {
                modelTierOverrides: { T1: { order: ["c-claude", "c-codex"] } },
              },
            },
          },
        });
        const recordedSubagents: Array<OrchestrationV2Subagent> = [];
        const projectionWithSubagents = () => ({
          ...parentProjection,
          subagents: [...recordedSubagents],
        });
        const childProjectionFor = () => {
          const latest = recordedSubagents.at(-1);
          const instanceId = latest?.providerInstanceId ?? claudeId;
          const model = latest?.model ?? "claude-opus-5-5";
          return idleThreadProjection({
            ...liveThreadShell(childThreadId, { activeRunId: null }),
            projectId,
            title: "Worker",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            lineage: {
              parentThreadId,
              relationshipToParent: "subagent" as const,
              rootThreadId: parentThreadId,
            },
            status: "running" as const,
            latestRunId: null,
            createdAt: now,
            updatedAt: now,
          });
        };
        const wrappedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              dispatch: (command) => {
                if (command.type !== "delegated_task.request") {
                  return real.dispatch(command);
                }
                const taskId = IdAllocator.derive.delegatedTaskNode({
                  commandId: command.commandId,
                });
                const driver =
                  command.modelSelection.instanceId === claudeId
                    ? ProviderDriverKind.make("claudeAgent")
                    : ProviderDriverKind.make("codex");
                const subagent: OrchestrationV2Subagent = {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: command.modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId,
                  nativeTaskRef: null,
                  prompt: command.task,
                  title: "Worker",
                  model: command.modelSelection.model,
                  status: "running",
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                };
                return Ref.update(dispatched, (list) => [...list, command]).pipe(
                  Effect.tap(() => Effect.sync(() => recordedSubagents.push(subagent))),
                  Effect.as({
                    sequence: recordedSubagents.length + 1,
                    storedEvents: [
                      {
                        sequence: recordedSubagents.length + 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`evt-subagent-${recordedSubagents.length + 1}`),
                          type: "subagent.updated" as const,
                          threadId: parentThreadId,
                          driver,
                          providerInstanceId: command.modelSelection.instanceId,
                          occurredAt: now,
                          payload: subagent,
                        },
                      },
                    ],
                  }),
                );
              },
              getThreadRecords: (threadId, include, filter) =>
                threadId === parentThreadId
                  ? Effect.succeed(projectionWithSubagents() as never)
                  : threadId === childThreadId
                    ? Effect.succeed(childProjectionFor() as never)
                    : real.getThreadRecords(threadId, include, filter),
              getThreadProjection: (threadId) =>
                threadId === parentThreadId
                  ? Effect.succeed(projectionWithSubagents())
                  : threadId === childThreadId
                    ? Effect.succeed(childProjectionFor())
                    : real.getThreadProjection(threadId),
            }),
          ),
        );

        const testLayer = OrchestratorMcpService.layer.pipe(
          Layer.provide(QuotaPacingService.layer),
          Layer.provide(wrappedThreads),
          Layer.provide(base),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          // 1. capabilities exposes compact modelTiers catalog.
          const caps = yield* service.capabilities(scope);
          expect(caps.modelTiers).toEqual({
            enabled: true,
            version: 3,
            tiers: [
              {
                id: "T1",
                name: "顶级推理",
                scenario: "架构设计与疑难排错",
              },
            ],
          });

          // 2. delegate_task with tier follows project order override (c-claude first) and stamps modelTier.
          const resTier = yield* service.delegateTask(scope, {
            task: "Review architecture.",
            tier: "T1",
            mode: "async",
            clientRequestId: CommandId.make("req-tier-1"),
          });
          expect(resTier.providerInstanceId).toBe(claudeId);
          expect(resTier.model).toBe("claude-opus-5-5");
          expect(resTier.modelTierRoute?.requestedTier).toBe("T1");
          expect(resTier.modelTierRoute?.candidateId).toBe("c-claude");

          // 3. Explicit target.model takes precedence over tier.
          const resExplicit = yield* service.delegateTask(scope, {
            task: "Run targeted lint.",
            tier: "T1",
            target: { providerInstanceId: codexId, model: "gpt-6.1-sol" },
            mode: "async",
            clientRequestId: CommandId.make("req-tier-explicit-2"),
          });
          expect(resExplicit.providerInstanceId).toBe(codexId);
          expect(resExplicit.model).toBe("gpt-6.1-sol");
          expect(resExplicit.modelTierRoute).toBeUndefined();

          const commands = yield* Ref.get(dispatched);
          expect(commands).toHaveLength(2);
          const firstCmd = commands[0] as Extract<
            OrchestrationV2ServerCommand,
            { readonly type: "delegated_task.request" }
          >;
          const secondCmd = commands[1] as Extract<
            OrchestrationV2ServerCommand,
            { readonly type: "delegated_task.request" }
          >;
          expect(firstCmd.modelTier).toBe("T1");
          expect(firstCmd.modelSelection).toEqual({
            instanceId: claudeId,
            model: "claude-opus-5-5",
          });
          expect(secondCmd.modelTier).toBeUndefined();
          expect(secondCmd.modelSelection).toEqual({
            instanceId: codexId,
            model: "gpt-6.1-sol",
          });

          // 4. prepareRemoteSend preserves tier when forwarding t3_thread_send across environments.
          const remoteSend = yield* service.prepareRemoteSend(
            scope,
            {
              threadId: childThreadId,
              message: "Continue on T1",
              tier: "T1",
              freshContext: true,
              clientRequestId: CommandId.make("req-remote-send-tier"),
            },
            EnvironmentId.make("environment-remote-box"),
          );
          expect(remoteSend.tier).toBe("T1");
          expect(remoteSend.freshContext).toBe(true);
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
