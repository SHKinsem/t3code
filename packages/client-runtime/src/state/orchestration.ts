import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentCodeQuery,
  type EnvironmentCodeResult,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2GetTurnItemInput,
  type ThreadCodeQuery,
  type ThreadCodeResult,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { toolThreadLink } from "../work-log/itemDetail.ts";
import { replaceThreadLinks, type ShortThreadLink } from "@t3tools/shared/threadLinks";
import { expandShortThreadLinks } from "@t3tools/shared/threadLinksCopy";
import { shortThreadLink, threadCode } from "@t3tools/shared/threadShortId";
import type { createEnvironmentThreadShellAtoms } from "./threadShell.ts";
import { msg, type M } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
  type CommandOutputView,
} from "./commandOutput.ts";

import {
  createEnvironmentQueryAtomFamily,
  executeAtomQuery,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentCommand,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ManagedRelayDpopSigner from "../relay/managedRelay.ts";
import { yieldToHostTimer } from "../platform/hostYield.ts";
import {
  currentSession,
  EnvironmentRpcUnavailableError,
  request,
  requestInSession,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";

const loadThreadLinkMetadata = Effect.fn("orchestration.loadThreadLinkMetadata")(function* (
  session: RpcSession,
  threadIds: ReadonlyArray<ThreadId>,
) {
  const config = yield* session.initialConfig;
  if (config.threadLinkMetadata === true) {
    return yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, {
      threadIds,
    });
  }
  const titles = yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.getThreadTitles, {
    threadIds,
  });
  return Object.fromEntries(
    Object.entries(titles).map(([id, title]) => [
      id,
      { title, projectId: null } satisfies OrchestrationV2ThreadLinkMetadata,
    ]),
  );
});

class ThreadLinkRequest extends Request.Class<
  {
    threadIds: ReadonlyArray<ThreadId>;
    session: RpcSession;
    supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  },
  Effect.Success<ReturnType<typeof loadThreadLinkMetadata>>,
  Effect.Error<ReturnType<typeof loadThreadLinkMetadata>>
> {}

// Each thread link and each row that names a thread looks up its own thread. Lookups made in one
// render share a request, so their answers arrive together: a phone parses a message with many
// links again once instead of once per link.
const threadLinkResolver = RequestResolver.makeWith<ThreadLinkRequest>({
  batchKey: ({ request }) => request.session,
  // A reconnect starts the lookups over several microtasks. A timer waits for all of them.
  delay: yieldToHostTimer,
  collectWhile: () => true,
  runAll: Effect.fnUntraced(function* (entries) {
    const { session, supervisor } = entries[0].request;
    const threadIds = [...new Set(entries.flatMap(({ request }) => request.threadIds))];
    const metadata = yield* loadThreadLinkMetadata(session, threadIds).pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    );
    for (const entry of entries) {
      entry.completeUnsafe(Exit.succeed(Struct.pick(metadata, entry.request.threadIds)));
    }
  }),
});

const lookUpThreads = Effect.fn("orchestration.lookUpThreads")(function* (input: {
  readonly threadIds: ReadonlyArray<ThreadId>;
}) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* currentSession();
  return yield* Effect.request(
    new ThreadLinkRequest({ ...input, session, supervisor }),
    threadLinkResolver,
  );
});

const missing: ThreadCodeResult = { status: "not_found" };
const ambiguous: ThreadCodeResult = { status: "ambiguous" };
const loading = { status: "loading" } as const;
type CodeResolution = ThreadCodeResult | typeof loading;

const resolveCodes = Effect.fn("orchestration.resolveCodes")(function* (
  session: RpcSession,
  queries: readonly ThreadCodeQuery[],
) {
  if (!(yield* session.initialConfig).threadShortLinks) return queries.map(() => missing);
  return yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.resolveThreadCodes, {
    queries,
  });
});

class CodeRequest extends Request.Class<
  {
    query: ThreadCodeQuery;
    session: RpcSession;
    supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  },
  ThreadCodeResult,
  Effect.Error<ReturnType<typeof resolveCodes>>
> {}

const codeResolver = RequestResolver.makeWith<CodeRequest>({
  batchKey: ({ request }) => request.session,
  delay: yieldToHostTimer,
  collectWhile: (entries) => entries.size < 128,
  runAll: Effect.fnUntraced(function* (entries) {
    const { session, supervisor } = entries[0].request;
    const results = yield* resolveCodes(
      session,
      entries.map((e) => e.request.query),
    ).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
    entries.forEach((entry, i) => entry.completeUnsafe(Exit.succeed(results[i] ?? missing)));
  }),
});

const lookupCode = Effect.fn("orchestration.lookupCode")(function* (query: ThreadCodeQuery) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* currentSession();
  return yield* Effect.request(new CodeRequest({ query, session, supervisor }), codeResolver);
});

const missingEnv: EnvironmentCodeResult = { status: "not_found" };

const resolveEnvCodes = Effect.fn("orchestration.resolveEnvCodes")(function* (
  session: RpcSession,
  queries: readonly EnvironmentCodeQuery[],
) {
  if (!(yield* session.initialConfig).environmentShortLinks) return queries.map(() => missingEnv);
  return yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.resolveEnvironmentCodes, {
    queries,
  });
});

class EnvCodeRequest extends Request.Class<
  {
    query: EnvironmentCodeQuery;
    session: RpcSession;
    supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  },
  EnvironmentCodeResult,
  Effect.Error<ReturnType<typeof resolveEnvCodes>>
> {}

const envCodeResolver = RequestResolver.makeWith<EnvCodeRequest>({
  batchKey: ({ request }) => request.session,
  delay: yieldToHostTimer,
  collectWhile: (entries) => entries.size < 128,
  runAll: Effect.fnUntraced(function* (entries) {
    const { session, supervisor } = entries[0].request;
    const results = yield* resolveEnvCodes(
      session,
      entries.map((entry) => entry.request.query),
    ).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
    entries.forEach((entry, index) =>
      entry.completeUnsafe(Exit.succeed(results[index] ?? missingEnv)),
    );
  }),
});

const lookupEnvCode = Effect.fn("orchestration.lookupEnvCode")(function* (
  query: EnvironmentCodeQuery,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* currentSession();
  return yield* Effect.request(new EnvCodeRequest({ query, session, supervisor }), envCodeResolver);
});

const indexes = new WeakMap<readonly ScopedThreadRef[], ReadonlyMap<string, ThreadCodeResult>>();
export function localThreadCode(refs: readonly ScopedThreadRef[], code: string) {
  let index = indexes.get(refs);
  if (!index) {
    const next = new Map<string, ThreadCodeResult>();
    for (const { environmentId, threadId } of refs) {
      const hash = threadCode(environmentId, threadId);
      const value: ThreadCodeResult = {
        status: "resolved",
        environmentId,
        threadId,
        title: null,
        runStatus: null,
      };
      for (let size = 6; size <= 8; size++) {
        const prefix = hash.slice(0, size);
        next.set(prefix, next.has(prefix) ? ambiguous : value);
      }
    }
    index = next;
    indexes.set(refs, index);
  }
  return index.get(code);
}

const noResult = Atom.make<CodeResolution>(missing);
export function createShortThreadLinks(
  shells: () => Pick<
    ReturnType<typeof createEnvironmentThreadShellAtoms>,
    "threadWorkspaceAtom" | "environmentThreadRefsByProjectAtom"
  >,
  lookup: (target: {
    environmentId: EnvironmentId;
    input: ThreadCodeQuery;
  }) => Atom.Atom<AsyncResult.AsyncResult<ThreadCodeResult, unknown>>,
) {
  function resolve(
    get: Atom.AtomContext,
    environmentId: EnvironmentId,
    source: ScopedThreadRef | undefined,
    link: ShortThreadLink,
    children?: readonly ScopedThreadRef[],
  ): CodeResolution {
    const current = source ? get(shells().threadWorkspaceAtom(source))?.projectId : undefined;
    const projectId = link.projectId ?? current;
    const child =
      children && (link.projectId === undefined || link.projectId === current)
        ? localThreadCode(children, link.code)
        : undefined;
    const refs =
      projectId && get(shells().environmentThreadRefsByProjectAtom(environmentId)).get(projectId);
    const local = refs ? localThreadCode(refs, link.code) : undefined;
    if (
      child &&
      local &&
      (child.status !== "resolved" ||
        local.status !== "resolved" ||
        child.threadId !== local.threadId ||
        child.environmentId !== local.environmentId)
    )
      return ambiguous;
    if (child) return child;
    if (local) return local;
    if (!projectId) return missing;
    const answer = get(lookup({ environmentId, input: { projectId, code: link.code } }));
    return AsyncResult.isSuccess(answer)
      ? answer.value
      : AsyncResult.isInitial(answer)
        ? loading
        : missing;
  }
  const targetFamily = Atom.family((key: string) => {
    const { environmentId, source, link, children } = JSON.parse(key) as {
      environmentId: EnvironmentId;
      source?: ScopedThreadRef;
      link: ShortThreadLink;
      children?: readonly ScopedThreadRef[];
    };
    return Atom.make((get) => resolve(get, environmentId, source, link, children));
  });
  const target = (
    environmentId: EnvironmentId,
    source: ScopedThreadRef | undefined,
    link: ShortThreadLink | undefined,
    children?: readonly ScopedThreadRef[],
  ) => {
    if (!link) return noResult;
    const ref = ({ environmentId, threadId }: ScopedThreadRef) => ({ environmentId, threadId });
    return targetFamily(
      JSON.stringify({
        environmentId,
        source: source && ref(source),
        link: { projectId: link.projectId, code: link.code },
        children: children?.length ? children.map(ref) : undefined,
      }),
    );
  };
  const linkKey = (link: ShortThreadLink) => shortThreadLink(link.code, link.projectId);
  const markdownFamily = Atom.family((key: string) => {
    const [environmentId, threadId, links] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      ShortThreadLink[],
    ];
    const targets = links.map(
      (link) => [linkKey(link), target(environmentId, { environmentId, threadId }, link)] as const,
    );
    return Atom.make((get) => {
      const answers = new Map(targets.map(([href, atom]) => [href, get(atom)]));
      return (text: string, m: M) =>
        expandShortThreadLinks(
          text,
          (link) => {
            const result = answers.get(linkKey(link));
            return result?.status === "resolved" ? result : (result?.status ?? "loading");
          },
          m,
        );
    });
  });
  const unchanged = Atom.make(() => (text: string, _m: M) => text);
  return {
    read: async (
      registry: AtomRegistry.AtomRegistry,
      source: ScopedThreadRef,
      link: ShortThreadLink,
    ) => {
      const atom = Atom.make((get) => {
        const result = resolve(get, source.environmentId, source, link);
        return result.status === "loading"
          ? AsyncResult.initial<ThreadCodeResult>()
          : AsyncResult.success(result);
      });
      const answer = await executeAtomQuery(registry, atom);
      return answer._tag === "Success" ? answer.value : missing;
    },
    tool: (item: OrchestrationV2TurnItem | undefined, environmentId: EnvironmentId) => {
      const link = toolThreadLink(item);
      if (!item || !link) return noResult;
      return target(environmentId, { environmentId, threadId: item.threadId }, link);
    },
    target,
    markdown: (text: string, source: ScopedThreadRef, isStreaming = false) => {
      if (!text.includes("t3://")) return unchanged;
      const links = new Map<string, ShortThreadLink>();
      replaceThreadLinks(
        text,
        () => undefined,
        (link, _label, bareEnd) => {
          if (!(isStreaming && bareEnd && link.code.length < 8)) links.set(linkKey(link), link);
          return undefined;
        },
      );
      if (!links.size) return unchanged;
      const sorted = [...links.keys()].sort().map((key) => links.get(key));
      return markdownFamily(JSON.stringify([source.environmentId, source.threadId, sorted]));
    },
  };
}

export function createOrchestrationEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    /** Re-checks `threadTitles` when one of their threads leaves the shell, and the archive on any removal. */
    readonly shellState?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentShellState, "removedAt">>;
    /** Runs on each turn-range and full-thread diff the server answers. */
    readonly onCheckpointDiffAnswer?: QueryAnswerHandler<
      { readonly ignoreWhitespace?: boolean },
      OrchestrationGetTurnDiffResult
    >;
  } = {},
) {
  const onCheckpointDiffAnswer =
    options.onCheckpointDiffAnswer === undefined
      ? {}
      : { onAnswer: options.onCheckpointDiffAnswer };
  const shellState = options.shellState;
  const liveTurnItem = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:turn-item",
    tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    staleTimeMs: 60_000,
    idleTtlMs: 60_000,
  });
  // A settled item's revision is its updatedAt, so the answer for it never goes stale.
  const settledTurnItem = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:turn-item",
    tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 5 * 60_000,
  });
  const refreshThreadLookup = ({
    environmentId,
    input,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadIds: ReadonlyArray<ThreadId> };
  }) => {
    if (shellState === undefined) return undefined;
    const state = shellState(environmentId);
    return Atom.make((get) => {
      const { removedAt } = get(state);
      return Math.max(-1, ...input.threadIds.map((threadId) => removedAt.get(threadId) ?? -1));
    });
  };
  return {
    threadCode: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-code",
      staleTimeMs: 60_000,
      idleTtlMs: 60_000,
      execute: lookupCode,
    }),
    environmentCode: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:environment-code",
      staleTimeMs: 60_000,
      idleTtlMs: 60_000,
      execute: lookupEnvCode,
    }),
    threadTitles: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-titles",
      // Timeline rows ask one by one and unmount as they scroll away; coming back must not ask again.
      staleTimeMs: 60_000,
      idleTtlMs: 60_000,
      // Deleting a thread the shell already left out keeps these ids, so the query would not rerun.
      // A removal can also be an archive, so it only prompts a re-check.
      refreshTrigger: refreshThreadLookup,
      execute: (input: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
        Effect.map(
          lookUpThreads(input),
          Record.map(({ title }) => title),
        ),
    }),
    threadLinkMetadata: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-link-metadata",
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: refreshThreadLookup,
      execute: lookUpThreads,
    }),
    threadTranscript: createEnvironmentCommand(runtime, {
      label: "environment-data:orchestration:thread-transcript",
      execute: Effect.fn("orchestration.execute")(function* (input: {
        readonly threadId: ThreadId;
      }) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const prepared = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(prepared)) {
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            ...translatableMessage(msg("The source environment is not connected.")),
          });
        }
        return yield* fetchEnvironmentThreadTranscript({
          prepared: prepared.value,
          threadId: input.threadId,
          signer: yield* Effect.serviceOption(ManagedRelayDpopSigner.ManagedRelayDpopSigner),
          remoteAuthorization: yield* Effect.serviceOption(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
          ),
        });
      }),
    }),
    v2: {
      dispatchCommand: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:orchestration-v2:dispatch-command",
        tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      }),
      shell: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      }),
      thread: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:thread",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        idleTtlMs: 0,
      }),
      // One expanded command row's output. A running command's subscription ends
      // as soon as its row closes, so hidden rows receive nothing; a finished
      // command's final output stays cached so reopening it does not refetch.
      commandOutput: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:command-output",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
        idleTtlMs: 0,
        completeWhen: (view: CommandOutputView) => !view.running,
        completedTtlMs: 5 * 60_000,
        // `scan` emits its seed first; skipping it keeps the row "loading" until the first frame.
        transform: (frames) =>
          frames.pipe(
            Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
            Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
          ),
      }),
      // The open thread's predicted next prompt, while its composer is mounted.
      promptSuggestion: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:prompt-suggestion",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
        idleTtlMs: 0,
      }),
    },
    turnDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:turn-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
      ...onCheckpointDiffAnswer,
    }),
    workflowScript: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:workflow-script",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
      staleTimeMs: 300_000,
      idleTtlMs: 300_000,
    }),
    // Mounted only while a subagent inspector is open; running children change between opens.
    nativeChildWork: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:native-child-work",
      tag: ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    stopWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:stop-workflow",
      tag: ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
    }),
    forceStopThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:force-stop-thread",
      tag: ORCHESTRATION_V2_WS_METHODS.forceStopThread,
    }),
    wakeCheckThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:wake-check-thread",
      tag: ORCHESTRATION_V2_WS_METHODS.wakeCheckThread,
    }),
    turnItem: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: OrchestrationV2GetTurnItemInput;
    }) =>
      target.input.revision === undefined || target.input.revision === "live"
        ? liveTurnItem(target)
        : settledTurnItem(target),
    fullThreadDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:full-thread-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
      ...onCheckpointDiffAnswer,
    }),
    threadFind: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThread,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    threadFindProgressive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find-progressive",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
      completeWhen: (result) => result.complete !== false,
      idleTtlMs: 0,
    }),
    threadSearch: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-search",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreads,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    archivedShellSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:archived-shell-snapshot",
      tag: ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
      execute: (input) =>
        request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {
          compactShell: true,
          compactIds: true,
          ...input,
        }),
      // The shell reports archiving a thread, and deleting or changing an archived one, as a removal,
      // and replaces `removedAt` on each one.
      refreshTrigger: ({ environmentId }) => {
        if (shellState === undefined) return undefined;
        const state = shellState(environmentId);
        return Atom.make((get) => get(state).removedAt);
      },
    }),
    threadFamily: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-family-for-delete",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
      execute: (input) =>
        request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
          compactShell: true,
          compactIds: true,
          ...input,
        }),
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // Read right before deleting a worktree, so never served from cache.
    worktreeThreadIds: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:worktree-thread-ids",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
  };
}
