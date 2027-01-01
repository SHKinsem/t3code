import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ANTIGRAVITY_COORDINATOR_DENIAL_LOG_ENV,
  ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME,
  ANTIGRAVITY_COORDINATOR_RUN_ID_ENV,
  ANTIGRAVITY_INDEPENDENT_REVIEW_ENV,
  COORDINATOR_SESSION_PROMPT,
  type CoordinatorHookDenialRecord,
  parseCoordinatorHookDenialLine,
} from "@t3tools/provider-core/server/coordinatorReadOnly";
import {
  isReadOnlyWorkerRole,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import {
  resolveAntigravityCoordinatorProfileDirectory,
  workerProfileDirectory,
} from "../../provider/antigravityCoordinatorProfile.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDenialReason,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  antigravitySupportsEagerMcp,
  applyAntigravityAcpModelSelection,
  applyAntigravityThinkingLevel,
  buildAntigravityPrompt,
  legacyAntigravityFamily,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
  waitForAntigravityT3Tools,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  makeAntigravitySubagentTranscriptBatch,
  readAntigravityBackgroundTaskToolCallId,
  readAntigravityChildrenAtWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { antigravitySessionBelongsToOtherWorkspace } from "../../provider/acp/AntigravitySessionFiles.ts";
import {
  antigravitySteerWasRead,
  readAntigravityTurnUsage,
  watchAntigravityPromptOutcome,
} from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravityChildToolSessionId,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  isAntigravityForwardedChildToolUpdate,
  isAntigravityUserInputRequest,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import {
  antigravityPromptFailure,
  diagnoseAntigravityExit,
} from "../../provider/acp/AntigravityPromptFailure.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
  type AcpHookPolicyDenial,
} from "@t3tools/provider-acp/server/adapter";

import { AntigravityProviderCapabilities } from "../../provider/acp/AntigravityConfig.ts";
import { resolveAuthorizedThreadSpillRoot } from "../../mcp/ToolOutputGuard.ts";
import { ANTIGRAVITY_SESSION_IDLE_TIMEOUT_MS } from "../IdleCompaction.ts";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");
// Updates agy sends only once it works on a prompt, unlike session metadata.
const ANTIGRAVITY_PROMPT_ACTIVITY: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterRuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly profileMcpLogFile?: string;
  readonly coordinatorReadOnly?: boolean;
  readonly coordinatorWorker?: boolean;
  /** Reports profile-defined MCP server names excluded from T3 MCP injection for this session. */
  readonly onProfileMcpNames?: (names: ReadonlyArray<string>) => void;
};

// A child transcript can still encode the thinking level in the model ID.
function subagentModelSelection(
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): ModelSelection | undefined {
  const listed = models.map(({ slug }) => slug);
  if (listed.includes(model)) return;
  const family = legacyAntigravityFamily(listed, model);
  if (!family) return;
  const level = model.slice(family.length + 1);
  const thinking = models
    .find(({ slug }) => slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (option) =>
        option.type === "select" &&
        option.role === "reasoning" &&
        option.options.some(({ id }) => id === level),
    );
  if (!thinking) return;
  return { instanceId, model: family, options: [{ id: thinking.id, value: level }] };
}

export interface AntigravityAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly environment?: NodeJS.ProcessEnv;
  readonly makeRuntime: (input: AntigravityAdapterRuntimeInput) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"] & {
      /** The log agy writes, when it joined a process that was started with another one. */
      readonly profileMcpLogFile?: string | undefined;
    },
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterFlavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  /** Sign-in method: Gemini Enterprise (`oauth-business`) can strip native MCP servers. */
  readonly authMethod?: AntigravityAuthMethod;
  /** Optional pre-resolved profile MCP server names; `"t3-code"` excludes the injected server. */
  readonly profileMcpNames?: ReadonlyArray<string>;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterFlavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterOptions & AntigravityFlavorServices,
): AcpAdapterFlavor {
  const { profileDirectory } = options;
  const coordinatorProfileDirectory =
    profileDirectory === undefined
      ? undefined
      : resolveAntigravityCoordinatorProfileDirectory(profileDirectory, options.path);
  const sessionProfileDirectories = new Map<string, string>();
  const sessionDenialLogTargets = new Map<
    string,
    { readonly logPath: string; readonly runId: string }
  >();
  const profileDirectoryForSession = (sessionId: string): string =>
    sessionProfileDirectories.get(sessionId) ?? profileDirectory!;
  const antigravityClientFileRoots = (
    cwd: string | null,
    extraRoots: ReadonlyArray<string>,
    authorizedSpillRoot?: string,
  ) => [
    ...(cwd === null ? [] : [cwd]),
    ...extraRoots,
    // Grant read-back ONLY to this session's verified, symlink-free (project, thread) spill dir.
    ...(authorizedSpillRoot === undefined ? [] : [authorizedSpillRoot]),
    options.host.paths.attachmentsDir,
  ];
  const makeRuntime = Effect.fn("AntigravityAdapter.makeRuntime")(
    function* (input: AcpAdapterRuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const coordinatorReadOnly = input.runtimePolicy?.coordinatorReadOnly === true;
      // Use the verified empty host MCP profile also for workers. Their ACP session
      // can still attach the servers explicitly selected by the parent.
      const worker = !coordinatorReadOnly && input.runtimePolicy?.coordinatorWorker === true;
      const effectiveProfileDirectory =
        worker && profileDirectory !== undefined
          ? workerProfileDirectory(profileDirectory, options.path)
          : coordinatorReadOnly && coordinatorProfileDirectory !== undefined
            ? coordinatorProfileDirectory
            : profileDirectory;
      const coordinatorRunId =
        coordinatorReadOnly && effectiveProfileDirectory !== undefined
          ? yield* options.random.uuidV4()
          : undefined;
      const coordinatorDenialLogFile =
        coordinatorRunId !== undefined && effectiveProfileDirectory !== undefined
          ? options.path.join(
              effectiveProfileDirectory,
              "antigravity-acp",
              "log",
              `coordinator-denials-${coordinatorRunId}.jsonl`,
            )
          : undefined;
      const runtimeProcessEnvironment = coordinatorReadOnly
        ? {
            ...input.processEnvironment,
            [ANTIGRAVITY_INDEPENDENT_REVIEW_ENV]: input.runtimePolicy?.independentReview
              ? "1"
              : "0",
            ...(coordinatorDenialLogFile !== undefined && coordinatorRunId !== undefined
              ? {
                  [ANTIGRAVITY_COORDINATOR_DENIAL_LOG_ENV]: coordinatorDenialLogFile,
                  [ANTIGRAVITY_COORDINATOR_RUN_ID_ENV]: coordinatorRunId,
                }
              : {}),
          }
        : input.processEnvironment;
      let excludesT3CodeMcp = options.profileMcpNames?.includes("t3-code") === true;
      const recordSessionProfileDirectory = (sessionId: string) => {
        if (effectiveProfileDirectory !== undefined) {
          sessionProfileDirectories.set(sessionId, effectiveProfileDirectory);
        }
        if (coordinatorDenialLogFile !== undefined && coordinatorRunId !== undefined) {
          sessionDenialLogTargets.set(sessionId, {
            logPath: coordinatorDenialLogFile,
            runId: coordinatorRunId,
          });
        } else {
          sessionDenialLogTargets.delete(sessionId);
        }
      };
      if (input.resumeSessionId !== undefined) {
        recordSessionProfileDirectory(input.resumeSessionId);
      }
      const newLogFile =
        effectiveProfileDirectory === undefined
          ? undefined
          : options.path.join(
              effectiveProfileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-t3-${yield* options.random.uuidV4()}.log`,
            );
      const skipPullRequestLinking =
        !coordinatorReadOnly && isReadOnlyWorkerRole(input.runtimePolicy?.delegatedRole);
      const sessionSystemPromptAppend = input.runtimePolicy?.independentReview
        ? ""
        : coordinatorReadOnly
          ? `${PULL_REQUEST_LINKING_INSTRUCTIONS}\n\n${COORDINATOR_SESSION_PROMPT}`
          : skipPullRequestLinking
            ? ""
            : PULL_REQUEST_LINKING_INSTRUCTIONS;
      let profileMcpChecked = false;
      let stopProfileMcpWait: Deferred.Deferred<void> | undefined;
      const guarded = coordinatorReadOnly && options.authMethod !== "oauth-business";
      const injected = [input.httpMcpServers, input.acpMcpServers, input.mcpServers].some((list) =>
        list?.some((server) => server.name === "t3-code"),
      );
      // The version is negotiated after spawn. Pre-eager agents may reuse the process,
      // so keep its URL stable even when the agent cannot wait for the injected server.
      const activation =
        guarded && injected && input.watchDirectMcpTools !== undefined
          ? yield* options.random.uuidV4()
          : undefined;
      const withActivation = <T extends AcpSessionRuntime.AcpSessionActivationOptions>(
        servers: T,
      ): T => {
        if (activation === undefined) return servers;
        const endpoint = (value: string) => {
          const url = new URL(value);
          url.searchParams.set("t3Activation", activation);
          return url.toString();
        };
        return {
          ...servers,
          httpMcpServers: (servers.httpMcpServers ?? []).map((server) =>
            server.name === "t3-code" && "url" in server && typeof server.url === "string"
              ? { ...server, url: endpoint(server.url) }
              : server,
          ),
          mcpServers: (servers.mcpServers ?? []).map((server) =>
            server.name === "t3-code" && !("type" in server)
              ? {
                  ...server,
                  env: (server.env ?? []).map((entry) =>
                    entry.name === "T3_ACP_MCP_ENDPOINT"
                      ? { ...entry, value: endpoint(entry.value) }
                      : entry,
                  ),
                }
              : server,
          ),
        };
      };
      const activate = Effect.fnUntraced(function* (
        start: ReturnType<AcpSessionRuntime.AcpSessionRuntime["Service"]["start"]>,
      ) {
        const listed =
          excludesT3CodeMcp || activation === undefined || !input.watchDirectMcpTools
            ? undefined
            : yield* input.watchDirectMcpTools(activation);
        const started = yield* start;
        if (listed !== undefined && antigravitySupportsEagerMcp(started.initializeResult))
          yield* waitForAntigravityT3Tools(listed);
        recordSessionProfileDirectory(started.sessionId);
        return started;
      }, Effect.scoped);
      // Reused sessions are fallback-capable or pre-eager. Never rotate their endpoint.
      const recordActivation = (started: AcpSessionRuntime.AcpSessionRuntimeStartResult) =>
        Effect.sync(() => recordSessionProfileDirectory(started.sessionId));
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...withActivation(input),
            ...(runtimeProcessEnvironment === undefined
              ? {}
              : { processEnvironment: runtimeProcessEnvironment }),
            ...(coordinatorReadOnly ? { coordinatorReadOnly: true } : {}),
            ...(worker ? { coordinatorWorker: true } : {}),
            ...(newLogFile === undefined ? {} : { profileMcpLogFile: newLogFile }),
            clientFileReads: true,
            sessionSystemPromptAppend,
            eagerMcpServers: ["t3-code"],
            onProfileMcpNames: (names) => {
              excludesT3CodeMcp = names.includes("t3-code");
              if (input.resumeSessionId !== undefined) {
                recordSessionProfileDirectory(input.resumeSessionId);
              }
            },
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      const profileMcpLogFile = runtime.profileMcpLogFile ?? newLogFile;
      const prompt: typeof runtime.prompt = (...args) =>
        runtime.prompt(...args).pipe(
          Effect.catchTags({
            AcpProcessExitedError: (error) =>
              diagnoseAntigravityExit(error, profileMcpLogFile).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              ),
          }),
        );
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      const startOrder = yield* Semaphore.make(1);
      let startupActivity: Deferred.Deferred<void> | undefined;
      let startupDone = false;
      let cancels = 0;
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (
                  served === undefined ||
                  projectUpdate === undefined ||
                  antigravityChildToolSessionId(served.toolCallId, served.sessionId) !== undefined
                ) {
                  return Effect.void;
                }
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapter.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (
            startupDone ||
            effectiveProfileDirectory === undefined ||
            profileMcpLogFile === undefined
          ) {
            reads.reset();
            return yield* prompt(payload, promptOptions);
          }
          // A steer sent while the first prompt starts up must reach agy after that prompt.
          const dispatched = promptOptions?.dispatched ?? (yield* Deferred.make<void>());
          const cancelsBefore = cancels;
          const sending = yield* startOrder.withPermit(
            Effect.gen(function* () {
              // Stop cancels a prompt that waited for its turn as well as the one ahead of it.
              if (cancels !== cancelsBefore) {
                yield* Deferred.succeed(dispatched, undefined);
                return undefined;
              }
              if (!profileMcpChecked) {
                const stopped = yield* Deferred.make<void>();
                stopProfileMcpWait = stopped;
                const ready = yield* waitForAntigravityProfileMcpServers(
                  effectiveProfileDirectory,
                  profileMcpLogFile,
                ).pipe(
                  Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                  Effect.provideService(Path.Path, options.path),
                  Effect.as(true),
                  Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
                  Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
                );
                if (!ready) {
                  // Stop came before the prompt reached agy, so its cancel had nothing to target.
                  yield* Deferred.succeed(dispatched, undefined);
                  return undefined;
                }
                profileMcpChecked = true;
              }
              reads.reset();
              const first = startupDone ? undefined : yield* Deferred.make<void>();
              startupActivity = first;
              const sending = yield* prompt(payload, { ...promptOptions, dispatched }).pipe(
                Effect.forkChild({ startImmediately: true }),
              );
              // agy takes concurrent prompts in any order, so a steer behind the first prompt
              // waits until agy works on it. Later prompts bypass the gate entirely.
              yield* Effect.raceFirst(
                Deferred.await(dispatched).pipe(
                  Effect.andThen(first === undefined ? Effect.void : Deferred.await(first)),
                ),
                Fiber.await(sending),
              );
              startupActivity = undefined;
              startupDone = true;
              return sending;
            }),
          );
          if (sending === undefined) return { stopReason: "cancelled" as const };
          return yield* Fiber.join(sending);
        }),
        cancel: Effect.suspend(() => {
          cancels += 1;
          return stopProfileMcpWait === undefined
            ? Effect.void
            : Deferred.succeed(stopProfileMcpWait, undefined);
        }).pipe(Effect.andThen(runtime.cancel)),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            const started =
              startupActivity !== undefined &&
              ANTIGRAVITY_PROMPT_ACTIVITY.has(notification.update.sessionUpdate)
                ? Deferred.succeed(startupActivity, undefined)
                : Effect.void;
            // Read repair still tracks child file reads so their fs/read_text_file RPCs stay paired.
            const repaired = reads.repair(notification);
            if (isAntigravityForwardedChildToolUpdate(repaired)) return started;
            const update = plans(repaired);
            return started.pipe(
              Effect.andThen(
                update === undefined ? Effect.void : updates.withPermit(handler(update)),
              ),
            );
          });
        },
        start: Effect.fn("AntigravityAdapter.start")(
          function* () {
            const { resumeSessionId } = input;
            if (
              resumeSessionId !== undefined &&
              effectiveProfileDirectory !== undefined &&
              (yield* antigravitySessionBelongsToOtherWorkspace({
                profileDirectory: effectiveProfileDirectory,
                sessionId: resumeSessionId,
                cwd: input.cwd,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                Effect.provideService(Path.Path, options.path),
              ))
            ) {
              // A failed resume makes the adapter start a fresh session with the thread's history.
              return yield* new EffectAcpErrors.AcpRequestError({
                code: -32602,
                method: "session/resume",
                errorMessage: "The Antigravity session belongs to another workspace.",
              });
            }
            return yield* activate(runtime.start());
          },
          Effect.tap((started) => {
            return (
              options.onSessionStarted?.(started, input.cwd, {
                resumed:
                  input.resumeSessionId !== undefined &&
                  started.sessionId === input.resumeSessionId,
              }) ?? Effect.void
            );
          }),
        ),
        newSession: (servers) =>
          runtime.newSession(servers && withActivation(servers)).pipe(Effect.tap(recordActivation)),
        loadSession: (id, servers) =>
          runtime
            .loadSession(id, servers && withActivation(servers))
            .pipe(Effect.tap(recordActivation)),
        resumeSession: (id, servers) =>
          runtime
            .resumeSession(id, servers && withActivation(servers))
            .pipe(Effect.tap(recordActivation)),
        forkSession: (...args) => runtime.forkSession(...args).pipe(Effect.tap(recordActivation)),
      } satisfies typeof runtime;
    },
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  const wrapSubagentTranscriptReader = (
    reader: typeof readAntigravitySubagentTranscript,
  ): NonNullable<AcpAdapterFlavor["readSubagentTranscript"]> =>
    Effect.fn("AntigravityAdapter.readSubagentTranscript")(function* ({ sessionId, ...input }) {
      const transcript = yield* reader({
        ...input,
        profileDirectory: profileDirectoryForSession(sessionId),
        rootSessionId: sessionId,
      });
      if (!transcript.model || !options.models) return transcript;
      return {
        ...transcript,
        modelSelection: subagentModelSelection(
          options.instanceId,
          yield* options.models,
          transcript.model,
        ),
      };
    });

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilities,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    // Antigravity freezes its toolbox per turn, so optional T3 tools run through `tool_call`.
    deferMcpTools: "proxy",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    sessionCarriesCoordinatorPrompt: (initializeResult, policy) =>
      policy.coordinatorReadOnly === true && antigravityAppendsSystemPrompt(initializeResult),
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    // agy reuses an unchanged server without listing it again and renames a changed one
    // to t3-code_<hash>, which no longer matches the Coordinator permission boundary.
    freshRuntimeForMcp: (policy, init) =>
      policy.coordinatorReadOnly === true &&
      options.authMethod !== "oauth-business" &&
      antigravitySupportsEagerMcp(init),
    idleTimeoutMs: ANTIGRAVITY_SESSION_IDLE_TIMEOUT_MS,
    // agy can start work before session/resume attaches MCP. A Coordinator prompt sent
    // into that work becomes a steer with the old frozen toolbox, even on a normal wake.
    cancelNewSessionBeforePrompt: (turn) => turn.runtimePolicy.coordinatorReadOnly === true,
    cancelResumedSessionBeforePrompt: (turn) =>
      turn.restartContinuationOfRunId !== undefined ||
      turn.runtimePolicy.coordinatorReadOnly === true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    backgroundTasksEndWithProcess: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    promptSteerBoundary: createAntigravityPromptSteerBoundary,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapter.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      const appliedModel = yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
      yield* applyAntigravityThinkingLevel({
        runtime,
        modelSelection,
        appliedModel,
        models: yield* options.models ?? Effect.succeed([]),
      });
      return appliedModel;
    }),
    sessionModeForPolicy: (policy) =>
      policy.coordinatorReadOnly === true
        ? "default"
        : antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: Effect.fn("AntigravityAdapter.readTextFile")(
        function* (request, cwd, extraRoots, context) {
          const authorizedSpillRoot =
            context?.projectId !== undefined && context?.threadId !== undefined
              ? yield* resolveAuthorizedThreadSpillRoot({
                  stateDir: options.host.paths.stateDir,
                  projectId: context.projectId,
                  threadId: context.threadId,
                  path: options.path,
                })
              : undefined;
          return yield* readAntigravityClientTextFile({
            fileSystem: options.fileSystem,
            path: options.path,
            cwd,
            allowedRoots: antigravityClientFileRoots(cwd, extraRoots, authorizedSpillRoot),
            request,
          });
        },
      ),
    },
    permissionDisposition: antigravityPermissionDisposition,
    permissionDenialReason: antigravityPermissionDenialReason,
    approvalOptions: antigravityApprovalOptions,
    approvalPresentation: antigravityApprovalPresentation,
    isPermissionUserInputRequest: isAntigravityUserInputRequest,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    promptFailure: antigravityPromptFailure,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    geminiPromptUsage: true,
    ...(profileDirectory === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
          watchPromptOutcome: (sessionId, turnStart) =>
            watchAntigravityPromptOutcome(
              profileDirectoryForSession(sessionId),
              sessionId,
              turnStart,
            ),
          watchHookPolicyDenials: Effect.fn("AntigravityAdapter.watchHookPolicyDenials")(function* (
            sessionId: string,
          ) {
            const splitLines = (
              raw: string,
            ): ReadonlyArray<{ readonly text: string; readonly unterminated: boolean }> => {
              const hasTrailingNewline = raw.endsWith("\n");
              const rawParts = raw.split(/\r?\n/);
              const parts = hasTrailingNewline ? rawParts.slice(0, -1) : rawParts;
              const lines: Array<{ readonly text: string; readonly unterminated: boolean }> = [];
              for (let i = 0; i < parts.length; i++) {
                const trimmed = parts[i]!.trim();
                if (trimmed.length === 0) continue;
                lines.push({
                  text: trimmed,
                  unterminated: !hasTrailingNewline && i === parts.length - 1,
                });
              }
              return lines;
            };
            const makeLogCursor = Effect.fnUntraced(function* (cursorInput: {
              readonly filePath: string;
              readonly sourceTag: string;
              readonly matches: (record: CoordinatorHookDenialRecord) => boolean;
            }) {
              const readRaw = options.fileSystem.readFileString(cursorInput.filePath).pipe(
                Effect.map((raw): string | undefined => raw),
                Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
                Effect.orElseSucceed((): string | undefined => undefined),
              );
              let startLine = yield* readRaw.pipe(
                Effect.map((raw) => {
                  if (raw === undefined) return 0;
                  const lines = splitLines(raw);
                  let completeCount = 0;
                  for (const entry of lines) {
                    if (
                      entry.unterminated &&
                      parseCoordinatorHookDenialLine(entry.text) === undefined
                    ) {
                      break;
                    }
                    completeCount += 1;
                  }
                  return completeCount;
                }),
              );
              return readRaw.pipe(
                Effect.map((raw): ReadonlyArray<AcpHookPolicyDenial> => {
                  if (raw === undefined) {
                    startLine = 0;
                    return [];
                  }
                  const lines = splitLines(raw);
                  if (lines.length < startLine) startLine = 0;
                  const results: Array<AcpHookPolicyDenial> = [];
                  let nextStartLine = startLine;
                  for (let index = startLine; index < lines.length; index++) {
                    const entry = lines[index]!;
                    const parsed = parseCoordinatorHookDenialLine(entry.text);
                    if (parsed === undefined) {
                      if (entry.unterminated) break;
                      nextStartLine = index + 1;
                      continue;
                    }
                    nextStartLine = index + 1;
                    if (!cursorInput.matches(parsed)) continue;
                    results.push({
                      dedupeKey: `${cursorInput.sourceTag}:hook-line:${index}:${parsed.timestampMs}`,
                      ...(parsed.toolCallId === undefined ? {} : { toolCallId: parsed.toolCallId }),
                      toolLabel: parsed.toolLabel,
                      reason: parsed.reason,
                    });
                  }
                  startLine = nextStartLine;
                  return results;
                }),
              );
            });

            const target = sessionDenialLogTargets.get(sessionId);
            const sharedDenialLogPath = options.path.join(
              profileDirectoryForSession(sessionId),
              "antigravity-acp",
              ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME,
            );
            const readers: Array<Effect.Effect<ReadonlyArray<AcpHookPolicyDenial>>> = [];
            if (target !== undefined) {
              // Dedicated per-runtime denial log: unattributed records belong exclusively to this runtime.
              readers.push(
                yield* makeLogCursor({
                  filePath: target.logPath,
                  sourceTag: `run:${target.runId}`,
                  matches: (parsed) =>
                    (parsed.runId === undefined || parsed.runId === target.runId) &&
                    (parsed.conversationId === undefined || parsed.conversationId === sessionId),
                }),
              );
            }
            // Shared profile fallback log: never consume unattributed/default records without an
            // explicit matching sessionId or runtime runId so concurrent sessions cannot cross-talk.
            readers.push(
              yield* makeLogCursor({
                filePath: sharedDenialLogPath,
                sourceTag: "shared",
                matches: (parsed) => {
                  if (parsed.conversationId !== undefined) {
                    return (
                      parsed.conversationId === sessionId &&
                      (parsed.runId === undefined ||
                        target === undefined ||
                        parsed.runId === target.runId)
                    );
                  }
                  return target !== undefined && parsed.runId === target.runId;
                },
              }),
            );
            return {
              read: Effect.forEach(readers, (reader) => reader).pipe(
                Effect.map((batches) => batches.flat()),
              ),
            };
          }),
          readTurnUsage: readAntigravityTurnUsage,
          steerWasRead: antigravitySteerWasRead,
          subagentsOutlivingPrompt: Effect.fn("AntigravityAdapter.subagentsOutlivingPrompt")(
            function* ({
              sessionId,
              nativeTaskIds,
              childSessionIds,
              parkedChildrenOnly,
              parkedTaskIds,
            }) {
              const { models, ...report } = yield* readAntigravityChildrenAtWork({
                profileDirectory: profileDirectoryForSession(sessionId),
                rootSessionId: sessionId,
                toolCallIds: nativeTaskIds,
                ...(childSessionIds === undefined ? {} : { childSessionIds }),
                ...(parkedChildrenOnly === undefined ? {} : { parkedChildrenOnly }),
                ...(parkedTaskIds === undefined ? {} : { parkedTaskIds }),
              });
              if (models === undefined) return report;
              const catalog = options.models === undefined ? [] : yield* options.models;
              return {
                ...report,
                models: new Map(
                  [...models].map(([taskId, model]) => [
                    taskId,
                    {
                      model,
                      modelSelection: subagentModelSelection(options.instanceId, catalog, model),
                    },
                  ]),
                ),
              };
            },
          ),
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityDetachedChildrenAtWork({
              profileDirectory: profileDirectoryForSession(sessionId),
              rootSessionId: sessionId,
            }),
          readSubagentTranscript: wrapSubagentTranscriptReader(readAntigravitySubagentTranscript),
          makeSubagentTranscriptBatch: () =>
            wrapSubagentTranscriptReader(makeAntigravitySubagentTranscriptBatch()),
          hasPendingReply: (sessionId, promptSentAt) =>
            readAntigravityPendingReply({
              profileDirectory: profileDirectoryForSession(sessionId),
              sessionId,
              promptSentAt,
            }),
          backgroundTaskToolCallId: (sessionId, taskId) =>
            readAntigravityBackgroundTaskToolCallId({ profileDirectory, sessionId, taskId }),
          readPromptBackgroundActivity: (sessionId: string, agentStartedAt: number) =>
            readAntigravityPromptBackgroundActivity({
              profileDirectory: profileDirectoryForSession(sessionId),
              rootSessionId: sessionId,
              agentStartedAt,
            }),
          executedModel: (sessionId: string) =>
            readAntigravityExecutedModel({
              profileDirectory: profileDirectoryForSession(sessionId),
              sessionId,
            }),
        }),
  };
}

export const makeAntigravityAdapter = Effect.fn("makeAntigravityAdapter")(function* (
  options: AntigravityAdapterOptions,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
  };
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
