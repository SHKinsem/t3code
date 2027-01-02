import { NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentThemeService from "../environmentTheme.ts";
import * as HomeWidgets from "../homeWidgets.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as LaunchNotices from "../mcp/LaunchNotices.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { WORKER_DIRECT_TOOLS } from "../mcp/McpToolExposure.ts";
import { splitCoordinatorPromptSections } from "@t3tools/provider-core/server/coordinatorReadOnly";
import { t3AcpPromptWithInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { DELEGATED_ROLE_INSTRUCTIONS, taskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  DELEGATED_RESULT_INLINE_BYTES,
  delegatedCompletionWakeDetail,
} from "../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ProjectHistorySearch from "../orchestration-v2/ProjectHistorySearch.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerFileTransfer from "../peer/PeerFileTransfer.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerEmptyProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: () => Effect.undefined,
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  },
);

const layerHostPowerMonitor = Layer.succeed(
  HostPowerMonitor.HostPowerMonitor,
  HostPowerMonitor.HostPowerMonitor.of({
    snapshot: Effect.succeed({
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    }),
    report: () => Effect.void,
    streamChanges: Stream.empty,
  }),
);

const layerCloudManagedEndpointRuntime = Layer.succeed(
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    tunnelWanted: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);

const layerRoot = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  layerOfflineHttpClient,
  FeatureFlags.layer,
  ManagedPolicy.layerTest(),
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ProviderRegistry.layerEmpty,
  layerEmptyProviderInstanceRegistry,
  ProviderInstallationGate.layer,
  ThreadViewers.layer,
  MilestoneHub.layer,
  WorktreeSetupTracker.layer,
  PortScanner.layerTest,
  McpProviderSessions.layer,
  McpSessionRegistryTestkit.layer,
  NativeTelemetryClient.layerTest(),
  layerCloudManagedEndpointRuntime,
  Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
);

const layerBase = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(Layer.provide(layerHostPowerMonitor)),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
).pipe(Layer.provideMerge(layerRoot));

const layerSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  VcsProcess.layer,
  WorkspacePaths.layer,
  T3ProjectFileLoader.layer,
).pipe(Layer.provideMerge(layerBase));

const layerIdentityAndStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AssetSigner.layer,
  AnalyticsService.layer,
  DocumentText.layer,
  EnvironmentThemeService.layer,
  HomeWidgets.layer,
  HostResources.layer,
  ProjectStore.layer,
  ProjectionStoreV2.layer,
  PendingSettleScripts.layer,
  ProjectHistorySearch.layer,
  ThreadSearch.layer,
  PreviewManager.layer,
  PreviewBrowser.layer,
  PreviewAutomationBroker.layer,
  DesktopBrowserChannel.layer,
  PreviewAgentActivity.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  PullRequestReviewGuides.layer,
  IssueTrackerBindings.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
).pipe(Layer.provideMerge(layerSecrets));

const layerVcs = Layer.mergeAll(
  ServerBrowser.layer,
  GitVcsDriver.layer,
  VcsDriverRegistry.layer,
  Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
  Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ),
).pipe(Layer.provideMerge(layerIdentityAndStores));

const layerSourceControlDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  CheckpointStore.layer,
  WorkspaceFolders.layer,
).pipe(Layer.provideMerge(layerVcs));

const layerSourceControl = Layer.mergeAll(
  SourceControlProviderRegistry.layer,
  PullRequestProviderRegistry.layer,
  IssueTrackerRegistry.layer,
  ProjectEnrichmentService.layer,
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerRepos = Layer.mergeAll(
  SourceControlRepositoryService.layer,
  IssueTrackerConnections.layer,
  TextGeneration.layer,
).pipe(Layer.provideMerge(layerSourceControl));

const layerProjectsAndGit = Layer.mergeAll(
  ProjectCloneTracker.layer,
  RuntimeLayer.layerProjectSetupScriptRunner,
).pipe(Layer.provideMerge(layerRepos));

const layerGitAndProjectService = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(layerProjectsAndGit),
);

const layerPullRequestsAndIssues = Layer.mergeAll(
  PullRequestService.layer,
  IssueService.layer,
).pipe(Layer.provideMerge(layerGitAndProjectService));

const layerGit = Layer.mergeAll(GitManager.layer, PullRequestReviewGuideService.layer).pipe(
  Layer.provideMerge(layerPullRequestsAndIssues),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(Layer.provideMerge(layerGit));

const layerVcsStatusAndTasks = Layer.mergeAll(
  VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  TaskFolders.layer,
).pipe(Layer.provideMerge(layerGitWorkflow));

const layerRuntime = RuntimeLayer.layerProduction.pipe(Layer.provideMerge(layerVcsStatusAndTasks));

const layerPeerCore = Layer.mergeAll(PeerLinks.layer, HandoffGit.layer).pipe(
  Layer.provideMerge(layerRuntime),
);

const layerPeerClients = PeerMcpClient.layer.pipe(Layer.provideMerge(layerPeerCore));

const layerPeerForwarding = PeerForwarding.layer.pipe(Layer.provideMerge(layerPeerClients));

const layerPeersAndHandoff = Layer.mergeAll(
  PeerLinkRequests.layer,
  RemoteDelegation.layer,
  LaunchNotices.layer,
  ThreadHandoff.layer,
  HandoffImport.layer,
  ThreadIssueService.layer,
).pipe(Layer.provideMerge(layerPeerForwarding));

const layerAdvertisedTools = Layer.merge(
  McpHttpServer.layerTools,
  McpHttpServer.layerToolSearch,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(PullRequestSyncReactor.layer),
  Layer.provide(PeerFileTransfer.layer.pipe(Layer.provide(KnownWorkspaces.layer))),
  Layer.provide(layerPeersAndHandoff),
);

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = (extra: Partial<Parameters<typeof makeClaudeQueryOptions>[0]> = {}) => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    ...extra,
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = (
  availability: Parameters<typeof buildCodexAdditionalContext>[1] = {
    browser: true,
    device: true,
  },
) =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      availability,
    ),
  )
    .map((entry) => entry.value)
    .join("");

const coordinatorReadOnlyAcpContext = () =>
  t3AcpPromptWithInstructions({
    prompt: "Coordinate.",
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasBrowserTools: true,
      hasDeviceTools: true,
      coordinatorReadOnly: true,
      toolExposure: "deferred-proxy",
      directMcpConnected: true,
    },
  }) +
  "\n" +
  buildRuntimeInstructions({ harness: "Antigravity", coordinatorPrompt: true });

const delegatedWorkerProtocolPrefixBytes = () => {
  // Measure the real worst-case injected worker protocol + role instruction + `\n\n` separators
  // produced by `taskPrompt` (subtracting only the 1-byte placeholder task body).
  const roles = Object.keys(DELEGATED_ROLE_INSTRUCTIONS) as ReadonlyArray<
    keyof typeof DELEGATED_ROLE_INSTRUCTIONS
  >;
  return Math.max(
    ...roles.map((role) => utf8Bytes(taskPrompt({ task: "x", role })) - utf8Bytes("x")),
  );
};

const delegatedWakeFallbackTemplateBytes = () => {
  // Measure two-task wake fallback overhead (prefix/label + fallback text + `\n\n` separator + guardrail suffix).
  const now = DateTime.makeUnsafe("2026-08-01T00:00:00.000Z");
  const makeOversizedTask = (id: string, title: string): OrchestrationV2Subagent => ({
    id: NodeId.make(id),
    origin: "app_owned",
    createdBy: "agent",
    threadId: ThreadId.make("thread:parent"),
    runId: null,
    parentNodeId: NodeId.make("node:root"),
    providerThreadId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-5.4",
    childThreadId: ThreadId.make(`thread:child-${id}`),
    nativeTaskRef: null,
    title,
    prompt: "brief",
    status: "completed",
    result: "x".repeat(DELEGATED_RESULT_INLINE_BYTES + 1),
    contextGuardrailNote:
      "[Context guardrail: 5 runs, ~150k ctx, idle 10m, cold cache. Summarize and use freshContext: true or a new delegate_task for follow-ups]",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  });
  const tasks = [
    makeOversizedTask("task-0001", "Budget check A"),
    makeOversizedTask("task-0002", "Budget check B"),
  ];
  return utf8Bytes(
    delegatedCompletionWakeDetail(
      tasks.map((task) => task.id),
      tasks,
    ),
  );
};

it.layer(layerAdvertisedTools)("AgentContextBudget", (it) => {
  // Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
  it.effect(
    "only t3_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const alwaysLoad = mcp.tools
          .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
          .map(({ tool }) => [tool.name, tool._meta]);
        expect(alwaysLoad).toEqual([
          ["t3_background_wait", { "anthropic/alwaysLoad": true }],
          ["request_secret", { "anthropic/alwaysLoad": true }],
          ["send_to_user", { "anthropic/alwaysLoad": true }],
        ]);
      }),
  );

  // CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
  // needs the agent-context-increase label. Lower the values when the text shrinks.
  it.effect("agent context matches the committed budget", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const workerList = JSON.stringify(
        mcp.tools
          .filter(({ tool }) => WORKER_DIRECT_TOOLS.has(tool.name))
          .map(({ tool }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
      );
      const acpBlock = (coordinatorWorker: boolean) =>
        t3AcpPromptWithInstructions({
          prompt: "Fix.",
          state: {
            interactionMode: "default",
            isDelegatedWorker: true,
            coordinatorWorker,
            hasBrowserTools: true,
            hasDeviceTools: false,
            hasT3Mcp: true,
            toolExposure: "deferred-proxy",
            directMcpConnected: true,
          },
        }).split("\n\n<user_request>")[0]!;
      expect(utf8Bytes(acpBlock(true))).toBeLessThan(utf8Bytes(acpBlock(false)) / 3);
      expect(workerList + acpBlock(true)).not.toMatch(
        /delegate_task|orchestrator_capabilities|task_status|t3_thread_wait/u,
      );
      const measured = {
        coordinatorWorkerToolsBytes: utf8Bytes(workerList),
        coordinatorWorkerAcpBytes: utf8Bytes(acpBlock(true)),
        claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
        codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
        coordinatorReadOnlyClaudeBytes: utf8Bytes(
          claudeSystemAppend({
            coordinatorReadOnly: true,
            browserToolsAvailable: true,
            deviceToolsAvailable: true,
          }),
        ),
        coordinatorReadOnlyCodexBytes: utf8Bytes(
          codexAdditionalContext({
            browser: true,
            device: true,
            nativeSubagents: false,
            coordinatorReadOnly: true,
          }) + splitCoordinatorPromptSections().join(""),
        ),
        coordinatorReadOnlyAcpBytes: utf8Bytes(coordinatorReadOnlyAcpContext()),
        researchWorkerClaudeBytes: utf8Bytes(
          claudeSystemAppend({
            modelSelection: {
              instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
              model: "claude-sonnet-5-5",
            },
            isDelegatedWorker: true,
            coordinatorWorker: true,
            delegatedRole: "research",
          }),
        ),
        // The model sees these fields. outputSchema and annotations are protocol metadata.
        mcpToolListJsonBytes: utf8Bytes(
          JSON.stringify(
            mcp.tools
              // No agent in a thread is offered these, so they cost no agent any context.
              .filter(({ tool }) => tool.name !== "tool_search" && tool.name !== "tool_call")
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return (
                  enabledWhen !== McpInvocationContext.hiddenFromThreads &&
                  enabledWhen !== McpInvocationContext.linkedCallersOnly
                );
              })
              .map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
          ),
        ),
        delegatedWorkerProtocolBytes: delegatedWorkerProtocolPrefixBytes(),
        delegatedWakeFallbackTemplateBytes: delegatedWakeFallbackTemplateBytes(),
      };

      expect(
        measured,
        "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
      ).toEqual(budget);
    }),
  );

  it.effect(
    "delegatedCompletionWakeDetail accounts for prefixes, separators, fallback entries, and guardrails within DELEGATED_RESULT_INLINE_BYTES",
    () =>
      Effect.sync(() => {
        const now = DateTime.makeUnsafe("2026-08-01T00:00:00.000Z");
        const makeTask = (id: string, result: string): OrchestrationV2Subagent => ({
          id: NodeId.make(id),
          origin: "app_owned",
          createdBy: "agent",
          threadId: ThreadId.make("thread:parent"),
          runId: null,
          parentNodeId: NodeId.make("node:root"),
          providerThreadId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
          childThreadId: ThreadId.make(`thread:child-${id}`),
          nativeTaskRef: null,
          title: `Worker ${id}`,
          prompt: "brief",
          status: "completed",
          result,
          contextGuardrailNote:
            "[Context guardrail: 5 runs, ~130k ctx. Summarize and use freshContext: true or a new delegate_task for follow-ups]",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        });
        // Task 1 would barely fit alone, leaving room for Task 2's fallback + `\n\n` separator ONLY
        // if fallback/separator overhead is reserved upfront.
        const task1 = makeTask("task-a", "a".repeat(15_200));
        const task2 = makeTask("task-b", "b".repeat(5_000));
        const combined = delegatedCompletionWakeDetail([task1.id, task2.id], [task1, task2]);
        expect(utf8Bytes(combined)).toBeLessThanOrEqual(DELEGATED_RESULT_INLINE_BYTES);
        expect(combined).toContain("a".repeat(100));
        expect(combined).not.toContain("a".repeat(700));
        expect(combined).toContain("Use task_status with taskId task-a");
        expect(combined).toContain("Use task_status with taskId task-b");
        expect(combined).toContain("[Context guardrail: 5 runs, ~130k ctx.");
      }),
  );
});
