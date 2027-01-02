import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  IsoDateTime,
  NonNegativeInt,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadWatchdog,
} from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpThreadReadInput,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { questionCursor, runtimeRequestCursor } from "./remoteQuestion.ts";
import { threadCode } from "@t3tools/shared/threadShortId";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { isWatchdogAlertMessageId } from "../orchestration-v2/WaitingThreadWatchdog.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { extractDelegatedPreExpandedProjectContextIds } from "../orchestration-v2/ProviderTurnStartService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerActivity from "../orchestration-v2/PeerActivity.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  runScopedThreadWait: true,
  threadSendModelSelection: true,
  linkPendingQuestionProxy: true,
});
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeNextPage: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  readonly reportRequested: Deferred.Deferred<void>;
  readonly report: Deferred.Deferred<{ headline: string }>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
  /** Optional queued watchdog payloads returned early by mocked waitForThread. */
  readonly watchdogPayloads: Ref.Ref<
    ReadonlyArray<{
      readonly payload: OrchestrationV2ThreadWatchdog | null;
      readonly release?: Deferred.Deferred<void>;
    }>
  >;
  /** Optional custom title returned by mocked box shellOf (for legacy-peer title sync tests). */
  readonly title: Ref.Ref<string | null>;
  /** Optional context usage on the remote thread's active provider thread (for contextSignal tests). */
  readonly contextUsage: Ref.Ref<{
    readonly usedTokens: number;
    readonly maxTokens: number;
  } | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeNextPage: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    reportRequested: yield* Deferred.make<void>(),
    report: yield* Deferred.make<{ headline: string }>(),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
    watchdogPayloads: yield* Ref.make<
      ReadonlyArray<{
        readonly payload: OrchestrationV2ThreadWatchdog | null;
        readonly release?: Deferred.Deferred<void>;
      }>
    >([]),
    title: yield* Ref.make<string | null>(null),
    contextUsage: yield* Ref.make<{
      readonly usedTokens: number;
      readonly maxTokens: number;
    } | null>(null),
  } satisfies BoxThread;
});

const boxRepository = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
} as const;

/** The box's projects: more than a page, with an archived clone first and this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  {
    id: ProjectId.make("project:box-archived"),
    title: "old app",
    workspaceRoot: "/srv/old-app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    archivedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

interface BoxOptions {
  readonly steerAuto?: boolean;
  readonly store?: Context.Context<SqlClient.SqlClient>;
  readonly waitForReport?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly workspaceRoot?: string;
  readonly projects?: ReadonlyArray<Project>;
  readonly omitThreadToolkit?: boolean;
  readonly settingsPatch?: ServerSettingsPatch;
}

const isProjectList = (
  options: BoxOptions | ReadonlyArray<Project> | undefined,
): options is ReadonlyArray<Project> => Array.isArray(options);

const serveBox = (thread: BoxThread, options?: BoxOptions | ReadonlyArray<Project>) => {
  const normalizedOptions: BoxOptions | undefined = isProjectList(options)
    ? { projects: options }
    : options;
  return servePeer(box, boxToolkitLayer(thread, normalizedOptions)).pipe(
    Effect.tap((peer) => {
      const patch: ServerSettingsPatch = {
        ...normalizedOptions?.settingsPatch,
        ...(normalizedOptions?.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: normalizedOptions.defaultThreadEnvMode }),
      };
      return Object.keys(patch).length === 0 ? Effect.void : peer.settings.updateSettings(patch);
    }),
  );
};

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread, options?: BoxOptions) => {
  const workspaceRoot = options?.workspaceRoot;
  const baseProjects = options?.projects ?? boxProjects;
  const projects =
    workspaceRoot === undefined
      ? baseProjects
      : baseProjects.map((project) =>
          project.id === boxProject ? { ...project, workspaceRoot } : project,
        );
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const delegatedFrom = options?.store && (yield* Ref.get(thread.delegatedFrom));
      const customTitle = yield* Ref.get(thread.title);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(customTitle === null ? {} : { title: customTitle }),
        ...(linkOrigin === null ? {} : { linkOrigin }),
        ...(delegatedFrom ? { delegatedFrom } : {}),
      };
    });
  const runOf = (
    status: OrchestrationV2Run["status"],
    id: RunId = runId,
    ordinal = 1,
    userMessageId: MessageId = MessageId.make(`msg:${id}`),
  ): OrchestrationV2Run => ({
    id,
    threadId: ThreadId.make("thread:box"),
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make("attempt:box"),
    status,
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const providerTurnOf = (model: string): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make("turn:box"),
    providerThreadId: ProviderThreadId.make("provider-thread:box"),
    nodeId: NodeId.make("node:box"),
    runAttemptId: RunAttemptId.make("attempt:box"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: DateTime.makeUnsafe(0),
    completedAt: DateTime.makeUnsafe(0),
    model,
  });
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      if (shell === null) return null;
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      const contextUsage = yield* Ref.get(thread.contextUsage);
      const boxPtId = ProviderThreadId.make("provider-thread:box");
      const effectiveShell =
        contextUsage === null ? shell : { ...shell, activeProviderThreadId: boxPtId };
      const withProviderThread = (run: OrchestrationV2Run): OrchestrationV2Run =>
        contextUsage === null ? run : { ...run, providerThreadId: boxPtId };
      return {
        ...idleThreadProjection(effectiveShell),
        runs: runless
          ? []
          : [
              withProviderThread(runOf(status)),
              ...(sent.length === 0
                ? []
                : [
                    withProviderThread(
                      runOf(laterEnded ? "completed" : "running", boxLaterRunId, 2),
                    ),
                  ]),
            ],
        providerThreads:
          contextUsage === null
            ? []
            : [
                {
                  id: boxPtId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: null,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: status === "running" ? ("active" as const) : ("idle" as const),
                  firstRunOrdinal: 1,
                  lastRunOrdinal: sent.length === 0 ? 1 : 2,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  contextUsage,
                  nativeMetadata: null,
                  goal: null,
                  createdAt: DateTime.makeUnsafe(0),
                  updatedAt: DateTime.makeUnsafe(0),
                },
              ],
        providerTurns: model === null ? [] : [providerTurnOf(model)],
      };
    });
  const requireThreadRecords = (threadId: ThreadId) =>
    projectionOf(threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () => new Orchestrator.OrchestratorProjectionError({ threadId }),
      ),
    );
  const requireProjectThreadRecords = (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) =>
    projectionOf(input.threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () =>
          new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => requireProjectThreadRecords(input),
    getThreadRecords: (threadId) => requireThreadRecords(threadId),
    getRunCount: (threadId) =>
      requireThreadRecords(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        const queuedWatchdog = yield* Ref.modify(thread.watchdogPayloads, (items) =>
          items.length === 0 ? [undefined, items] : [items[0], items.slice(1)],
        );
        if (queuedWatchdog !== undefined) {
          if (queuedWatchdog.release !== undefined) {
            yield* Deferred.await(queuedWatchdog.release);
          }
          return {
            threadId: input.threadId,
            run: runOf("completed", input.runId ?? runId),
            timedOut: true,
            watchdog: queuedWatchdog.payload,
          };
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
            yield* Deferred.await(thread.laterFinished);
            return {
              threadId: input.threadId,
              run: runOf("completed", boxLaterRunId),
              timedOut: false,
            };
          }
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: runOf("running", boxQueuedRunId),
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          return {
            threadId: input.threadId,
            run: runOf(Option.isSome(laterDone) ? "completed" : "running", boxLaterRunId),
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: runOf("completed", yield* Ref.get(thread.nestedRunId)),
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        if (Option.isSome(done) && input.untilOutput && options?.waitForReport) {
          yield* Deferred.succeed(thread.reportRequested, undefined);
          const value = yield* Deferred.await(thread.report);
          return {
            threadId: input.threadId,
            timedOut: false,
            run: {
              ...runOf("completed", runId),
              output: { value, submittedAt: DateTime.formatIso(yield* DateTime.now) },
            },
          };
        }
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: runOf(yield* Ref.get(thread.status), runId),
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled) ? { resultRun: runOf("completed", boxLaterRunId) } : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: runOf(
            later ? "completed" : yield* Ref.get(thread.status),
            later ? boxLaterRunId : runId,
          ),
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        const { beforePosition } = options;
        if (beforePosition !== undefined && beforePosition < Number.MAX_SAFE_INTEGER) {
          yield* Ref.getAndSet(thread.beforeNextPage, Effect.void).pipe(Effect.flatten);
        }
        if (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill))) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId !== undefined
            ? replies.filter((entry) => entry.id === options.itemId)
            : options.messageId !== undefined
              ? replies.filter(
                  (entry) =>
                    entry.type === "assistant_message" &&
                    MessageId.make(`message:${entry.id}`) === options.messageId,
                )
              : replies.filter(
                  (entry) => options.view === "activity" || entry.type === "assistant_message",
                );
        const pageSize = yield* Ref.get(thread.pageSize);
        const matching =
          beforePosition === undefined
            ? visible
                .filter((entry) => entry.position > (options.afterPosition ?? -1))
                .slice(0, pageSize)
            : visible.filter((entry) => entry.position < beforePosition).slice(-pageSize);
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => {
            const baseItem = {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
            };
            const item: OrchestrationV2TurnItem =
              type === "error"
                ? {
                    ...baseItem,
                    type: "error",
                    failure: {
                      class: "provider_error",
                      message: text,
                      code: null,
                      retryable: null,
                    },
                  }
                : {
                    ...baseItem,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  };
            return {
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: id,
              item,
            };
          }),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier:
            beforePosition !== undefined &&
            matching.length > 0 &&
            visible[0]!.position < matching[0]!.position,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({
          type: "interrupt_requested" as const,
          run: runOf("running"),
          dispatch: { sequence: 0, storedEvents: [] },
        }),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.as({ sequence: 0, storedEvents: [] }),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as({
          dispatch: { sequence: 0, storedEvents: [] },
          message: {
            id: input.messageId,
            threadId: input.threadId,
            runId: input.mode === "queue" ? boxQueuedRunId : boxLaterRunId,
            nodeId: null,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            role: "user" as const,
            text: input.text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          },
          run: {
            ...(input.mode === "queue"
              ? runOf("queued", boxQueuedRunId, 2, input.messageId)
              : runOf("running", boxLaterRunId, 2, input.messageId)),
            ...(input.modelSelection === undefined
              ? {}
              : {
                  modelSelection: input.modelSelection,
                  providerInstanceId: input.modelSelection.instanceId,
                }),
          },
          turnItem: null,
          delivery:
            input.mode === "queue"
              ? ("queued" as const)
              : input.mode === "steer" || (options?.steerAuto && input.mode === "auto")
                ? ("steered" as const)
                : ("started" as const),
        }),
      ),
  } satisfies Partial<Threads>;
  const layerBoxCore = (() => {
    const layerDatabase = options?.store
      ? Layer.succeedContext(options.store)
      : SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-remote-delegation-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  })();
  const layerBoxThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (base) =>
      ThreadManagement.ThreadManagementService.of({
        ...base,
        getThreadShell: (threadId) =>
          there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
        getProjectThreadRecords: (input, kinds, options) =>
          there(requireProjectThreadRecords(input), (real) =>
            real.getProjectThreadRecords(input, kinds, options),
          ),
        getThreadRecords: (threadId, kinds, options) =>
          there(requireThreadRecords(threadId), (real) =>
            real.getThreadRecords(threadId, kinds, options),
          ),
        getRunCount: (threadId) =>
          there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
        waitForThread: (input) =>
          there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
        getTimelinePage: (threadId, options) =>
          there(mocked.getTimelinePage(threadId, options), (real) =>
            real.getTimelinePage(threadId, options),
          ),
        getMessagesById: (threadId, ids) =>
          there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
        interruptThread: (input) =>
          there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
        dispatch: (command) =>
          there(mocked.dispatch(command), (real) =>
            recordStop(command.commandId, "thread.stop").pipe(
              Effect.when(Effect.succeed(command.type === "thread.stop")),
              Effect.andThen(real.dispatch(command)),
            ),
          ),
        stopDelegatedTasks: (input) =>
          there(mocked.stopDelegatedTasks(input), (real) =>
            recordStop(input.commandId, "delegated-tasks").pipe(
              Effect.andThen(real.stopDelegatedTasks(input)),
            ),
          ),
        sendToThread: (input) =>
          there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
      }),
    ),
  );
  const layerBoxLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.get(thread.runless).pipe(
            Effect.flatMap((runless) =>
              Ref.set(thread.launched, input.threadId!).pipe(
                Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
                Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
                Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
                Effect.andThen(
                  Ref.set(thread.launchedWith, {
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                    workspaceStrategy: input.workspaceStrategy,
                  }),
                ),
                Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
                Effect.as({
                  threadId: input.threadId!,
                  projection: {
                    ...idleThreadProjection({
                      ...liveThreadShell(input.threadId!, {
                        runtimeMode: input.runtimeMode,
                        interactionMode: input.interactionMode,
                      }),
                      projectId: input.projectId,
                      title: input.title,
                      modelSelection: input.modelSelection ?? modelSelection,
                    }),
                    runs:
                      input.initialMessage?.messageId && !runless
                        ? [runOf("running", runId, 1, input.initialMessage.messageId)]
                        : [],
                  },
                  resumed: false,
                }),
              ),
            ),
          ),
      }),
    ),
  );
  const boxClaudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: boxClaude.instanceId,
    driver: boxClaude.driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  };
  const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(box.environmentId),
    getDescriptor: Effect.succeed(box),
  });
  const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxPeerLinks),
    Layer.provide(layerBoxEnv),
    Layer.provide(FetchHttpClient.layer),
  );
  const boxToolkits = options?.omitThreadToolkit
    ? Layer.merge(McpHttpServer.layerOrchestratorToolkit, McpHttpServer.layerProjectRegistration)
    : Layer.mergeAll(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerThreadToolkit,
        McpHttpServer.layerProjectRegistration,
      );
  return boxToolkits.pipe(
    Layer.provide(DocumentText.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
          ManagedProjectFolders.ManagedProjectFolders.of({ ...real, namedProjectsRoot: "/p" }),
        ),
      ),
    ),
    Layer.provide(ProviderRegistryMock.layer([boxClaude])),
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters([boxClaudeAdapter])),
    Layer.provide(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
            // More than a page, so finding the project with this repository pages.
            listPage: ({ cursor, limit }) =>
              Effect.succeed({
                projects: projects.slice(cursor, cursor + limit),
                nextCursor: cursor + limit < projects.length ? cursor + limit : null,
              }),
          }),
        ),
      ),
    ),
    Layer.provide(layerBoxSupport),
    Layer.provide(layerBoxCore),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    {
      slug: "claude-sonnet-4-6",
      name: "Claude Sonnet",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "high", label: "High" }],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  options?: {
    readonly workspaceRoot?: string;
    readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly projectContextPrompt?: string;
    readonly wrapThreads?: (
      threads: ThreadManagement.ThreadManagementService["Service"],
    ) => ThreadManagement.ThreadManagementService["Service"];
  },
) =>
  Effect.gen(function* () {
    const linking =
      kept ??
      (yield* layerLinkingEnvironment(
        laptop,
        undefined,
        undefined,
        ServerSettings.layerTest(options?.serverSettings),
      ).pipe(Layer.build));
    const laptopSettingsLayer = Layer.succeed(
      ServerSettings.ServerSettingsService,
      Context.get(linking, ServerSettings.ServerSettingsService),
    );
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, laptopSettingsLayer)),
    );
    const laptopProject: Project = {
      id: ProjectId.make("project:laptop"),
      title: "app",
      workspaceRoot: options?.workspaceRoot ?? "/home/me/app",
      // A cold enrichment cache: the project itself reports no identity yet.
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    const laptopRepoIdentity: RepositoryIdentity = {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    };
    const layerHere = Layer.merge(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      // The pairing fixture has a separate store. Resolve references against the caller projection.
      Layer.provide(layerDatabase),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(layerDatabase),
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                const wrapped =
                  options?.wrapThreads === undefined ? threads : options.wrapThreads(threads);
                return {
                  ...wrapped,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(wrapped.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.effect(
              ProjectService.ProjectService,
              Effect.map(ProjectService.ProjectService, (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () => Effect.succeedSome(laptopProject),
                }),
              ),
            ),
          ),
          Layer.provide(
            options?.projectContextPrompt === undefined
              ? Layer.empty
              : Layer.effect(
                  ProjectContextService.ProjectContextService,
                  Effect.map(ProjectContextService.ProjectContextService, (real) =>
                    ProjectContextService.ProjectContextService.of({
                      ...real,
                      formatPromptContext: ({ remoteHome }) =>
                        Effect.succeed(
                          remoteHome === undefined
                            ? options.projectContextPrompt!
                            : `${options.projectContextPrompt!}\n[home=${remoteHome.environmentId}/${remoteHome.projectId}]`,
                        ),
                    }),
                  ),
                ).pipe(
                  Layer.provide(ProjectContextService.layer.pipe(Layer.provide(layerDatabase))),
                ),
          ),
          Layer.provide(
            Layer.effect(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, (real) =>
                RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                  ...real,
                  resolve: (cwd) =>
                    Effect.succeed(cwd === "/home/me/app" ? laptopRepoIdentity : null),
                }),
              ),
            ),
          ),
        ),
      ),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        Effect.gen(function* () {
          const afterSend = yield* Ref.make(Effect.void);
          const result = yield* server.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...scope,
              afterResponseSent: (work) => Ref.set(afterSend, work),
            }),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
          if (!result.isError) yield* Effect.flatten(Ref.get(afterSend));
          return result;
        }),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
  title = "Laptop parent",
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title,
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId?: ThreadId | null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  /** True drops the read; a message refuses it as an invalid call. */
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean | string | undefined,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        const dropped = dropRead?.(rpc.params.arguments);
        if (typeof dropped === "string") {
          const error = { code: -32602, message: dropped };
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: rpc.id, error }));
        }
        if (dropped) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

const makeBoxRepo = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repo = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3-remote-delegation-repo-",
  });
  const runGit = (args: ReadonlyArray<string>) =>
    spawner
      .exitCode(ChildProcess.make("git", [...args], { cwd: repo }))
      .pipe(Effect.tap((code) => Effect.sync(() => expect(code).toBe(0))));
  yield* runGit(["init", "-b", "main"]);
  yield* runGit([
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
  return repo;
});

const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly title?: string;
  readonly box?: BoxOptions;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread, options?.box);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(database, offers);
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection, options?.title);
    return { thread, b, offers, database, a };
  });

const peerNotice = (a: Effect.Success<ReturnType<typeof makeLaptop>>, id: ThreadId) =>
  a.orchestrator
    .streamStoredEventsFrom({ threadId: id, afterSequence: 0, eventType: "message.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "message.updated" &&
          stored.event.payload.id.startsWith("message:peer:"),
      ),
      Stream.runHead,
      Effect.map((row) =>
        Option.isSome(row) && row.value.event.type === "message.updated"
          ? row.value.event.payload
          : undefined,
      ),
    );

it.effect("peer handoff uses the caller's one-way link for the exact run on an older box", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, thread } = yield* setupDelegation();
      const target = ThreadId.make("thread:independent");
      yield* Ref.set(thread.launched, target);
      yield* Ref.set(b.descriptor, olderBox);
      const sent = yield* a.call("t3_thread_send", {
        threadId: target,
        environmentId: box.environmentId,
        message: "review the patch",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toMatchObject({
        runId: boxLaterRunId,
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      });
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(0);
      yield* Ref.set(thread.reply, "An earlier unrelated answer.");
      yield* Ref.set(thread.laterReply, "The review is complete.");
      yield* Ref.set(thread.pageSize, 8);
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const notice = yield* peerNotice(a, parentThreadId);
      expect(notice?.text).toContain("The review is complete.");
      expect(notice?.text).not.toContain("An earlier unrelated answer.");
      expect(notice?.text).toContain(boxLaterRunId);
      expect(notice?.text).toContain(box.environmentId);
      expect(notice?.text).toContain(target);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peer handoff recovers one callback for repeated auto steers and retires missing links",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, { steerAuto: true });
        const target = ThreadId.make("thread:active-review");
        yield* Ref.set(thread.launched, target);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            for (const key of ["first", "second"]) {
              const sent = yield* before.call("t3_thread_send", {
                threadId: target,
                environmentId: box.environmentId,
                mode: "auto",
                message: key,
                clientRequestId: key,
              });
              expect(sent.structuredContent).toMatchObject({
                delivery: "steered",
                runId: boxLaterRunId,
                next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
              });
            }
            expect(
              yield* sql`SELECT count(*) AS rounds, sum(pending) AS waiting FROM peer_rounds`,
            ).toEqual([{ rounds: 2, waiting: 1 }]);
          }),
        );
        yield* sql`INSERT INTO peer_channels(id,project_id,local_thread,other_thread,other_env)
      VALUES ('lost','project:laptop',${parentThreadId},${target},'unknown-link')`;
        yield* sql`INSERT INTO peer_rounds VALUES('lost','lost',${parentThreadId},${target},${boxLaterRunId},'','',1)`;
        yield* Ref.set(thread.pageSize, 8);
        yield* Ref.set(thread.laterReply, "Finished while offline.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const after = yield* makeLaptop(database, offers);
        yield* linkTo(after.links, b, "full-access");
        yield* after.remote.peers.recover(laptop.environmentId);
        yield* after.remote.peers.recover(laptop.environmentId);
        expect((yield* peerNotice(after, parentThreadId))?.text).toContain(
          "Finished while offline.",
        );
        expect(yield* sql`SELECT pending FROM peer_rounds WHERE channel='lost'`).toEqual([
          { pending: 0 },
        ]);
        expect(
          (yield* after.orchestrator.getThreadProjection(parentThreadId)).messages.filter((m) =>
            m.id.startsWith("message:peer:"),
          ),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peer handoff extends from actual cross-machine usage even when already over budget",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, thread, database } = yield* setupDelegation({ title: "[Coordinator] Review" });
        const target = ThreadId.make("thread:linked-review");
        yield* Ref.set(thread.launched, target);
        const send = (key: string) =>
          a.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: target,
            message: key,
            clientRequestId: key,
          });
        expect((yield* send("start")).isError).toBe(false);
        const now = yield* DateTime.now;
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* a.sink.write({
          events: Array.from({ length: 7 }, (_, n) => ({
            id: EventId.make(`incoming:${n}`),
            type: "message.updated" as const,
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: MessageId.make(`incoming:${n}`),
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentRootNode,
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
              linkedSender: { threadId: target, environmentId: box.environmentId, title: "Review" },
              role: "user" as const,
              text: "incoming",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          })),
        });
        expect(JSON.stringify((yield* send("over")).content)).toContain("paused after 8");
        const [channel] = yield* sql<{
          id: string;
        }>`SELECT id FROM peer_channels WHERE state='paused'`;
        // A local worker may share an ID with the other endpoint on the box.
        const linkedSender = {
          threadId: target,
          environmentId: box.environmentId,
          title: "Review",
        };
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:worker"),
          threadId: target,
          projectId: ProjectId.make("project:laptop"),
          title: "Worker",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          linkOrigin: { sessionId: "link:box", label: "Box", access: "full-access" },
          delegatedFrom: { ...linkedSender, projectId: boxProject },
        });
        const coordinator = {
          ...parentScope,
          thread: { ...parentScope.thread!, coordinator: true },
        };
        const wrongEnd = yield* a.call(
          "t3_peer_channel",
          { threadId: target, chainId: channel!.id, action: "close" },
          coordinator,
        );
        expect(wrongEnd.isError).toBe(true);
        for (let n = 0; n < 6; n++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`delegate:${n}`),
            threadId: target,
            messageId: MessageId.make(`delegate:${n}`),
            linkedSender,
            text: "Follow up",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
        }
        const reply = yield* a.call(
          "t3_thread_send",
          { threadId: target, environmentId: box.environmentId, message: "Worker reply" },
          { ...parentScope, thread: { ...parentScope.thread!, threadId: target } },
        );
        expect(reply.isError, JSON.stringify(reply.content)).toBe(false);
        const extended = yield* a.call(
          "t3_peer_channel",
          { threadId: parentThreadId, chainId: channel!.id, action: "extend", rounds: 1 },
          coordinator,
        );
        expect(extended.structuredContent).toMatchObject({ state: "open", remaining: 1 });
        expect((yield* send("over")).isError).toBe(false);
        expect(JSON.stringify((yield* send("stop")).content)).toContain("paused after 9");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peer handoff counts both directions once, pauses with a summary, and only the Coordinator can extend it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, database } = yield* setupDelegation();
        const target = ThreadId.make("thread:review");
        const coordinator = ThreadId.make("thread:coordinator");
        for (const id of [target, coordinator]) {
          yield* a.orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${id}`),
            threadId: id,
            projectId: ProjectId.make("project:laptop"),
            title: id === coordinator ? "[Coordinator] Review" : "Reviewer",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }
        const send = (n: number) =>
          a.call("t3_thread_send", {
            threadId: target,
            message: `patch ${n}`,
            mode: "queue",
            clientRequestId: `round-${n}`,
          });
        const first = yield* send(1);
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        expect((yield* send(1)).structuredContent).toMatchObject({
          runId: (first.structuredContent as { runId: string }).runId,
        });
        const run = (yield* a.orchestrator.getThreadProjection(target)).runs[0]!;
        const reverse = yield* a.call(
          "t3_thread_send",
          {
            threadId: parentThreadId,
            message: "patch 2",
            mode: "queue",
            clientRequestId: "round-2",
          },
          { ...parentScope, thread: { ...parentScope.thread!, threadId: target } },
        );
        expect(reverse.isError, JSON.stringify(reverse.content)).toBe(false);
        const now = yield* DateTime.now;
        yield* a.sink.write({
          commandId: CommandId.make("complete:review"),
          events: [
            {
              type: "run.updated",
              id: EventId.make("review:completed"),
              threadId: target,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        expect((yield* peerNotice(a, parentThreadId))?.text).toContain(run.id);
        for (let n = 3; n <= 6; n++) {
          const sent = yield* send(n);
          expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        }
        const review = yield* a.orchestrator.getThreadProjection(target);
        expect(review.messages.filter((m) => m.text.includes("请收窄范围"))).toHaveLength(3);
        expect((yield* a.orchestrator.getThreadProjection(coordinator)).messages).toHaveLength(0);
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("direct:correction"),
          threadId: target,
          messageId: MessageId.make("direct:message"),
          text: "Keep **this** wording.\n\n- one\n- two",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const sql = Context.get(database, SqlClient.SqlClient);
        const unread = PeerActivity.prepare(sql, ProjectId.make("project:laptop"), coordinator);
        const side = yield* unread;
        expect(side.text).toContain("<user_side_conversations>");
        expect(side.text).toContain("patch 1");
        expect(side.text).not.toContain("patch 2");
        expect(side.text).not.toContain("direct:message");
        yield* side.accepted;
        const cursor = yield* PeerActivity.activity(sql, ProjectId.make("project:laptop"), {
          threadId: target,
          cursor: 0,
        });
        expect(cursor).toHaveLength(1);
        const direct = (yield* a.orchestrator.getThreadProjection(target)).messages.find(
          (m) => m.id === "direct:message",
        )!;
        const reply = (runId: RunId, streaming: boolean) =>
          a.sink.write({
            commandId: CommandId.make(`reply:${runId}:${streaming}`),
            events: [
              {
                type: "message.updated",
                id: EventId.make(`event:reply:${runId}:${streaming}`),
                threadId: target,
                runId,
                occurredAt: now,
                payload: {
                  ...direct,
                  id: MessageId.make(`answer:${runId}`),
                  runId,
                  role: "assistant",
                  createdBy: "agent",
                  streaming,
                  text: "reviewed",
                },
              },
            ],
          });
        yield* reply(direct.runId!, false);
        const later = yield* unread;
        expect(later.text).toContain("Keep **this** wording.\n\n- one\n- two");
        expect(later.text).toContain("Thread output: reviewed");
        yield* later.accepted;
        expect((yield* unread).text).toBe("");
        const after = PeerActivity.activity(sql, ProjectId.make("project:laptop"), {
          threadId: target,
          cursor: cursor[0]!.seq,
        });
        yield* reply(review.runs[1]!.id, true);
        expect(yield* after).toEqual([]);
        yield* reply(review.runs[1]!.id, false);
        expect((yield* after).map((item) => item.body)).toEqual([
          expect.stringContaining("Thread output: reviewed"),
        ]);
        const paused = yield* send(7);
        expect(paused.isError).toBe(true);
        expect(JSON.stringify(paused.content)).toContain("paused after 6");
        const alert = yield* peerNotice(a, coordinator);
        expect(alert?.text).toContain("patch 6");
        expect((yield* send(8)).isError).toBe(true);
        const [channel] = yield* sql<{
          id: string;
        }>`SELECT id FROM peer_channels WHERE state='paused'`;
        const decision = { threadId: target, chainId: channel!.id, action: "extend", rounds: 1 };
        expect(yield* Effect.flip(a.call("t3_peer_channel", decision))).toBeInstanceOf(
          McpSchema.InvalidParams,
        );
        const owner = {
          ...parentScope,
          thread: { ...parentScope.thread!, threadId: coordinator, coordinator: true },
        };
        const approved = yield* a.call("t3_peer_channel", decision, owner);
        expect(approved.isError, JSON.stringify(approved.content)).toBe(false);
        expect((yield* send(7)).isError).toBe(false);
        expect((yield* send(8)).isError).toBe(true);
        const replacement = ThreadId.make("thread:replacement");
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("new:coordinator"),
          threadId: replacement,
          projectId: ProjectId.make("project:laptop"),
          title: "[Coordinator] Replacement",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("activate:replacement"),
          threadId: replacement,
          messageId: MessageId.make("activate:replacement"),
          text: "Close the channel.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const closed = yield* a.call(
          "t3_peer_channel",
          { threadId: target, chainId: channel!.id, action: "close" },
          { ...owner, thread: { ...owner.thread, threadId: replacement } },
        );
        expect(closed.structuredContent).toMatchObject({ state: "closed", remaining: 0 });
        expect(JSON.stringify((yield* send(9)).content)).toContain("closed");
        const separate = yield* a.call("t3_thread_send", {
          threadId: replacement,
          message: "separate channel",
          clientRequestId: "separate-1",
        });
        expect(separate.isError, JSON.stringify(separate.content)).toBe(false);
        expect(
          yield* sql`SELECT count(*) AS used FROM peer_rounds WHERE channel!=${channel!.id}`,
        ).toEqual([{ used: 1 }]);
        expect((yield* a.orchestrator.getThreadProjection(coordinator)).messages).toHaveLength(2);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peer handoff returns a paused cloud channel to its Coordinator over the original one-way link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const { a, b, thread, offers, database } = yield* setupDelegation({
          box: { store },
          title: "[Coordinator] Laptop",
        });
        yield* Ref.set(b.descriptor, {
          ...box,
          capabilities: { ...box.capabilities, peerActivity: true },
        });
        yield* delegateToBox(a);
        const target = (yield* Ref.get(thread.launched))!;
        const sql = Context.get(store, SqlClient.SqlClient);
        const cloud = yield* makeLaptop(store, offers);
        const reviewer = ThreadId.make("thread:cloud-review");
        const origin = (yield* Ref.get(thread.delegatedFrom))!;
        const linkOrigin = (yield* Ref.get(thread.linkOrigin))!;
        for (const threadId of [target, reviewer]) {
          yield* cloud.orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: boxProject,
            title: "Cloud worker",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            ...(threadId === target ? { delegatedFrom: origin, linkOrigin } : {}),
          });
        }
        yield* Ref.set(thread.real, cloud.threads);
        yield* cloud.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("activate:cloud"),
          threadId: target,
          messageId: MessageId.make("activate:cloud"),
          text: "Start review.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        // A delegated worker cannot start a separate peer thread. The independent
        // review thread can initiate the channel back to that worker in the same project.
        const refused = yield* cloud.call(
          "t3_thread_send",
          { threadId: reviewer, message: "Start a peer channel" },
          {
            ...parentScope,
            environmentId: box.environmentId,
            thread: { ...parentScope.thread!, threadId: target },
          },
        );
        expect(refused.isError).toBe(true);
        yield* cloud.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("activate:reviewer"),
          threadId: reviewer,
          messageId: MessageId.make("activate:reviewer"),
          text: "Start review.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const send = (round: number) =>
          cloud.call(
            "t3_thread_send",
            {
              threadId: target,
              message: `cloud review ${round}`,
              mode: "queue",
              clientRequestId: `cloud:${round}`,
            },
            {
              ...parentScope,
              environmentId: box.environmentId,
              thread: { ...parentScope.thread!, threadId: reviewer },
            },
          );
        for (let round = 1; round <= 6; round++) {
          const sent = yield* send(round);
          expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        }
        expect(JSON.stringify((yield* send(7)).content)).toContain("paused after 6");
        const [channel] = yield* sql<{
          id: string;
        }>`SELECT id FROM peer_channels WHERE state='paused'`;
        const sync = a.remote.peers.syncTarget(
          laptop.environmentId,
          parentThreadId,
          box.environmentId,
          target,
        );
        yield* sync;
        yield* sync;
        const messages = (yield* a.orchestrator.getThreadProjection(
          parentThreadId,
        )).messages.filter((m) => m.text.includes("Peer channel paused after 6"));
        expect(messages).toHaveLength(1);
        const reviewed = yield* cloud.orchestrator.getThreadProjection(target);
        const now = yield* DateTime.now;
        const discarded = ["failed", "cancelled", "rolled_back"] as const;
        yield* cloud.sink.write({
          events: discarded.map((status, index) => {
            const run = reviewed.runs[index + 1]!;
            return {
              type: "run.updated" as const,
              id: EventId.make(`discard:${status}`),
              threadId: target,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status, completedAt: now },
            };
          }),
        });
        const approved = yield* a.call(
          "t3_peer_channel",
          {
            environmentId: box.environmentId,
            threadId: target,
            chainId: channel!.id,
            action: "extend",
            rounds: 2,
          },
          { ...parentScope, thread: { ...parentScope.thread!, coordinator: true } },
        );
        expect(approved.isError, JSON.stringify(approved.content)).toBe(false);
        expect(approved.structuredContent).toMatchObject({ state: "open", remaining: 5 });
        expect((yield* send(7)).isError).toBe(false);
        const home = Context.get(database, SqlClient.SqlClient);
        yield* home`INSERT INTO peer_subscriptions (coordinator,environment,target) VALUES
          (${parentThreadId},${box.environmentId},'thread:missing'),
          (${parentThreadId},'unknown-link',${target}),
          ('thread:missing',${box.environmentId},${target})`;
        const probes = yield* Ref.get(b.probes);
        yield* a.remote.peers.sync(laptop.environmentId);
        expect(yield* Ref.get(b.probes)).toBe(probes + 1);
        expect(yield* home`SELECT target,cursor FROM peer_subscriptions`).toEqual([
          { target, cursor: 0 },
        ]);
        yield* cloud.orchestrator.dispatch({
          type: "thread.archive",
          threadId: target,
          commandId: CommandId.make("archive:cloud"),
        });
        yield* sync;
        expect(yield* home`SELECT * FROM peer_subscriptions`).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "allows only a project Coordinator to launch a scoped topic and rejects worker launch tools before forwarding",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, thread } = yield* setupDelegation({
          title: "[Coordinator] Project",
          startRemote: true,
          box: { workspaceRoot: yield* makeBoxRepo },
        });
        const worker = { ...parentScope, thread: { ...parentScope.thread!, subagent: true } };
        const response = yield* a.call(
          "delegate_task",
          { task: "again", target: { environmentId: box.environmentId } },
          worker,
        );
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response.content)).toContain("L3");
        const input = {
          task: "Own this topic",
          topic: true,
          clientRequestId: "topic",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: boxClaude.instanceId,
            model: boxClaude.models[0]!.slug,
          },
        };
        const noGrant = yield* a.call("delegate_task", input);
        expect(noGrant.isError).toBe(true);
        expect(yield* Ref.get(thread.launched)).toBeNull();
        const coordinator = {
          ...parentScope,
          thread: { ...parentScope.thread!, coordinator: true },
        };
        const mismatch = yield* a.call(
          "delegate_task",
          { ...input, target: { ...input.target, projectId: "wrong-project" } },
          coordinator,
        );
        expect(mismatch.isError).toBe(true);
        expect(yield* Ref.get(thread.launched)).toBeNull();
        const accepted = yield* a.call("delegate_task", input, coordinator);
        expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
        expect(yield* Ref.get(thread.delegatedFrom)).toMatchObject({
          assignment: {
            topic: true,
            depth: 1,
            parent: { environmentId: laptop.environmentId, threadId: parentThreadId },
          },
          workerMcpServers: [],
        });
        expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy?.type).toBe("worktree");
        const { taskId, remoteChild } = accepted.structuredContent as {
          taskId: NodeId;
          remoteChild: { threadId: ThreadId };
        };
        yield* Ref.set(thread.reply, null);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect((yield* taskResult(a, taskId))?.status).toBe("failed");
        const sent = yield* a.call(
          "t3_thread_send",
          {
            environmentId: box.environmentId,
            threadId: remoteChild.threadId,
            message: "Finish after review.",
          },
          coordinator,
        );
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const followUp = yield* taskResult(
          a,
          (sent.structuredContent as { taskId: NodeId }).taskId,
        );
        expect(followUp).toMatchObject({ assignment: { topic: true, depth: 1 }, status: "failed" });
        expect(followUp?.result).toContain("Topic delivery blocked");
        expect(followUp?.result).toContain("ended without a reply");
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      expect(delegated).not.toHaveProperty("childNodeId");
      expect(delegated).not.toHaveProperty("childThreadId");
      expect(delegated).not.toHaveProperty("childRunId");
      expect(delegated).not.toHaveProperty("latestTerminalRunId");
      expect(delegated).not.toHaveProperty("latestTerminalStatus");
      expect(delegated).not.toHaveProperty("latestTerminalSummary");
      expect(delegated).not.toHaveProperty("latestTerminalResultContextTransferId");
      expect(delegated).not.toHaveProperty("pendingApproval");
      // The box launched it in the project with the same repository.
      const launched = (yield* Ref.get(thread.launched))!;
      expect(delegated.remoteChild.threadId).toBe(
        threadCode(box.environmentId, launched).slice(0, 6),
      );
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(`t3://${delegated.remoteChild.threadId}`);
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        assignment: {
          depth: 1,
          parent: { environmentId: laptop.environmentId, threadId: parentThreadId },
        },
        icon: "doc",
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
        projectId: ProjectId.make("project:laptop"),
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toMatchObject([
        { icon: "doc" },
      ]);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        hasPendingQuestion: false,
      });
      expect(running.structuredContent).not.toHaveProperty("childNodeId");
      expect(running.structuredContent).not.toHaveProperty("childThreadId");
      expect(running.structuredContent).not.toHaveProperty("summary");
      expect(running.structuredContent).not.toHaveProperty("pendingApproval");
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
      });
      expect(status.structuredContent).not.toHaveProperty("childNodeId");
      expect(status.structuredContent).not.toHaveProperty("latestTerminalSummary");
      expect(status.structuredContent).not.toHaveProperty("latestTerminalRunId");
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("preserves remote observation guards with no active parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.reply, "Remote result remains available.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );

      const parent = yield* a.projections.getThreadRecords(parentThreadId, ["runs", "subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      const parentRun = parent.runs.find((run) => run.id === parentRunId);
      if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
      const now = yield* DateTime.now;
      const completedParentRun: OrchestrationV2Run = {
        ...parentRun,
        status: "completed",
        completedAt: now,
      };
      yield* a.sink.write({
        commandId: CommandId.make("command:change-remote-result-observer"),
        events: [
          {
            id: EventId.make("event:change-remote-result-observer"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: completedParentRun.id,
            providerInstanceId: completedParentRun.providerInstanceId,
            occurredAt: now,
            payload: completedParentRun,
          },
        ],
      });

      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.isError).toBe(true);
      expect(status.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "parent_not_active",
            message: "The calling provider no longer owns an active thread run.",
          }),
        },
      ]);
      const unacknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
      expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      // The parent runs with full access; the link allows less.
      const { thread, a } = yield* setupDelegation({
        access: "auto-accept-edits",
        parentModelSelection,
      });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        const { thread, a } = yield* setupDelegation({
          access,
          parentModelSelection: { ...modelSelection, options: [effort, mode] },
        });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there runs on it with the options saved there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b } = yield* setupDelegation();
      const saved = {
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      yield* b.settings.updateSettings({ defaultModelSelection: saved });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(saved);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, a, offers } = yield* setupDelegation();

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({
        status: "cancelled",
        completionDelivery: { state: "disposed" },
      });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, offers, b } = yield* setupDelegation({ box: { waitForReport: true } });
      yield* b.settings.updateSettings({
        mcpServers: {
          notion: {
            enabled: true,
            transport: { type: "stdio", command: "notion", args: [], env: [] },
          },
          off: { enabled: false, transport: { type: "stdio", command: "off", args: [], env: [] } },
        },
      });

      const brief = {
        task: "Review the diff.",
        userRequest: "  只看导出功能。\n不要改文件。  ",
        role: "review",
      } as const;
      const tooLong = yield* a.call("delegate_task", {
        ...brief,
        userRequest: "x".repeat(120_000),
        target: { environmentId: box.environmentId },
      });
      expect(tooLong.isError).toBe(true);
      expect(JSON.stringify(tooLong.content)).toContain("Remote launch exceeds");
      const coordinator = { ...parentScope, thread: { ...parentScope.thread!, coordinator: true } };
      const refused = yield* a.call(
        "delegate_task",
        {
          ...brief,
          target: { environmentId: box.environmentId },
          mcpServers: ["off", "notoin"],
        },
        coordinator,
      );
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("Available in this project: notion");
      expect(yield* Ref.get(thread.delegatedFrom)).toBeNull();
      const result = yield* a.call(
        "delegate_task",
        {
          ...brief,
          target: { environmentId: box.environmentId },
          clientRequestId: "review-on-box",
          mcpServers: ["notion"],
        },
        coordinator,
      );
      expect(yield* Ref.get(thread.delegatedFrom)).toMatchObject({ workerMcpServers: ["notion"] });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      expect(yield* Ref.get(thread.message)).toBe(taskPrompt(brief));

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.reportRequested);
      expect(yield* SubscriptionRef.get(offers)).toEqual([]);
      expect(
        (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.result,
      ).toBeNull();
      const report = { headline: "Review ready" };
      yield* Deferred.succeed(thread.report, report);
      const task = yield* taskResult(a, taskId);
      expect(task?.report).toEqual(report);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        output: report,
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
      });
      expect(status.structuredContent).not.toHaveProperty("executedModel");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupDelegation();

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports the failed remote run's error instead of its earlier reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Working before the provider failed.");
      const error = "Provider failed: authentication expired on the destination.";
      yield* Ref.set(thread.error, error);
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        result: error,
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "failed",
        summary: error,
        latestTerminalStatus: "failed",
      });
      expect(status.structuredContent).not.toHaveProperty("latestTerminalSummary");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          expect(pages[0]).toMatchObject({ view: "activity", maxCharsPerItem: 20_000 });
          // Only the newest page carries whole texts; a result further back is read on its own.
          for (const read of pages.slice(1)) expect(read.maxCharsPerItem).toBe(1);
          const cursors = pages.map((read) => read.beforePosition ?? -1);
          expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
          expect(cursors).toEqual([...new Set(cursors)].sort((left, right) => right - left));
          if (scenario === "tail-error") expect(pages).toHaveLength(1);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

const refusals = {
  "older-peer":
    "Invalid parameters for tool 't3_thread_read': Unknown argument \"beforePosition\". Accepted arguments: threadId, afterPosition.",
  "oldest-peer":
    "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"beforePosition\"]",
};

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "late-item",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "interrupted",
  "older-peer",
  "oldest-peer",
] as const)("reads a task's reply from the newest page back (%s)", (scenario) =>
  Effect.gen(function* () {
    const refusal =
      scenario === "older-peer" || scenario === "oldest-peer" ? refusals[scenario] : undefined;
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch, (input) =>
      input.beforePosition === undefined ? undefined : refusal,
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: "assistant_message",
          }));
        const last = ["terminal", "long", "no-run", "interrupted"].includes(scenario);
        const timeline: Array<TimelineEntry> = [
          ...history(150, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          // One full page, so the reply is the first item of the next.
          ...(last ? [] : history(scenario === "late-item" ? 10 : 200, boxLaterRunId, "later")),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, scenario === "late-item" ? 10 : 100);
        const changed =
          scenario === "growing"
            ? [...timeline, ...history(101, boxLaterRunId, "growth")]
            : scenario === "shrinking"
              ? timeline.slice(0, 151)
              : scenario === "late-item"
                ? [...history(1, boxRunId, "late"), ...timeline]
                : undefined;
        if (changed !== undefined) {
          yield* Ref.set(thread.beforeNextPage, Ref.set(thread.timeline, changed));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeNextPage,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status = scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:next-page"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        const cursors = pages.map((read) => read.beforePosition);
        expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
        if (last) expect(pages).toHaveLength(1);
        if (refusal !== undefined) {
          // Asked once, then scanned from the start with the cursor every peer accepts.
          expect(cursors.slice(1).every((cursor) => cursor === undefined)).toBe(true);
          expect(pages.at(1)?.afterPosition).toBe(0);
        }
        // Positions that moved between two pages start the read over.
        const restarts = cursors.filter((cursor) => cursor === Number.MAX_SAFE_INTEGER).length;
        expect(restarts).toBe(scenario === "late-item" || scenario === "shrinking" ? 2 : 1);
        const refills = reads.filter((read) => read.itemId !== undefined);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(task?.completionDelivery?.state).toBe("claimed");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { database, a } = yield* setupDelegation();

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain((yield* Ref.get(thread.launched))!);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect(
  "t3_thread_send checks the peer before switching and tracks the selection resolved there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, b } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Ready.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const input = {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Review again.",
          providerInstanceId: boxClaude.instanceId,
          model: boxClaude.models[0]!.slug,
          options: { effort: "high" },
          freshContext: true,
          clientRequestId: "follow-up",
        };
        yield* Ref.set(b.descriptor, olderBox);
        const refused = yield* a.call("t3_thread_send", input);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("Upgrade the linked environment");
        expect(yield* Ref.get(thread.sent)).toEqual([]);
        yield* Ref.set(b.descriptor, box);
        const sent = yield* a.call("t3_thread_send", input);
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
        const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        expect(subagents.find((task) => task.id === followUpId)).toMatchObject({
          driver: boxClaude.driver,
          modelSelection: {
            instanceId: boxClaude.instanceId,
            model: input.model,
            options: [{ id: "effort", value: "high" }],
          },
        });
        expect(yield* Ref.get(thread.sent)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
        userRequest: "**Keep** the filter.",
        reportMode: "brief",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect((yield* Ref.get(thread.sent))[0]).toMatch(
        /一句话[\s\S]*\*\*Keep\*\* the filter[\s\S]*Now run the slow suite too/u,
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("retains depth two when a topic follows up with its own linked worker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, thread } = yield* setupDelegation({ startRemote: true });
      const root = ThreadId.make("coordinator");
      const parent = (yield* a.orchestrator.getThreadProjection(parentThreadId)).thread;
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("event:laptop-topic"),
            type: "thread.metadata-updated",
            threadId: parentThreadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...parent,
              workerMcpServers: [],
              lineage: {
                parentThreadId: root,
                rootThreadId: root,
                relationshipToParent: "subagent",
                assignment: {
                  depth: 1,
                  topic: true,
                  parent: { threadId: root, environmentId: laptop.environmentId },
                },
              },
            },
          },
        ],
      });
      const topic = {
        ...parentScope,
        thread: { ...parentScope.thread!, subagent: true, topicCoordinator: true },
      };
      const accepted = yield* a.call(
        "delegate_task",
        {
          task: "Check the change",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: boxClaude.instanceId,
            model: boxClaude.models[0]!.slug,
          },
        },
        topic,
      );
      expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
      const { taskId, remoteChild } = accepted.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      yield* Ref.set(thread.reply, "Done");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* taskResult(a, taskId);
      expect(first?.assignment?.depth).toBe(2);
      const sent = yield* a.call(
        "t3_thread_send",
        {
          environmentId: box.environmentId,
          threadId: remoteChild.threadId,
          message: "Check again",
        },
        topic,
      );
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(
        yield* taskResult(a, (sent.structuredContent as { taskId: NodeId }).taskId),
      ).toMatchObject({
        assignment: first?.assignment,
        status: "completed",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        assignment: {
          depth: 1,
          parent: { environmentId: laptop.environmentId, threadId: parentThreadId },
        },
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up is still a task when an old run of its parent cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, database, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      const now = yield* DateTime.now;
      const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = runs.find((candidate) => candidate.id === parentRunId)!;
      const oldRunId = RunId.make("run:laptop-parent:old");
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-old-run"),
        events: [
          {
            id: EventId.make("event:seed-old-run:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: oldRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              id: oldRunId,
              ordinal: run.ordinal + 1,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${oldRunId}`;

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toHaveProperty("taskId");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/**
 * Delegates Run 1 onto a real OrchestrationV2 thread on the box so queued follow-ups exercise
 * the real `sendToThread` and `waitForThread` state machine across the peer link.
 */
const setupInFlightRealRemoteRun = Effect.gen(function* () {
  const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
  yield* Ref.set(
    thread.afterLaunch,
    Effect.gen(function* () {
      const remoteThreadId = (yield* Ref.get(thread.launched))!;
      const now = yield* DateTime.now;
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:create:box-in-flight:${remoteThreadId}`),
        createdBy: "user",
        creationSource: "web",
        threadId: remoteThreadId,
        projectId: boxProject,
        title: "Suite on the box",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const userMessageId = MessageId.make(`msg:${boxRunId}`);
      const boxProviderThreadId = ProviderThreadId.make(`provider-thread:${remoteThreadId}`);
      const boxRootNodeId = NodeId.make(`node:root:${boxRunId}`);
      yield* a.sink.write({
        commandId: CommandId.make(`command:seed:box-run-1:${remoteThreadId}`),
        events: [
          {
            id: EventId.make(`event:seed-box-provider-thread:${remoteThreadId}`),
            type: "provider-thread.updated",
            threadId: remoteThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: boxProviderThreadId,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: remoteThreadId,
              ownerNodeId: boxRootNodeId,
              nativeThreadRef: {
                driver,
                nativeId: `native:${remoteThreadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:seed-box-node-1:${remoteThreadId}`),
            type: "node.updated",
            threadId: remoteThreadId,
            runId: boxRunId,
            nodeId: boxRootNodeId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: boxRootNodeId,
              threadId: remoteThreadId,
              runId: boxRunId,
              parentNodeId: null,
              rootNodeId: boxRootNodeId,
              kind: "root_turn",
              status: "running",
              countsForRun: true,
              providerThreadId: boxProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`event:seed-box-msg-1:${remoteThreadId}`),
            type: "message.updated",
            threadId: remoteThreadId,
            runId: boxRunId,
            occurredAt: now,
            payload: {
              id: userMessageId,
              threadId: remoteThreadId,
              runId: boxRunId,
              nodeId: boxRootNodeId,
              createdBy: "agent",
              creationSource: "mcp",
              role: "user",
              text: "Run the full suite on the box.",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:seed-box-user-item-1:${remoteThreadId}`),
            type: "turn-item.updated",
            threadId: remoteThreadId,
            runId: boxRunId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:user:${boxRunId}`),
              threadId: remoteThreadId,
              runId: boxRunId,
              nodeId: boxRootNodeId,
              createdBy: "agent",
              creationSource: "mcp",
              providerThreadId: boxProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "user_message",
              messageId: userMessageId,
              text: "Run the full suite on the box.",
              attachments: [],
              inputIntent: "turn_start",
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:seed-box-run-1:${remoteThreadId}`),
            type: "run.updated",
            threadId: remoteThreadId,
            runId: boxRunId,
            nodeId: boxRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: boxRunId,
              threadId: remoteThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: boxProviderThreadId,
              userMessageId,
              rootNodeId: boxRootNodeId,
              activeAttemptId: RunAttemptId.make("attempt:box:1"),
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      yield* Ref.set(thread.real, a.threads);
    }).pipe(Effect.orDie),
  );
  const delegated = yield* delegateToBox(a);
  const remoteThreadId = (yield* Ref.get(thread.launched))!;

  const queueSend = (message: string, clientRequestId?: string) =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        mode: "queue",
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
          return sent.structuredContent as {
            readonly threadId: ThreadId;
            readonly messageId: MessageId;
            readonly runId: RunId;
            readonly taskId?: NodeId;
            readonly status: string;
            readonly delivery: string;
          };
        }),
      );

  const setBoxRunStatus = (runId: RunId, status: OrchestrationV2Run["status"]) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs.find(
        (candidate) => candidate.id === runId,
      )!;
      yield* a.sink.write({
        commandId: CommandId.make(`command:box-run-status:${runId}:${status}`),
        events: [
          {
            id: EventId.make(`event:box-run-status:${runId}:${status}`),
            type: "run.updated",
            threadId: remoteThreadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              status,
              startedAt: run.startedAt ?? now,
              completedAt: status === "completed" ? now : null,
            },
          },
        ],
      });
    });

  const finishBoxRun = (runId: RunId, replyText: string, ordinal: number) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const run = projection.runs.find((candidate) => candidate.id === runId)!;
      const rootNode =
        run.rootNodeId === null
          ? undefined
          : projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      yield* a.sink.write({
        commandId: CommandId.make(`command:box-run-complete:${runId}`),
        events: [
          ...(rootNode === undefined
            ? []
            : [
                {
                  id: EventId.make(`event:box-node-done:${runId}`),
                  type: "node.updated" as const,
                  threadId: remoteThreadId,
                  runId,
                  nodeId: rootNode.id,
                  driver,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "completed" as const, completedAt: now },
                },
              ]),
          {
            id: EventId.make(`event:box-reply:${runId}`),
            type: "turn-item.updated",
            threadId: remoteThreadId,
            runId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:reply:${runId}`),
              threadId: remoteThreadId,
              runId,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              type: "assistant_message",
              messageId: MessageId.make(`msg:reply:${runId}`),
              text: replyText,
              streaming: false,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:box-run-done:${runId}`),
            type: "run.updated",
            threadId: remoteThreadId,
            runId,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              status: "completed",
              startedAt: run.startedAt ?? now,
              completedAt: now,
            },
          },
        ],
      });
    });

  const completeParentRun = (runId: RunId) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const run = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (candidate) => candidate.id === runId,
      )!;
      yield* a.sink.write({
        commandId: CommandId.make(`command:parent-run-complete:${runId}`),
        events: [
          {
            id: EventId.make(`event:parent-run-complete:${runId}`),
            type: "run.updated",
            threadId: parentThreadId,
            runId,
            nodeId: run.rootNodeId ?? parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
    });

  const parentWakeCount = (
    seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
  ) => seen.filter((offer) => offer.threadId === parentThreadId).length;

  const awaitNextParentWake = (wokenBefore: number) =>
    SubscriptionRef.changes(offers).pipe(
      Stream.filter((seen) => parentWakeCount(seen) > wokenBefore),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

  const readDelivery = () =>
    a.orchestrator
      .getThreadProjection(parentThreadId)
      .pipe(
        Effect.map(
          (projection) =>
            projection.runs.find((run) => run.id === parentRunId)?.delegatedCompletion?.delivery ??
            null,
        ),
      );

  const deliverAndFinalizeWake = (expectedGeneration: number, expectedTaskId: NodeId) =>
    Effect.gen(function* () {
      const delivery = yield* readDelivery();
      expect(delivery).not.toBeNull();
      expect(delivery?.generation).toBe(expectedGeneration);
      expect(delivery?.taskIds).toEqual([expectedTaskId]);
      const dispatched = yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:wake-dispatch:gen-${expectedGeneration}`),
        threadId: parentThreadId,
        messageId: delivery!.messageId,
        text: `Delegated task ${expectedTaskId} completed.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId,
          generation: delivery!.generation,
          taskIds: delivery!.taskIds,
        },
      });
      const wakeRunCreated = dispatched.storedEvents.find(
        ({ event }) =>
          event.type === "run.created" && event.payload.userMessageId === delivery!.messageId,
      );
      const wakeRunId =
        wakeRunCreated?.event.type === "run.created" ? wakeRunCreated.event.payload.id : undefined;
      expect(wakeRunId).toBeDefined();
      const afterDispatchSeq = dispatched.sequence;
      yield* completeParentRun(wakeRunId!);
      // Wait for Orchestrator's lifecycle reactor to run finalizeDelegatedCompletionDelivery and clear delivery.
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: afterDispatchSeq,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === parentRunId &&
              event.payload.delegatedCompletion?.delivery === null,
          ),
          Stream.runHead,
        );
      const settled = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(
        settled.subagents.find((task) => task.id === expectedTaskId)?.completionDelivery?.state,
      ).toBe("delivered");
      expect(yield* readDelivery()).toBeNull();
    });

  return {
    a,
    offers,
    delegated,
    remoteThreadId,
    queueSend,
    setBoxRunStatus,
    finishBoxRun,
    completeParentRun,
    parentWakeCount,
    awaitNextParentWake,
    readDelivery,
    deliverAndFinalizeWake,
  };
});

it.effect(
  "a follow-up queued while Run 1 is still running is tracked, transitions pending -> running, and triggers an independent generation 2 wake",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {
          a,
          offers,
          delegated,
          queueSend,
          setBoxRunStatus,
          finishBoxRun,
          completeParentRun,
          parentWakeCount,
          awaitNextParentWake,
          readDelivery,
          deliverAndFinalizeWake,
        } = yield* setupInFlightRealRemoteRun;

        // While Run 1 is still active on the box, queue Run 2 (Case B).
        const queuedRun2 = yield* queueSend("Run the follow-up check.", "case-b-run-2");
        expect(queuedRun2).toMatchObject({
          delivery: "queued",
          status: "queued",
        });
        expect(queuedRun2.runId).not.toBe(boxRunId);
        expect(queuedRun2.taskId).toBeDefined();
        expect(queuedRun2.taskId).not.toBe(delegated.taskId);

        // Retrying the same queued send while Run 1 is still running reuses the recorded task.
        const retriedRun2 = yield* queueSend("Run the follow-up check.", "case-b-run-2");
        expect(retriedRun2.taskId).toBe(queuedRun2.taskId);

        const beforeRun1Done = (yield* a.orchestrator.getThreadProjection(parentThreadId))
          .subagents;
        expect(beforeRun1Done).toHaveLength(2);
        expect(beforeRun1Done.find((task) => task.id === queuedRun2.taskId)).toMatchObject({
          status: "pending",
          result: null,
          remoteChild: { runId: queuedRun2.runId },
        });

        // Parent finishes its foreground turn and goes idle waiting for async completions.
        yield* completeParentRun(parentRunId);

        // Run 1 finishes on the box and wakes the parent (generation 1) without disturbing queued Run 2.
        const wakesBefore1 = parentWakeCount(yield* SubscriptionRef.get(offers));
        yield* finishBoxRun(boxRunId, "Run 1 finished on the box.", 2);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Run 1 finished on the box.",
        });
        yield* awaitNextParentWake(wakesBefore1);
        // Run 1's wake turn runs and settles, clearing generation 1 delivery before Run 2 starts.
        yield* deliverAndFinalizeWake(1, delegated.taskId);

        // Run 2 is still pending and open; it was not dropped or cancelled when Run 1 settled.
        const afterRun1Done = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
        expect(afterRun1Done.find((task) => task.id === queuedRun2.taskId)).toMatchObject({
          status: "pending",
          result: null,
        });

        // Run 2 starts running on the box; the pending poll observes it and transitions task2 pending -> running.
        yield* setBoxRunStatus(queuedRun2.runId, "running");
        const startedRun2 = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === queuedRun2.taskId &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
        yield* TestClock.adjust(Duration.millis(15_000));
        expect(Option.isSome(yield* Fiber.join(startedRun2))).toBe(true);
        const whileRun2Running = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(
          whileRun2Running.subagents.find((task) => task.id === queuedRun2.taskId)?.status,
        ).toBe("running");
        expect(whileRun2Running.nodes.find((node) => node.id === queuedRun2.taskId)?.status).toBe(
          "running",
        );
        expect(
          whileRun2Running.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === queuedRun2.taskId,
          )?.status,
        ).toBe("running");

        // Run 2 completes on the box; parent receives an independent generation 2 completion wake.
        const wakesBefore2 = parentWakeCount(yield* SubscriptionRef.get(offers));
        yield* finishBoxRun(queuedRun2.runId, "Run 2 finished on the box.", 4);
        expect(yield* taskResult(a, queuedRun2.taskId!)).toMatchObject({
          status: "completed",
          result: "Run 2 finished on the box.",
        });
        yield* awaitNextParentWake(wakesBefore2);
        expect(yield* readDelivery()).toMatchObject({
          generation: 2,
          taskIds: [queuedRun2.taskId],
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "multiple follow-ups queued while Run 1 is running all complete and wake their parent in sequence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {
          a,
          offers,
          delegated,
          queueSend,
          setBoxRunStatus,
          finishBoxRun,
          completeParentRun,
          parentWakeCount,
          awaitNextParentWake,
          readDelivery,
          deliverAndFinalizeWake,
        } = yield* setupInFlightRealRemoteRun;

        // Queue Run 2 and Run 3 back-to-back while Run 1 is still active (Case A).
        const queuedRun2 = yield* queueSend("Second step on the box.", "case-a-run-2");
        const queuedRun3 = yield* queueSend("Third step on the box.", "case-a-run-3");
        expect(queuedRun2.taskId).toBeDefined();
        expect(queuedRun3.taskId).toBeDefined();
        expect(new Set([delegated.taskId, queuedRun2.taskId, queuedRun3.taskId]).size).toBe(3);

        yield* completeParentRun(parentRunId);

        // Run 1 finishes -> wakes parent (generation 1) and settles.
        const wakesBefore1 = parentWakeCount(yield* SubscriptionRef.get(offers));
        yield* finishBoxRun(boxRunId, "Answer from Run 1.", 2);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Answer from Run 1.",
        });
        yield* awaitNextParentWake(wakesBefore1);
        yield* deliverAndFinalizeWake(1, delegated.taskId);

        // Run 2 finishes -> wakes parent (generation 2, previously dropped!) and settles.
        const wakesBefore2 = parentWakeCount(yield* SubscriptionRef.get(offers));
        yield* setBoxRunStatus(queuedRun2.runId, "running");
        yield* finishBoxRun(queuedRun2.runId, "Answer from Run 2.", 4);
        expect(yield* taskResult(a, queuedRun2.taskId!)).toMatchObject({
          status: "completed",
          result: "Answer from Run 2.",
        });
        yield* awaitNextParentWake(wakesBefore2);
        yield* deliverAndFinalizeWake(2, queuedRun2.taskId!);

        // Run 3 finishes -> wakes parent (generation 3).
        const wakesBefore3 = parentWakeCount(yield* SubscriptionRef.get(offers));
        yield* setBoxRunStatus(queuedRun3.runId, "running");
        yield* finishBoxRun(queuedRun3.runId, "Answer from Run 3.", 6);
        expect(yield* taskResult(a, queuedRun3.taskId!)).toMatchObject({
          status: "completed",
          result: "Answer from Run 3.",
        });
        yield* awaitNextParentWake(wakesBefore3);
        expect(yield* readDelivery()).toMatchObject({
          generation: 3,
          taskIds: [queuedRun3.taskId],
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("periodic reconciliation starts a follower for an unfollowed open remote task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const reconcile = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowReconcileSchedule, reconcile.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* a.remote.start();
      // Wait for the initial startup scan to complete before inserting an unfollowed open task.
      yield* Queue.take(reconcile.failed);

      // Insert the open remote task directly into the projection table, bypassing EventSink so
      // the lifecycle stream does NOT fire and only periodic reconciliation can discover it.
      const remoteThreadId = ThreadId.make("thread:box:reconcile");
      yield* Ref.set(thread.launched, remoteThreadId);
      yield* Ref.set(thread.reply, "Recovered by periodic reconcile.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const missedTaskId = NodeId.make("node:delegated-task:missed-follower");
      const subagentPayload = JSON.stringify({
        id: missedTaskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId: parentRootNode,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          label: "Box",
          runId: boxRunId,
        },
        nativeTaskRef: null,
        prompt: "Queued task that lost its follower.",
        title: "Box task",
        model: "gpt-5.4",
        modelSelection,
        completionWake: "always",
        status: "pending",
        result: null,
        startedAt: nowIso,
        completedAt: null,
        updatedAt: nowIso,
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id,
          thread_id,
          run_id,
          parent_node_id,
          provider,
          driver,
          provider_instance_id,
          provider_thread_id,
          child_thread_id,
          origin,
          status,
          started_at,
          completed_at,
          updated_at,
          completion_delivery_state,
          payload_json
        )
        VALUES (
          ${missedTaskId},
          ${parentThreadId},
          ${parentRunId},
          ${parentRootNode},
          ${instanceId},
          ${driver},
          ${instanceId},
          NULL,
          NULL,
          'app_owned',
          'pending',
          ${nowIso},
          NULL,
          ${nowIso},
          NULL,
          ${subagentPayload}
        )
      `;

      // Before releasing the periodic reconcile tick, confirm no follower started or completed it.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toContainEqual({
        parentThreadId,
        taskId: missedTaskId,
      });
      expect(yield* Ref.get(thread.waitedFor)).toEqual([]);
      expect(
        (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === missedTaskId,
        )?.result,
      ).toBeNull();

      // Release one periodic reconcile tick and verify the missed task completes and wakes its parent.
      yield* Queue.offer(reconcile.retry, undefined);
      expect(yield* taskResult(a, missedTaskId)).toMatchObject({
        status: "completed",
        result: "Recovered by periodic reconcile.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follower resets its retry schedule after a successful poll", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retryIndices = yield* Ref.make<ReadonlyArray<number>>([]);
      const retrySchedule = Schedule.forever.pipe(
        Schedule.tap((meta) => Ref.update(retryIndices, (seen) => [...seen, meta.output])),
      );
      const calls = yield* Ref.make(0);
      // Fail on call 1 (retry index 0), succeed with timedOut on call 2 (resets retry schedule),
      // fail on call 3 (retry index must reset to 0), then finish on call 4.
      const beforeFollow = Ref.updateAndGet(calls, (n) => n + 1).pipe(
        Effect.flatMap((n) => {
          if (n === 1 || n === 3) {
            return Effect.fail(
              new Orchestrator.OrchestratorProjectionError({
                threadId: parentThreadId,
                cause: "transient-poll-failure",
              }),
            );
          }
          if (n === 2) {
            return Ref.set(thread.watchdogPayloads, [{ payload: null }]);
          }
          return Ref.set(thread.reply, "Recovered cleanly.").pipe(
            Effect.andThen(Ref.set(thread.status, "completed")),
            Effect.andThen(Deferred.succeed(thread.finished, undefined)),
            Effect.asVoid,
          );
        }),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retrySchedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered cleanly.",
      });
      expect(yield* Ref.get(retryIndices)).toEqual([0, 0]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const { thread, b, a } = yield* setupDelegation({ startRemote: true });
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = (yield* Ref.get(thread.launched))!;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect(
  "releases every linked question once across overlapping runs and retries transient failures",
  () =>
    Effect.gen(function* () {
      const first = MessageId.make("first"),
        second = MessageId.make("second");
      const calls: string[] = [];
      const release = RemoteDelegation.questionReleaseHandler(
        new Map([
          [first, RuntimeRequestId.make("one")],
          [second, RuntimeRequestId.make("two")],
        ]),
        (id) =>
          Effect.suspend(() => {
            calls.push(id);
            return calls.length === 1 ? Effect.fail("offline" as const) : Effect.void;
          }),
      );
      const work = yield* Effect.forkChild(
        Effect.forEach([first, first, second], (userMessageId) =>
          release({ userMessageId, status: "completed" }),
        ),
      );
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(work);
      expect(calls).toEqual(["one", "one", "two"]);
    }),
);

it("keeps legacy question cursors and signals same-id releases", () => {
  const requestId = RuntimeRequestId.make("q");
  expect(questionCursor([requestId])).toEqual(runtimeRequestCursor([requestId]));
  expect(
    questionCursor([requestId], [{ requestId, triageState: "awaiting_coordinator" }]),
  ).not.toEqual(questionCursor([requestId], [{ requestId, triageState: "escalated_to_user" }]));
});

it.effect("a linked question wakes its parent once and an answer withdraws the queued wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request:node-version"),
        triageState: "awaiting_coordinator",
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:box"),
        },
        createdAt: now,
        resolvedAt: null,
      } as const;
      const event = {
        id: EventId.make("event:question"),
        type: "runtime-request.updated",
        threadId: remoteThreadId,
        runId: run.id,
        occurredAt: now,
        payload: request,
      } as const;
      yield* a.sink.write({ events: [event] });
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      yield* a.sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:escalated"),
            payload: {
              ...request,
              triageState: "escalated_to_user",
              coordinatorRecommendation: { optionIndex: 0, reason: "Supported" },
            },
          },
        ],
      });
      const change = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.pendingQuestions?.[0]?.triageState === "escalated_to_user"
              ? Result.succeed(event.payload.pendingQuestions[0])
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      expect(change.requestId).toBe(request.id);
      expect(change.coordinatorRecommendation?.reason).toBe("Supported");
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      yield* a.sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:answered"),
            payload: { ...request, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === wake.id &&
              event.payload.status === "cancelled",
          ),
          Stream.runHead,
        );
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents.find((task) => task.id === started)?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "wakes parent once for a remote approval and remote non-blocking question, withdraws on resolve, and returns next on remote delegate and follow-up",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const taskStatus = yield* a.call("task_status", { taskId: started });
        expect(taskStatus.isError, JSON.stringify(taskStatus.content)).toBe(false);
        expect(taskStatus.structuredContent).toMatchObject({
          taskId: started,
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        });

        const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
        const now = yield* DateTime.now;
        const approvalRequest = {
          id: RuntimeRequestId.make("request:remote-cmd-approval"),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:box"),
          },
          createdAt: now,
          resolvedAt: null,
        } as const;
        const approvalEvent = {
          id: EventId.make("event:remote-approval-pending"),
          type: "runtime-request.updated",
          threadId: remoteThreadId,
          runId: run.id,
          occurredAt: now,
          payload: approvalRequest,
        } as const;
        yield* a.sink.write({ events: [approvalEvent] });
        const approvalWake = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "message.updated",
          })
          .pipe(
            Stream.filterMap(({ event }) =>
              event.type === "message.updated" && event.payload.text.includes(approvalRequest.id)
                ? Result.succeed(event.payload)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        expect(approvalWake.text).toContain("waiting for user approval (command)");
        expect(approvalWake.text).toContain(box.environmentId);
        expect(approvalWake.text).toContain(remoteThreadId);
        expect(approvalWake.notification?.summary).toBe("Delegated task needs approval");

        // Resolving the remote approval withdraws the queued wake in the parent.
        yield* a.sink.write({
          events: [
            {
              ...approvalEvent,
              id: EventId.make("event:remote-approval-resolved"),
              payload: { ...approvalRequest, status: "resolved", resolvedAt: now },
            },
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === approvalWake.id &&
                event.payload.status === "cancelled",
            ),
            Stream.runHead,
          );

        // A non-blocking remote question (responseCapability: message) also wakes the parent.
        const asyncQuestion = {
          id: RuntimeRequestId.make("request:remote-async-question"),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        } as const;
        const asyncQuestionEvent = {
          id: EventId.make("event:remote-async-question-pending"),
          type: "runtime-request.updated",
          threadId: remoteThreadId,
          runId: run.id,
          occurredAt: now,
          payload: asyncQuestion,
        } as const;
        yield* a.sink.write({ events: [asyncQuestionEvent] });
        const asyncWake = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "message.updated",
          })
          .pipe(
            Stream.filterMap(({ event }) =>
              event.type === "message.updated" && event.payload.text.includes(asyncQuestion.id)
                ? Result.succeed(event.payload)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        expect(asyncWake.text).toContain("asked a question and is still working");
        expect(asyncWake.text).toContain(box.environmentId);

        // Dismissing the non-blocking question withdraws its queued wake.
        yield* a.sink.write({
          events: [
            {
              ...asyncQuestionEvent,
              id: EventId.make("event:remote-async-question-dismissed"),
              payload: { ...asyncQuestion, status: "cancelled", resolvedAt: now },
            },
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === asyncWake.id &&
                event.payload.status === "cancelled",
            ),
            Stream.runHead,
          );

        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(
          parent.messages.filter((message) => message.text.includes(approvalRequest.id)),
        ).toHaveLength(1);
        expect(
          parent.messages.filter((message) => message.text.includes(asyncQuestion.id)),
        ).toHaveLength(1);

        // Tracked remote follow-up via t3_thread_send returns both taskId and next.
        const followUpSend = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Queue a follow-up check.",
          mode: "queue",
        });
        expect(followUpSend.isError, JSON.stringify(followUpSend.content)).toBe(false);
        expect(followUpSend.structuredContent).toMatchObject({
          threadId: threadCode(box.environmentId, remoteThreadId).slice(0, 6),
          delivery: "queued",
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        });
        expect((followUpSend.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

        // Tracked remote follow-up with outputSchema persists hasOutputSchema and omits next.
        const schemaFollowUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Return structured summary.",
          mode: "queue",
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
          },
        });
        expect(schemaFollowUp.isError, JSON.stringify(schemaFollowUp.content)).toBe(false);
        const schemaTaskId = (schemaFollowUp.structuredContent as { taskId?: NodeId }).taskId;
        expect(schemaTaskId).toBeDefined();
        expect(schemaFollowUp.structuredContent).not.toHaveProperty("next");
        const schemaTask = (yield* a.orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.find((task) => task.id === schemaTaskId);
        expect(schemaTask?.remoteChild?.hasOutputSchema).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "omits next when steering a running remote outputSchema task, even alongside a legacy runId-less remote record",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Run 1 done.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const remoteThreadId = delegated.remoteChild.threadId;

        const schemaStarted = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Return structured summary.",
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
          },
        });
        expect(schemaStarted.isError, JSON.stringify(schemaStarted.content)).toBe(false);
        expect(schemaStarted.structuredContent).toMatchObject({
          threadId: remoteThreadId,
          runId: boxLaterRunId,
          delivery: "started",
        });
        expect(schemaStarted.structuredContent).not.toHaveProperty("next");

        // Add a legacy open remote record missing `runId` on the same remote thread to ensure
        // it cannot wildcard-match the steered structured-output run.
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:legacy-remote-task-no-run-id"),
              type: "subagent.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: {
                id: NodeId.make("node:legacy-remote-task-no-run-id"),
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId: NodeId.make("node:parent-root"),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("remote"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                remoteChild: {
                  environmentId: box.environmentId,
                  threadId: (yield* Ref.get(thread.launched))!,
                  label: box.label,
                },
                prompt: "Legacy remote task without runId",
                title: "Legacy task",
                model: "gpt-5.4",
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            },
          ],
        });

        const steeredSchema = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Keep the JSON payload concise.",
          mode: "steer",
        });
        expect(steeredSchema.isError, JSON.stringify(steeredSchema.content)).toBe(false);
        expect(steeredSchema.structuredContent).toMatchObject({
          threadId: remoteThreadId,
          runId: boxLaterRunId,
          delivery: "steered",
        });
        expect(steeredSchema.structuredContent).not.toHaveProperty("next");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "omits next when steering a remote thread tracked only by a legacy record missing runId",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: false });
        yield* Ref.set(thread.runless, true);
        const legacyDelegated = yield* delegateToBox(a);
        const remoteThreadId = legacyDelegated.remoteChild.threadId;

        const steeredLegacyOnly = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Steer unconfirmed run.",
          mode: "steer",
        });
        expect(steeredLegacyOnly.isError, JSON.stringify(steeredLegacyOnly.content)).toBe(false);
        expect(steeredLegacyOnly.structuredContent).toMatchObject({
          threadId: remoteThreadId,
          runId: boxLaterRunId,
          delivery: "steered",
        });
        expect(steeredLegacyOnly.structuredContent).not.toHaveProperty("next");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "keeps next when steering a normal tracked remote task unless outputSchema is requested",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Run 1 done.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const remoteThreadId = delegated.remoteChild.threadId;

        const normalStarted = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Run the normal follow-up.",
        });
        expect(normalStarted.isError, JSON.stringify(normalStarted.content)).toBe(false);
        expect(normalStarted.structuredContent).toMatchObject({
          threadId: remoteThreadId,
          runId: boxLaterRunId,
          delivery: "started",
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        });

        const steeredNormal = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Focus on unit tests.",
          mode: "steer",
        });
        expect(steeredNormal.isError, JSON.stringify(steeredNormal.content)).toBe(false);
        expect(steeredNormal.structuredContent).toMatchObject({
          threadId: remoteThreadId,
          runId: boxLaterRunId,
          delivery: "steered",
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        });

        const steeredWithOutputSchema = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Return JSON instead.",
          mode: "steer",
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
          },
        });
        expect(
          steeredWithOutputSchema.isError,
          JSON.stringify(steeredWithOutputSchema.content),
        ).toBe(false);
        expect(steeredWithOutputSchema.structuredContent).toMatchObject({
          threadId: remoteThreadId,
          runId: boxLaterRunId,
          delivery: "steered",
        });
        expect(steeredWithOutputSchema.structuredContent).not.toHaveProperty("next");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "blocks without tight polling on mixed-case concurrent remote approvals and wakes on change",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
        const now = yield* DateTime.now;
        const upperId = RuntimeRequestId.make("request:ZebraApproval");
        const lowerId = RuntimeRequestId.make("request:alphaApproval");
        const makeApproval = (id: RuntimeRequestId, status: "pending" | "resolved") => ({
          id,
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command" as const,
          status,
          responseCapability: {
            type: "live" as const,
            providerSessionId: ProviderSessionId.make("session:box-mixed"),
          },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        });

        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:remote-mixed-approval-lower"),
              type: "runtime-request.updated",
              threadId: remoteThreadId,
              runId: run.id,
              occurredAt: now,
              payload: makeApproval(lowerId, "pending"),
            },
            {
              id: EventId.make("event:remote-mixed-approval-upper"),
              type: "runtime-request.updated",
              threadId: remoteThreadId,
              runId: run.id,
              occurredAt: now,
              payload: makeApproval(upperId, "pending"),
            },
          ],
        });

        const awaitWakeFor = (requestId: RuntimeRequestId) =>
          a.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "message.updated",
            })
            .pipe(
              Stream.filterMap(({ event }) =>
                event.type === "message.updated" && event.payload.text.includes(requestId)
                  ? Result.succeed(event.payload)
                  : Result.failVoid,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );

        const [lowerWake, upperWake] = yield* Effect.all([
          awaitWakeFor(lowerId),
          awaitWakeFor(upperId),
        ]);

        // After syncing both mixed-case approvals, the follower must stay blocked on a single
        // long-poll rather than spinning in a tight cursor-mismatch loop.
        const waitsAfterSync = (yield* Ref.get(thread.waitedFor)).length;
        yield* TestClock.adjust("5 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const waitsAfterIdle = (yield* Ref.get(thread.waitedFor)).length;
        expect(waitsAfterIdle - waitsAfterSync).toBeLessThanOrEqual(1);

        // Resolving one approval wakes the blocked follower immediately and cancels only its wake.
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:remote-mixed-approval-lower-resolved"),
              type: "runtime-request.updated",
              threadId: remoteThreadId,
              runId: run.id,
              occurredAt: now,
              payload: makeApproval(lowerId, "resolved"),
            },
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === lowerWake.id &&
                event.payload.status === "cancelled",
            ),
            Stream.runHead,
          );

        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(
          parent.runs.find((candidate) => candidate.userMessageId === upperWake.id)?.status,
        ).toBe("queued");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "retries initial restart recovery when reading queued runs fails so resolved remote approvals are still withdrawn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linksBefore = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        yield* linkTo(Context.get(linksBefore, PeerLinks.PeerLinks), b, "full-access");

        // Before the restart: delegate, raise a remote approval wake in the parent, then shut down.
        const remoteThreadId = ThreadId.make("thread:box:restart-approval-retry");
        const before = yield* makeLaptop(database, offers, linksBefore);
        yield* seedParent(before);
        yield* before.orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:create:box-restart-approval"),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          projectId: boxProject,
          title: "Box approval restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const now = yield* DateTime.now;
        const boxRootNodeId = NodeId.make(`node:root:${boxRunId}`);
        const boxUserMessageId = MessageId.make(`msg:${boxRunId}`);
        yield* before.sink.write({
          commandId: CommandId.make("command:seed:box-restart-approval-run"),
          events: [
            {
              id: EventId.make("event:seed-box-restart-node"),
              type: "node.updated",
              threadId: remoteThreadId,
              runId: boxRunId,
              nodeId: boxRootNodeId,
              driver,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: boxRootNodeId,
                threadId: remoteThreadId,
                runId: boxRunId,
                parentNodeId: null,
                rootNodeId: boxRootNodeId,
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
            },
            {
              id: EventId.make("event:seed-box-restart-run"),
              type: "run.updated",
              threadId: remoteThreadId,
              runId: boxRunId,
              nodeId: boxRootNodeId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: boxRunId,
                threadId: remoteThreadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: boxUserMessageId,
                rootNodeId: boxRootNodeId,
                activeAttemptId: RunAttemptId.make("attempt:box-restart:1"),
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        yield* Ref.set(thread.launched, remoteThreadId);
        yield* Ref.set(thread.real, before.threads);

        // Record the open remote task and a pre-restart queued approval wake in the parent.
        const taskCommandId = CommandId.make("command:remote-task:restart-approval-retry");
        const recorded = yield* before.orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: taskCommandId,
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          task: "Run remote migration",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: {
            environmentId: box.environmentId,
            threadId: remoteThreadId,
            label: "Box",
            runId: boxRunId,
          },
          completionWake: "always",
        });
        const taskEvent = recorded.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        const taskId =
          taskEvent?.event.type === "subagent.updated"
            ? taskEvent.event.payload.id
            : yield* Effect.die("expected subagent.updated");
        const approvalId = RuntimeRequestId.make("request:pre-restart-approval");
        const approvalWakeMessageId = MessageId.make(
          `message:remote-approval:${encodeURIComponent(taskId)}:${approvalId}`,
        );
        yield* before.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:seed-pre-restart-approval-wake"),
          threadId: parentThreadId,
          messageId: approvalWakeMessageId,
          text: `Delegated task ${taskId} is blocked waiting for user approval (command) (requestId ${approvalId}).`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });

        // After restart: the approval is already resolved on the box (no pending approvals left),
        // and the first queued-runs read during startup reconciliation fails transiently.
        const reconcile = yield* steppedRetries;
        let queuedReadAttempts = 0;
        const after = yield* makeLaptop(database, offers, linksBefore, Effect.void, {
          wrapThreads: (real) => ({
            ...real,
            getThreadRecords: ((threadId, fields, filter) => {
              if (
                threadId === parentThreadId &&
                (fields as ReadonlyArray<string>).includes("runs") &&
                filter?.runStatuses?.includes("queued")
              ) {
                queuedReadAttempts += 1;
                if (queuedReadAttempts === 1) {
                  return Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: parentThreadId,
                      cause: "transient-startup-queued-read-failure",
                    }),
                  );
                }
              }
              return real.getThreadRecords(threadId, fields, filter);
            }) as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
          }),
        }).pipe(
          Effect.provideService(RemoteDelegation.FollowReconcileSchedule, reconcile.schedule),
        );
        yield* Ref.set(thread.real, after.threads);
        yield* after.remote.start();

        // First startup scan failed reading queued runs: wake stays queued and scan is NOT marked done.
        yield* Queue.take(reconcile.failed);
        expect(queuedReadAttempts).toBe(1);
        expect(
          (yield* after.orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (candidate) => candidate.userMessageId === approvalWakeMessageId,
          )?.status,
        ).toBe("queued");

        // Second scan retries queued-run recovery, succeeds, and withdraws the resolved approval wake.
        yield* Queue.offer(reconcile.retry, undefined);
        yield* after.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === approvalWakeMessageId &&
                event.payload.status === "cancelled",
            ),
            Stream.runHead,
          );
        expect(queuedReadAttempts).toBe(2);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

type Laptop = Effect.Success<ReturnType<typeof makeLaptop>>;

const endedRun = (run: OrchestrationV2Run, now: DateTime.Utc) =>
  ({
    id: EventId.make(`event:ended:${run.id}`),
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: instanceId,
    occurredAt: now,
    payload: { ...run, status: "completed", startedAt: now, completedAt: now },
  }) as const;

/** Opens a question card on the run there: a `live` one holds its turn, a `message` one does not. */
const askThere = Effect.fnUntraced(function* (
  laptopEnv: Laptop,
  threadId: ThreadId,
  type: "live" | "message",
  thenEnds = false,
) {
  const run = (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  const request = {
    id: RuntimeRequestId.make("request:node-version"),
    nodeId: run.rootNodeId!,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability:
      type === "live"
        ? { type, providerSessionId: ProviderSessionId.make("session:box") }
        : { type },
    createdAt: now,
    resolvedAt: null,
  } as const;
  const event = {
    id: EventId.make("event:question"),
    type: "runtime-request.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: request,
  } as const;
  yield* laptopEnv.sink.write({
    events: [
      {
        id: EventId.make("event:question-item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:node-version"),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1_000,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId: request.id,
          questions: [
            {
              id: "node",
              header: "Node",
              question: "Which Node version?",
              options: [{ label: "24", description: "LTS" }],
            },
          ],
        },
      },
      event,
      ...(thenEnds ? [endedRun(run, now)] : []),
    ],
  });
  return { request, event, now };
});

/** Waits until the run that carries this question's notice here has `status`. */
const noticeRun = (
  laptopEnv: Laptop,
  requestId: RuntimeRequestId,
  status: OrchestrationV2Run["status"],
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
    })
    .pipe(
      Stream.filter(
        ({ event }) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.userMessageId?.endsWith(requestId) === true &&
          event.payload.status === status,
      ),
      Stream.runHead,
    );

const answerThere = (laptopEnv: Laptop, threadId: ThreadId, requestId: RuntimeRequestId) =>
  laptopEnv.call("t3_pending_request", {
    action: "respond",
    environmentId: box.environmentId,
    threadId,
    requestId,
    answers: { node: "24" },
  });

it.effect.each(["live", "message"] as const)("a linked %s question wakes its parent once", (type) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const { request, event, now } = yield* askThere(a, remoteThreadId, type);
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      if (type === "live") {
        yield* a.sink.write({
          events: [
            {
              ...event,
              id: EventId.make("event:answered"),
              payload: { ...request, status: "resolved", resolvedAt: now },
            },
          ],
        });
      } else {
        // Its task is still open and waits for the run the answer queues, so no other task does.
        const answered = yield* answerThere(a, remoteThreadId, request.id);
        expect(answered.isError, JSON.stringify(answered.content)).toBe(false);
        expect(answered.structuredContent).not.toHaveProperty("taskId");
      }
      yield* noticeRun(a, request.id, "cancelled");
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents).toHaveLength(2);
      const task = parent.subagents.find((candidate) => candidate.id === started);
      expect(task).not.toHaveProperty("openQuestionRequestIds");
      expect(task?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["busy", "answering just then"] as const)(
  "a card open when its linked task ends goes with the result of a parent that is %s",
  (parentIs) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const endRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
          const { runs } = yield* a.orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          const run = runs.find((candidate) => candidate.id === runId)!;
          yield* a.sink.write({ events: [endedRun(run, now)] });
        });
        const boxRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
        // The busy parent already has the card's notice queued. The other hears of it only with
        // the result.
        const busy = parentIs === "busy";
        // Answers after the wait there has the result, before that reaches this side.
        const decided = yield* Deferred.make<void>();
        const early = yield* Effect.forkScoped(
          Deferred.await(decided).pipe(
            Effect.andThen(
              answerThere(a, remoteThreadId, RuntimeRequestId.make("request:node-version")),
            ),
          ),
        );
        const { delegatedTaskResultPending } = a.orchestrator;
        if (!busy)
          vi.spyOn(a.orchestrator, "delegatedTaskResultPending").mockImplementationOnce((...args) =>
            delegatedTaskResultPending(...args).pipe(
              Effect.tap(() => Deferred.succeed(decided, undefined)),
              Effect.tap(() => Fiber.await(early)),
            ),
          );
        const { request } = yield* askThere(a, remoteThreadId, "message", !busy);
        if (busy) {
          yield* noticeRun(a, request.id, "queued");
          yield* endRun(remoteThreadId, boxRun.id);
        }
        const asked = yield* taskResult(a, started);
        const notices = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.filter(
          (run) => run.userMessageId?.endsWith(request.id),
        );
        expect(notices.map((run) => run.status)).toEqual(busy ? ["cancelled"] : []);
        expect(asked).toMatchObject({
          status: "completed",
          openQuestionRequestIds: [request.id],
        });

        // An answer goes once, so a refused write and then a failed read must not lose its task.
        if (busy) {
          const { dispatch } = a.orchestrator;
          let refused = false;
          vi.spyOn(a.orchestrator, "dispatch").mockImplementation((command) => {
            if (refused || command.type !== "delegated_task.remote.request")
              return dispatch(command);
            refused = true;
            vi.spyOn(a.orchestrator, "getThreadRecords").mockReturnValueOnce(
              Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
            );
            return Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              }),
            );
          });
        }
        // The answer starts more work there, so it is a new task. It can only be sent once.
        const answered = yield* busy
          ? answerThere(a, remoteThreadId, request.id)
          : Fiber.join(early);
        expect(answered.isError, JSON.stringify(answered.content)).toBe(false);
        expect((yield* answerThere(a, remoteThreadId, request.id)).isError).toBe(true);
        const answerRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs.at(-1)!;
        const { id: taskId } = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filterMap(({ event }) =>
              event.type === "subagent.updated" && event.payload.remoteChild?.runId === answerRun.id
                ? Result.succeed(event.payload)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        // Its task was still open here when that answer came back, so the reply could not name it.
        expect(answered.structuredContent).toEqual({
          sequence: expect.any(Number),
          ...(busy ? { taskId } : {}),
        });
        const { subagents } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(subagents).toHaveLength(3);
        expect(subagents.find((task) => task.id === taskId)).toMatchObject({
          remoteChild: { threadId: remoteThreadId },
          prompt: "Which Node version?\n24",
          status: "running",
        });
        yield* endRun(remoteThreadId, answerRun.id);
        const ended = yield* taskResult(a, taskId);
        expect(ended).toMatchObject({ status: "completed" });
        expect(ended).not.toHaveProperty("openQuestionRequestIds");
        const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? [])).toContain(
          taskId,
        );
        // A parent that reads the result itself is told of the card too.
        const [left, none] = yield* Effect.forEach([started, taskId], (id) =>
          a.call("task_status", { taskId: id }),
        );
        expect(left?.structuredContent).toMatchObject({
          next: expect.stringContaining(request.id),
        });
        expect(none?.structuredContent).not.toHaveProperty("next");
      }),
    ).pipe(
      Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.forever),
      Effect.provide(NodeHttpServer.layerTest),
    ),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued" });

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther(true, true);
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued", workState: "working" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, "started");
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, queued } = yield* followUpsBehindEachOther();
        reads.length = 0;
        yield* Ref.set(thread.pageSize, 100);
        // A different turn gave the same answer. It still gets its own delivery.
        yield* Ref.set(thread.laterReply, "All green.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
        for (const task of tasks) {
          expect(task).toMatchObject({ status: "completed", result: "All green." });
        }
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const deliveries = parent.runs.flatMap(
          (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
        );
        expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
        expect(reads).toHaveLength(1);
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const soleBoxProject: Project = {
  id: ProjectId.make("project:box-sole"),
  title: "Workspace",
  workspaceRoot: "/srv/workspace",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
};

const secondBoxProject: Project = {
  ...soleBoxProject,
  id: ProjectId.make("project:box-second"),
  title: "Firmware",
  workspaceRoot: "/srv/firmware",
};

it.effect(
  "auto-selects a linked environment's sole project when the local project has no repository",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, [soleBoxProject]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          workspaceRoot: "/home/me/non-git-folder",
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        expect(delegated.remoteChild?.environmentId).toBe(box.environmentId);
        expect(yield* Ref.get(thread.launched)).not.toBeNull();
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lists candidate remote projects in target_required when the local project has no repository and remote has multiple projects",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, [soleBoxProject, secondBoxProject]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          workspaceRoot: "/home/me/non-git-folder",
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const failed = yield* a.call("delegate_task", {
          task: "Run on box.",
          target: { environmentId: box.environmentId },
          mode: "async",
          clientRequestId: "multi-project-candidates",
        });
        expect(failed.isError).toBe(true);
        const failurePayload = JSON.parse((failed.content[0] as { text: string }).text) as {
          code: string;
          message: string;
        };
        expect(failurePayload.code).toBe("target_required");
        expect(failurePayload.message).toContain("Workspace (project:box-sole)");
        expect(failurePayload.message).toContain("Firmware (project:box-second)");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("applies defaultDelegateModelSelection on remote delegation when available there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
        serverSettings: {
          defaultDelegateEnvironment: { environmentId: box.environmentId },
          defaultDelegateModelSelection: {
            instanceId: boxClaude.instanceId,
            model: "claude-sonnet-4-6",
          },
        },
      });
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const okCall = yield* a.call("delegate_task", {
        task: "Use default model on box.",
        mode: "async",
        clientRequestId: "remote-default-model-ok",
      });
      expect(okCall.isError, JSON.stringify(okCall.content)).toBe(false);
      const okResult = okCall.structuredContent as { taskId: NodeId; warning?: string };
      expect(okResult.warning).toBeUndefined();
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
      });
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, okResult.taskId)).toMatchObject({ status: "completed" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "falls back to parent model with a warning when defaultDelegateModelSelection is unavailable on remote",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          serverSettings: {
            defaultDelegateEnvironment: { environmentId: box.environmentId },
            defaultDelegateModelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
          },
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const fallbackCall = yield* a.call("delegate_task", {
          task: "Fallback on box.",
          mode: "async",
          clientRequestId: "remote-default-model-fallback",
        });
        expect(fallbackCall.isError, JSON.stringify(fallbackCall.content)).toBe(false);
        const fallbackResult = fallbackCall.structuredContent as {
          taskId: NodeId;
          warning?: string;
        };
        expect(fallbackResult.warning).toContain("antigravity/gemini-4-neon");
        expect(fallbackResult.warning).toContain("gpt-5.4");
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(modelSelection);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, fallbackResult.taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "passes project context alongside default delegate target and sole-project auto-selection on remote delegation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, [soleBoxProject]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          workspaceRoot: "/home/me/non-git-folder",
          projectContextPrompt:
            "<project_instructions>\nAlways run checks.\n</project_instructions>",
          serverSettings: {
            defaultDelegateEnvironment: { environmentId: box.environmentId },
            defaultDelegateModelSelection: {
              instanceId: boxClaude.instanceId,
              model: "claude-sonnet-4-6",
            },
          },
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* a.call("delegate_task", {
          task: "Implement feature.",
          mode: "async",
          clientRequestId: "remote-default-with-context",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        const payload = delegated.structuredContent as { taskId: NodeId; warning?: string };
        expect(payload.warning).toBeUndefined();
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId: boxClaude.instanceId,
          model: "claude-sonnet-4-6",
        });
        const launchedMessage = yield* Ref.get(thread.message);
        expect(launchedMessage).toBe(
          taskPrompt(
            { task: "Implement feature." },
            `<project_instructions>\nAlways run checks.\n</project_instructions>\n[home=${laptop.environmentId}/project:laptop]`,
          ),
        );
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, payload.taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "applies project-level defaultDelegateEnvironment and defaultDelegateModelSelection overrides on remote delegation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const laptopProjectId = ProjectId.make("project:laptop");
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          serverSettings: {
            defaultDelegateEnvironment: null,
            defaultDelegateModelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
            projectSettingsOverrides: {
              [laptopProjectId]: {
                defaultDelegateEnvironment: { environmentId: box.environmentId },
                defaultDelegateModelSelection: {
                  instanceId: boxClaude.instanceId,
                  model: "claude-sonnet-4-6",
                },
              },
            },
          },
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* a.call("delegate_task", {
          task: "Use project override on box.",
          mode: "async",
          clientRequestId: "remote-project-override",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        const payload = delegated.structuredContent as { taskId: NodeId; warning?: string };
        expect(payload.warning).toBeUndefined();
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId: boxClaude.instanceId,
          model: "claude-sonnet-4-6",
        });
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, payload.taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "replays an accepted default-remote delegation when retrying the same clientRequestId after the remote becomes unreachable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(db, offers, undefined, Effect.void, {
          serverSettings: {
            defaultDelegateEnvironment: { environmentId: box.environmentId },
          },
        }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const clientRequestId = "retry-accepted-default-remote-unreachable";
        const firstCall = yield* a.call("delegate_task", {
          task: "Run on box once.",
          mode: "async",
          clientRequestId,
        });
        expect(firstCall.isError, JSON.stringify(firstCall.content)).toBe(false);
        const firstPayload = firstCall.structuredContent as {
          taskId: NodeId;
          childThreadId?: ThreadId | null;
          warning?: string;
        };
        expect(firstPayload.warning).toBeUndefined();
        expect(firstPayload.childThreadId).toBeUndefined();

        // Make the default remote environment unreachable before the client retries the request.
        yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));

        const retryCall = yield* a.call("delegate_task", {
          task: "Run on box once.",
          mode: "async",
          clientRequestId,
        });
        expect(retryCall.isError, JSON.stringify(retryCall.content)).toBe(false);
        const retryPayload = retryCall.structuredContent as {
          taskId: NodeId;
          childThreadId?: ThreadId | null;
          warning?: string;
        };
        expect(retryPayload.taskId).toBe(firstPayload.taskId);
        expect(retryPayload.childThreadId).toBeUndefined();
        expect(retryPayload.warning).toBeUndefined();

        const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        expect(subagents).toHaveLength(1);
        expect(subagents[0]?.id).toBe(firstPayload.taskId);
        expect(subagents[0]?.remoteChild?.environmentId).toBe(box.environmentId);

        // Restore reachability and let the original remote worker finish cleanly.
        yield* Ref.set(b.descriptor, box);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Queue.offer(retries.retry, undefined);
        expect(yield* taskResult(a, firstPayload.taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "syncs remote watchdog state onto the local task and dispatches a deduplicated non-terminal alert to the parent Coordinator",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const alertedWatchdog: OrchestrationV2ThreadWatchdog = {
          silentSince: IsoDateTime.make("2026-12-20T10:00:00.000Z"),
          wakeCount: NonNegativeInt.make(3),
          lastWakeAt: IsoDateTime.make("2026-12-20T11:00:00.000Z"),
          alertedAt: IsoDateTime.make("2026-12-20T11:00:00.000Z"),
          exhausted: true,
        };
        const recoverGate = yield* Deferred.make<void>();
        // Emit the same alerted watchdog twice to prove deduplication, then emit explicit `null` once released.
        yield* Ref.set(thread.watchdogPayloads, [
          { payload: alertedWatchdog },
          { payload: alertedWatchdog },
          { payload: null, release: recoverGate },
        ]);
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const delegated = yield* a.call("delegate_task", {
          task: "Run long build on remote box.",
          mode: "async",
          target: { environmentId: box.environmentId },
          clientRequestId: "remote-watchdog-alert",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        const payload = delegated.structuredContent as { taskId: NodeId };

        // Wait until the follower processes both watchdog polls and reaches the blocking wait.
        yield* Effect.repeat(
          a.threads.getThreadRecords(parentThreadId, ["subagents", "messages"]),
          {
            until: ({ subagents, messages }) =>
              subagents.some(
                (s) =>
                  s.id === payload.taskId && s.watchdog?.alertedAt === alertedWatchdog.alertedAt,
              ) && messages.some((m) => isWatchdogAlertMessageId(m.id)),
          },
        );

        const { subagents, messages } = yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
          "messages",
        ]);
        const remoteTask = subagents.find((s) => s.id === payload.taskId);
        expect(remoteTask?.status).toBe("running");
        expect(remoteTask?.result).toBeNull();
        expect(remoteTask?.watchdog).toEqual(alertedWatchdog);

        const alerts = messages.filter((m) => isWatchdogAlertMessageId(m.id));
        expect(alerts).toHaveLength(1);
        expect(alerts[0]?.text).toContain("Non-terminal watchdog alert");
        expect(alerts[0]?.text).toContain(box.environmentId);
        expect(alerts[0]?.notification?.source.kind).toBe("system");
        expect(alerts[0]?.notification?.outcome).toBe("updated");

        // When the remote thread recovers and clears its watchdog while still running,
        // the next poll's explicit `watchdog: null` clears local subagent.watchdog without ending the task.
        yield* Deferred.succeed(recoverGate, undefined);
        yield* Effect.repeat(a.threads.getThreadRecords(parentThreadId, ["subagents"]), {
          until: ({ subagents }) =>
            subagents.some((s) => s.id === payload.taskId && s.watchdog === undefined),
        });
        const afterRecover = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        const recoveredTask = afterRecover.subagents.find((s) => s.id === payload.taskId);
        expect(recoveredTask?.status).toBe("running");
        expect(recoveredTask?.result).toBeNull();
        expect(recoveredTask?.watchdog).toBeUndefined();

        // Completing the remote task afterward settles normally.
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, payload.taskId)).toMatchObject({ status: "completed" });
        const afterDone = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        expect(afterDone.subagents.find((s) => s.id === payload.taskId)?.watchdog).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delegations stay in the peer project root unless worktree isolation is asked for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* makeBoxRepo;
      // The peer defaults new threads to worktrees, which a task without worktree isolation must not inherit.
      const { thread, a } = yield* setupDelegation({
        box: { defaultThreadEnvMode: "worktree", workspaceRoot: repo },
      });
      const target = {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      };

      const shared = yield* a.call("delegate_task", {
        task: "Inspect the repo in place.",
        target,
        isolation: "shared",
        clientRequestId: "shared",
      });
      expect(shared.isError, JSON.stringify(shared.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const omitted = yield* a.call("delegate_task", {
        task: "Inspect the repo with default isolation.",
        target,
        clientRequestId: "omitted",
      });
      expect(omitted.isError, JSON.stringify(omitted.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const worktree = yield* a.call("delegate_task", {
        task: "Edit in a separate worktree.",
        target,
        isolation: "worktree",
        clientRequestId: "worktree",
      });
      expect(worktree.isError, JSON.stringify(worktree.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toMatchObject({
        type: "worktree",
        startFromOrigin: true,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it("deduplicates compact and legacy remote context at destination turn start", () => {
  const legacyBlock = [
    "<project_context>",
    "<project_context_expanded>",
    "- [decision] Use strict schemas (id=pmem_remote-1, rev=2): Always validate wire payloads.",
    "- [reference] API Spec (v1) (id=plib_remote-2): path=/docs/api.md | Canonical reference",
    "- [link] Bare Link (id=plib_remote-3)",
    "</project_context_expanded>",
    "</project_context>",
  ].join("\n");

  expect(
    extractDelegatedPreExpandedProjectContextIds(
      "<project_context>\n<selected_memory>\n### 规则 [m_ab123456]\n正文\n### Spec [lib_12345678]\n</selected_memory>\n</project_context>",
    ),
  ).toEqual(["m_ab123456", "lib_12345678"]);
  const annotated = legacyBlock.replace(
    "<project_context_expanded>",
    '<project_context_expanded ids="pmem_remote-1,plib_remote-2,plib_remote-3">',
  );
  expect(extractDelegatedPreExpandedProjectContextIds(annotated)).toEqual([
    "pmem_remote-1",
    "plib_remote-2",
    "plib_remote-3",
  ]);
  // Destination also extracts IDs from legacy remote senders that omitted the ids attribute.
  expect(extractDelegatedPreExpandedProjectContextIds(legacyBlock)).toEqual([
    "pmem_remote-1",
    "plib_remote-2",
    "plib_remote-3",
  ]);
  // Local <project_context_selected ids="..."> remains supported.
  expect(
    extractDelegatedPreExpandedProjectContextIds(
      '<project_context_selected ids="pmem_local-1, plib_local-2">\nbody\n</project_context_selected>',
    ),
  ).toEqual(["pmem_local-1", "plib_local-2"]);

  // Titles or bodies mentioning `(id=foo): ` must not hijack the real item ID.
  const trickyBlock = [
    "<project_context>",
    "<project_context_expanded>",
    "- [decision] Title with (id=fake-title): note (id=pmem_real-1, rev=2): Body mentions (id=fake-body, rev=1): x",
    "- [convention] Short ID (id=fake-short): hint (id=m_abc12345, rev=1): Uses (id=m_other999, rev=1): body",
    "- [reference] Spec (id=fake-lib): draft (id=plib_real-2): path=/docs/spec.md | mentions (id=fake-detail): y",
    "- [link] Bare (id=fake-bare): note (id=lib_xyz98765)",
    "</project_context_expanded>",
    "</project_context>",
  ].join("\n");
  expect(extractDelegatedPreExpandedProjectContextIds(trickyBlock)).toEqual([
    "pmem_real-1",
    "m_abc12345",
    "plib_real-2",
    "lib_xyz98765",
  ]);
});

it.effect(
  "propagates remote contextSignal through live task_status, follower completion, and parent projection",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        yield* Ref.set(thread.contextUsage, { usedTokens: 165_000, maxTokens: 200_000 });
        const target = {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        };
        const delegated = yield* a.call("delegate_task", {
          task: "Heavy analysis on remote box.",
          target,
          clientRequestId: "remote-context-signal-e2e",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        const payload = JSON.parse((delegated.content[0] as { readonly text: string }).text) as {
          readonly taskId: NodeId;
        };

        // While running, task_status fetches live remote contextSignal via runSnapshot -> t3_thread_read.
        const runningStatus = yield* a.call("task_status", { taskId: payload.taskId });
        expect(runningStatus.isError, JSON.stringify(runningStatus.content)).toBe(false);
        const runningPayload = JSON.parse(
          (runningStatus.content[0] as { readonly text: string }).text,
        ) as {
          readonly status: string;
          readonly contextSignal?: {
            readonly usedTokens?: number;
            readonly rolloverReasons: ReadonlyArray<string>;
          };
        };
        expect(runningPayload.status).toBe("running");
        expect(runningPayload.contextSignal?.usedTokens).toBe(165_000);
        expect(runningPayload.contextSignal?.rolloverReasons).toContain("large_context");

        // Complete the remote run: Box's t3_thread_wait computes contextSignal, Laptop's follower
        // persists it + contextGuardrailNote onto the parent subagent, and completed task_status returns it.
        yield* Ref.set(thread.reply, "Remote heavy analysis complete.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);

        const doneStatus = yield* taskResult(a, payload.taskId);
        expect(doneStatus).toMatchObject({
          status: "completed",
          result: "Remote heavy analysis complete.",
          contextSignal: {
            usedTokens: 165_000,
          },
        });
        const completedStatus = yield* a.call("task_status", { taskId: payload.taskId });
        expect(completedStatus.isError, JSON.stringify(completedStatus.content)).toBe(false);
        const completedPayload = JSON.parse(
          (completedStatus.content[0] as { readonly text: string }).text,
        ) as {
          readonly status: string;
          readonly summary?: string;
          readonly contextSignal?: { readonly usedTokens?: number };
        };
        expect(completedPayload.status).toBe("completed");
        expect(completedPayload.summary).toBe("Remote heavy analysis complete.");
        expect(completedPayload.contextSignal?.usedTokens).toBe(165_000);

        const parentRecords = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        const task = parentRecords.subagents.find((s) => s.id === payload.taskId);
        expect(task?.contextSignal?.usedTokens).toBe(165_000);
        expect(task?.contextGuardrailNote).toContain("~165k ctx");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "syncs remote worker title via t3_thread_update afterForwarding, manual remote rename in followOnce, and followUp",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId, send } = yield* followUpsBehindEachOther(false, true);

        // 1) Renaming through t3_thread_update immediately syncs parent subagent + turn item via afterForwarding.
        const renamed = yield* a.call("t3_thread_update", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          action: "rename",
          title: "Renamed via MCP",
        });
        expect(renamed.isError, JSON.stringify(renamed.content)).toBe(false);
        const afterMcp = yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
          "turnItems",
        ]);
        const mcpSubagent = afterMcp.subagents.find((s) => s.id === started);
        expect(mcpSubagent?.title).toBe("Renamed via MCP");
        expect(mcpSubagent?.remoteChild?.title).toBe("Renamed via MCP");
        const mcpItem = afterMcp.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === started,
        );
        expect(mcpItem?.type === "subagent" ? mcpItem.title : undefined).toBe("Renamed via MCP");
        expect(mcpItem?.type === "subagent" ? mcpItem.remoteChild?.title : undefined).toBe(
          "Renamed via MCP",
        );

        // 2) Manual rename directly on the remote host wakes waitForThread and syncs via followOnce.
        yield* a.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:manual-remote-rename"),
          threadId: remoteThreadId,
          title: "Manual remote rename",
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === started &&
                event.payload.title === "Manual remote rename" &&
                event.payload.remoteChild?.title === "Manual remote rename",
            ),
            Stream.runHead,
          );

        // 3) Settling the run, manually renaming again, and sending a follow-up syncs the fresh title via followUp.
        const activeRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* a.sink.write({ events: [endedRun(activeRun, now)] });
        yield* taskResult(a, started);
        yield* a.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:manual-remote-rename-2"),
          threadId: remoteThreadId,
          title: "Followup fresh title",
        });
        const nextTaskId = yield* send("One more check.");
        const afterFollowUp = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        const nextTask = afterFollowUp.subagents.find((s) => s.id === nextTaskId);
        expect(nextTask?.title).toBe("Followup fresh title");
        expect(nextTask?.remoteChild?.title).toBe("Followup fresh title");
        expect(afterFollowUp.subagents.find((s) => s.id === started)?.remoteChild?.title).toBe(
          "Followup fresh title",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refreshes remote worker title via readThread when an older peer omits threadTitle on wait",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        yield* Ref.set(thread.title, "Legacy Box Renamed");
        const gate = yield* Deferred.make<void>();
        // Mocked waitForThread omits `threadTitle` (simulating an older peer) and returns timedOut: true.
        yield* Ref.set(thread.watchdogPayloads, [{ payload: null, release: gate }]);
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const delegated = yield* a.call("delegate_task", {
          task: "Work on legacy peer.",
          title: "Initial Title",
          mode: "async",
          target: { environmentId: box.environmentId },
          clientRequestId: "legacy-title-fallback",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        const { taskId } = delegated.structuredContent as { taskId: NodeId };

        yield* Deferred.succeed(gate, undefined);
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === taskId &&
                event.payload.title === "Legacy Box Renamed" &&
                event.payload.remoteChild?.title === "Legacy Box Renamed",
            ),
            Stream.runHead,
          );

        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "surfaces a remote peer offline alert after the 3-minute backoff threshold and clears it upon recovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        // Immediately make the peer unreachable once launch succeeds so the very first wait enters backoff.
        yield* Ref.set(
          thread.afterLaunch,
          Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
        );
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(db, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const delegated = yield* a.call("delegate_task", {
          task: "Long task whose host goes to sleep.",
          mode: "async",
          target: { environmentId: box.environmentId },
          clientRequestId: "peer-offline-alert-lifecycle",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        const { taskId } = delegated.structuredContent as { taskId: NodeId };

        // Wait until the follower records its first transient failure and enters retry backoff.
        yield* Queue.take(retries.failed);
        yield* TestClock.adjust("2 minutes");
        const beforeThreshold = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === taskId);
        expect(beforeThreshold?.remoteChild?.peerOfflineAlert).toBeUndefined();

        // Crossing the 3-minute threshold surfaces peerOfflineAlert even while still sleeping in backoff.
        const alertReady = yield* Effect.forkChild(
          a.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.id === taskId &&
                  event.payload.remoteChild?.peerOfflineAlert !== undefined,
              ),
              Stream.runHead,
            ),
        );
        yield* TestClock.adjust("1 minute");
        const alertedEvent = yield* Fiber.join(alertReady);
        expect(Option.isSome(alertedEvent)).toBe(true);
        const alerted = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === taskId);
        expect(alerted?.status).toBe("running");
        expect(alerted?.remoteChild?.peerOfflineAlert).toBeDefined();
        expect(alerted?.remoteChild?.peerOfflineAlert?.failureCount).toBeGreaterThanOrEqual(1);
        const firstAlertedAt = alerted?.remoteChild?.peerOfflineAlert?.alertedAt;
        const alertedSequence = Option.getOrThrow(alertedEvent).sequence;

        // Subsequent 5-minute backoff retries past the 3-minute threshold must NOT overwrite
        // alertedAt or emit redundant subagent.updated events while still offline.
        for (let retry = 0; retry < 2; retry += 1) {
          yield* TestClock.adjust("5 minutes");
          yield* Queue.offer(retries.retry, undefined);
          yield* Queue.take(retries.failed);
        }
        const afterRetries = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === taskId);
        expect(afterRetries?.remoteChild?.peerOfflineAlert?.alertedAt).toBe(firstAlertedAt);
        const sql = Context.get(db, SqlClient.SqlClient);
        const extraOfflineRows = yield* sql<{ readonly sequence: number }>`
          SELECT sequence
          FROM orchestration_v2_events
          WHERE thread_id = ${parentThreadId}
            AND event_type = 'subagent.updated'
            AND sequence > ${alertedSequence}
        `;
        expect(extraOfflineRows).toEqual([]);

        // Restoring connectivity clears peerOfflineAlert automatically while the task keeps running.
        yield* Ref.set(thread.watchdogPayloads, [{ payload: null }]);
        yield* Ref.set(b.descriptor, box);
        const clearedReady = yield* Effect.forkChild(
          a.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: alertedSequence,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.id === taskId &&
                  event.payload.remoteChild?.peerOfflineAlert === undefined &&
                  event.payload.result === null,
              ),
              Stream.runHead,
            ),
        );
        yield* Queue.offer(retries.retry, undefined);
        expect(Option.isSome(yield* Fiber.join(clearedReady))).toBe(true);
        const recovered = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === taskId);
        expect(recovered?.status).toBe("running");
        expect(recovered?.remoteChild?.peerOfflineAlert).toBeUndefined();

        // Completing the task afterward succeeds with no residual offline alert.
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, taskId)).toMatchObject({ status: "completed" });
        const afterDone = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === taskId);
        expect(afterDone?.remoteChild?.peerOfflineAlert).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "proxies escalated remote pending questions as user answers, enforces authorization boundaries, and degrades on legacy peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const { request, event, now } = yield* askThere(a, remoteThreadId, "message");
        const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;

        // Put the question into awaiting_coordinator triage and seed a pending approval alongside it.
        const approvalId = RuntimeRequestId.make("request:approval-blocked");
        yield* a.sink.write({
          events: [
            {
              ...event,
              id: EventId.make("event:question-awaiting-triage"),
              payload: { ...request, triageState: "awaiting_coordinator" },
            },
            {
              id: EventId.make("event:approval-req"),
              type: "runtime-request.updated",
              threadId: remoteThreadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: approvalId,
                nodeId: run.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session:box"),
                },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });

        // 1) Refuses answering a thread not delegated by this Coordinator.
        expect(
          yield* a.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: ThreadId.make("thread:stranger"),
              requestId: request.id,
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "unauthorized" });

        // 2) Refuses answering a question still awaiting Coordinator triage.
        expect(
          yield* a.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              requestId: request.id,
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "not_escalated" });

        // 3) Refuses answering approval requests via the pending-question proxy.
        expect(
          yield* a.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              requestId: approvalId,
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "not_found" });

        // 4) Escalate to user, wait for Coordinator projection to reflect it, then answer via proxy.
        yield* a.sink.write({
          events: [
            {
              ...event,
              id: EventId.make("event:question-escalated"),
              payload: {
                ...request,
                triageState: "escalated_to_user",
                coordinatorRecommendation: { optionIndex: 0, reason: "LTS release" },
              },
            },
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event: stored }) =>
                stored.type === "subagent.updated" &&
                stored.payload.id === started &&
                stored.payload.pendingQuestions?.some(
                  (q) => q.requestId === request.id && q.triageState === "escalated_to_user",
                ) === true,
            ),
            Stream.runHead,
          );

        const proxied = yield* a.remote.answerPendingQuestion({
          coordinatorThreadId: parentThreadId,
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          requestId: request.id,
          answers: { node: "24" },
        });
        expect(proxied.sequence).toBeGreaterThan(0);

        // Remote side recorded a human answer (#74 user bubble), NOT an agent/Coordinator answer.
        const remoteAfter = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const resolvedReq = remoteAfter.runtimeRequests.find((r) => r.id === request.id);
        expect(resolvedReq?.status).toBe("resolved");
        expect(resolvedReq?.triageState).toBeUndefined();
        expect(resolvedReq?.answers).toEqual({ node: "24" });
        const questionItem = remoteAfter.turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === request.id,
        );
        expect(questionItem?.type === "user_input_request" ? questionItem.answeredBy : "bad").toBe(
          undefined,
        );
        const answerMessage = remoteAfter.messages.find(
          (msg) =>
            msg.role === "user" &&
            msg.text.includes("Which Node version?") &&
            msg.text.includes("24"),
        );
        expect(answerMessage?.createdBy).toBe("user");
        expect(answerMessage?.creationSource).toBe("server");

        // Coordinator side immediately cleared the answered question from pendingQuestions.
        const parentAfter = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === started);
        expect(parentAfter?.pendingQuestions ?? []).toEqual([]);

        // 5) Re-answering the same request fails cleanly with already_answered.
        expect(
          yield* a.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              requestId: request.id,
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "already_answered" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses pending-question proxy on read-only links and degrades on legacy peers lacking t3_pending_request",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const legacyThread = yield* makeBoxThread;
        const legacyPeer = yield* serveBox(legacyThread, { omitThreadToolkit: true });
        const legacyOffers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const legacyDb = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const legacyLaptop = yield* makeLaptop(legacyDb, legacyOffers);
        yield* linkTo(legacyLaptop.links, legacyPeer, "full-access");
        yield* seedParent(legacyLaptop);
        const legacyDelegated = yield* delegateToBox(legacyLaptop);
        const legacyRemoteThreadId = (yield* Ref.get(legacyThread.launched))!;
        expect(
          yield* legacyLaptop.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: legacyRemoteThreadId,
              requestId: RuntimeRequestId.make("request:legacy"),
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "incompatible" });
        expect(legacyDelegated.taskId).toBeDefined();

        // Read-only link refusal check (shares the same peer server).
        const roOffers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const roDb = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const roLaptop = yield* makeLaptop(roDb, roOffers);
        yield* linkTo(roLaptop.links, legacyPeer, "read-only");
        yield* seedParent(roLaptop);
        expect(
          yield* roLaptop.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: legacyRemoteThreadId,
              requestId: RuntimeRequestId.make("request:ro"),
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "mode_denied" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "returns incompatible without clearing Coordinator cards when a peer exposes t3_pending_request but lacks linkPendingQuestionProxy capability",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, b, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const { request, event } = yield* askThere(a, remoteThreadId, "message");
        yield* a.sink.write({
          events: [
            {
              ...event,
              id: EventId.make("event:question-escalated-legacy-cap"),
              payload: {
                ...request,
                triageState: "escalated_to_user",
                coordinatorRecommendation: { optionIndex: 0, reason: "LTS release" },
              },
            },
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event: stored }) =>
                stored.type === "subagent.updated" &&
                stored.payload.id === started &&
                stored.payload.pendingQuestions?.some(
                  (q) => q.requestId === request.id && q.triageState === "escalated_to_user",
                ) === true,
            ),
            Stream.runHead,
          );

        // Simulate mod-v0.1.27 peer: still exposes t3_pending_request, but omits linkPendingQuestionProxy.
        yield* Ref.set(b.descriptor, olderBox);

        expect(
          yield* a.remote
            .answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              requestId: request.id,
              answers: { node: "24" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PeerLinkPendingQuestionError", reason: "incompatible" });

        // Remote question was never touched and Coordinator card stays intact for Connect to respond fallback.
        const remoteAfter = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const stillPending = remoteAfter.runtimeRequests.find((r) => r.id === request.id);
        expect(stillPending?.status).toBe("pending");
        expect(stillPending?.triageState).toBe("escalated_to_user");

        const parentAfter = (yield* a.threads.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((s) => s.id === started);
        expect(parentAfter?.pendingQuestions?.map((q) => q.requestId)).toEqual([request.id]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "preserves concurrently arriving pendingQuestions when clearing a proxy-answered question",
  () =>
    Effect.gen(function* () {
      const nativeFetch = yield* FetchHttpClient.Fetch;
      const respondEntered = Promise.withResolvers<void>();
      const releaseRespond = Promise.withResolvers<void>();
      const interceptFetch: typeof globalThis.fetch = async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
        if (body?.startsWith("{")) {
          const rpc = JSON.parse(body) as {
            method?: string;
            params?: { name?: string; arguments?: { action?: string } };
          };
          if (
            rpc.method === "tools/call" &&
            rpc.params?.name === "t3_pending_request" &&
            rpc.params.arguments?.action === "respond"
          ) {
            respondEntered.resolve();
            await releaseRespond.promise;
          }
        }
        return nativeFetch(input, init);
      };

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
          const { request, event } = yield* askThere(a, remoteThreadId, "message");
          yield* a.sink.write({
            events: [
              {
                ...event,
                id: EventId.make("event:question-escalated-concurrent"),
                payload: {
                  ...request,
                  triageState: "escalated_to_user",
                  coordinatorRecommendation: { optionIndex: 0, reason: "LTS release" },
                },
              },
            ],
          });
          yield* a.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event: stored }) =>
                  stored.type === "subagent.updated" &&
                  stored.payload.id === started &&
                  stored.payload.pendingQuestions?.some((q) => q.requestId === request.id) === true,
              ),
              Stream.runHead,
            );

          const answerFiber = yield* Effect.forkChild(
            a.remote.answerPendingQuestion({
              coordinatorThreadId: parentThreadId,
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              requestId: request.id,
              answers: { node: "24" },
            }),
          );
          yield* Effect.promise(() => respondEntered.promise);

          // While the proxy respond RPC is in flight, a second question arrives and syncs on the Coordinator.
          const concurrentRequestId = RuntimeRequestId.make("request:concurrent-q2");
          const currentQuestions =
            (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"])).subagents.find(
              (s) => s.id === started,
            )?.pendingQuestions ?? [];
          const template = currentQuestions[0]!;
          yield* a.threads.dispatch({
            type: "delegated_task.questions.sync",
            parentThreadId,
            taskId: started,
            commandId: CommandId.make("command:concurrent-q2-sync"),
            questions: [
              ...currentQuestions,
              {
                ...template,
                requestId: concurrentRequestId,
                triageState: "escalated_to_user",
              },
            ],
          });

          releaseRespond.resolve();
          const proxied = yield* Fiber.join(answerFiber);
          expect(proxied.sequence).toBeGreaterThan(0);

          // Only the answered question is removed; the concurrent question stays intact.
          const parentAfter = (yield* a.threads.getThreadRecords(parentThreadId, [
            "subagents",
          ])).subagents.find((s) => s.id === started);
          expect(parentAfter?.pendingQuestions?.map((q) => q.requestId)).toEqual([
            concurrentRequestId,
          ]);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, interceptFetch),
      );
    }),
);

it.effect("prevents a racing 3-minute offline alert timer from overwriting recovery clear", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(db, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* a.call("delegate_task", {
        task: "Task recovering right at the 3-minute offline alert boundary.",
        mode: "async",
        target: { environmentId: box.environmentId },
        clientRequestId: "peer-offline-timer-recovery-race",
      });
      expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
      const { taskId } = delegated.structuredContent as { taskId: NodeId };

      yield* Queue.take(retries.failed);
      yield* TestClock.adjust(Duration.seconds(179));

      // Restore peer reachability and race timer expiry against immediate recovery.
      const recoveredGate = yield* Deferred.make<void>();
      yield* Ref.set(thread.watchdogPayloads, [{ payload: null, release: recoveredGate }]);
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.succeed(recoveredGate, undefined);

      // Complete the task cleanly and verify no stale offline alert remains.
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, taskId)).toMatchObject({ status: "completed" });
      const afterDone = (yield* a.threads.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((s) => s.id === taskId);
      expect(afterDone?.remoteChild?.peerOfflineAlert).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "preserves explicit providerInstanceId/driverKind/options with remote tier delegation and returns downgrade warning",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, {
          settingsPatch: {
            providerInstances: {
              [boxClaude.instanceId]: {
                driver: boxClaude.driver,
                enabled: true,
                config: {},
              },
            },
            modelTiers: {
              enabled: true,
              version: 1,
              tiers: {
                T1: {
                  name: "Top",
                  scenario: "Heavy",
                  candidates: [
                    {
                      id: "c-other",
                      cost: "high",
                      selection: {
                        instanceId: ProviderInstanceId.make("codex-missing"),
                        model: "gpt-6.1-sol",
                      },
                    },
                  ],
                  minRemainingPercent: 10,
                  onExhausted: "downgrade",
                },
                T2: {
                  name: "Standard",
                  scenario: "Fallback",
                  candidates: [
                    {
                      id: "c-box-claude",
                      cost: "medium",
                      selection: {
                        instanceId: boxClaude.instanceId,
                        model: "claude-sonnet-4-6",
                      },
                    },
                  ],
                  minRemainingPercent: 10,
                  onExhausted: "ask",
                },
              },
            },
          },
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(db, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        // Mismatched driverKind filter must be respected on the target environment.
        const rejected = yield* a.call("delegate_task", {
          task: "Should reject mismatched driverKind.",
          mode: "async",
          tier: "T1",
          target: {
            environmentId: box.environmentId,
            driverKind: "codex",
          },
          clientRequestId: "remote-tier-mismatch-driver",
        });
        expect(rejected.isError).toBe(true);

        // Matching providerInstanceId/driverKind + explicit options are preserved across the peer link,
        // and downgrade warning from T1 -> T2 flows back to the delegate_task caller.
        const delegated = yield* a.call("delegate_task", {
          task: "Run on remote tier with explicit options.",
          mode: "async",
          tier: "T1",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: boxClaude.instanceId,
            driverKind: boxClaude.driver,
            options: { effort: "high" },
          },
          clientRequestId: "remote-tier-preserve-and-warn",
        });
        expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        expect((delegated.structuredContent as { warning?: string }).warning).toContain(
          "downgraded to T2",
        );
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId: boxClaude.instanceId,
          model: "claude-sonnet-4-6",
          options: [{ id: "effort", value: "high" }],
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "persists remote resultMessageId and forwards cross-environment references verified on the source machine",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, thread } = yield* setupDelegation({ title: "[Coordinator] Laptop" });
        yield* Ref.set(thread.reply, "Remote worker verified SQLite FTS5 migration.");
        yield* Ref.set(thread.title, "Remote FTS5 Worker");

        // 1. Launch and complete a remote task; task_status exposes resultMessageId.
        const first = yield* delegateToBox(a);
        const firstTaskId = first.taskId;
        const remoteThreadId = (yield* Ref.get(thread.launched))!;
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const completed = (yield* taskResult(a, firstTaskId)) as {
          status: string;
          resultMessageId?: MessageId;
        };
        expect(completed.status).toBe("completed");
        expect(completed.resultMessageId).toBe(MessageId.make("message:item:reply"));

        // 2. Follow up on a remote thread with a cross-environment reference to that remote message.
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: remoteThreadId,
          message: "Use the prior remote result for the next step.",
          references: [
            {
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              messageId: completed.resultMessageId!,
              note: "Remote conclusion",
            },
          ],
          clientRequestId: "cross-env-ref-send-1",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        const sentPrompts = yield* Ref.get(thread.sent);
        const lastPrompt = sentPrompts.at(-1) ?? "";
        expect(lastPrompt).toContain("<referenced_context");
        expect(lastPrompt).toContain('role="assistant"');
        expect(lastPrompt).toContain("Remote worker verified SQLite FTS5 migration.");
        expect(lastPrompt).toContain('note="Remote conclusion"');
        expect(lastPrompt).toContain(
          "<task>\nUse the prior remote result for the next step.\n</task>",
        );

        // 3. Non-thread callers are denied by checkProject and cannot attach cross-env references,
        //    while plain remote t3_thread_send without references still works.
        const nonThreadScope: McpInvocationContext.McpInvocationScope = {
          ...parentScope,
          thread: undefined,
          client: {
            sessionId: "external-cli",
            label: "External CLI",
            access: "full-access",
          },
        };
        const deniedCheck = yield* Effect.result(
          a.remote.checkProject(nonThreadScope, box.environmentId, remoteThreadId),
        );
        expect(Result.isFailure(deniedCheck)).toBe(true);
        if (Result.isFailure(deniedCheck)) {
          expect(deniedCheck.failure.code).toBe("capability_denied");
        }
        const deniedRemoteRef = yield* a.call(
          "t3_thread_send",
          {
            environmentId: box.environmentId,
            threadId: remoteThreadId,
            message: "External caller smuggling remote ref.",
            references: [
              {
                environmentId: box.environmentId,
                threadId: remoteThreadId,
                messageId: completed.resultMessageId!,
              },
            ],
            clientRequestId: "cross-env-ref-external-denied",
          },
          nonThreadScope,
        );
        expect(deniedRemoteRef.isError).toBe(true);
        expect(JSON.stringify(deniedRemoteRef.content)).toContain("capability_denied");
        const allowedPlainSend = yield* a.call(
          "t3_thread_send",
          {
            environmentId: box.environmentId,
            threadId: remoteThreadId,
            message: "Plain external send without references.",
            clientRequestId: "cross-env-plain-external-ok",
          },
          nonThreadScope,
        );
        expect(allowedPlainSend.isError, JSON.stringify(allowedPlainSend.content)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
