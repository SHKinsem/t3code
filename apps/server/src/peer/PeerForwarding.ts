import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpEnvironmentLinksResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { delegationDepth, depthDenied } from "../mcp/delegationPolicy.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import { envCode, shortEnvLink, uniqueEnvCode } from "@t3tools/shared/envShortId";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { issueEnvironmentCodes } from "../mcp/EnvironmentShortRefs.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

type Scope = McpInvocationContext.McpInvocationScope;

export interface PeerForwardingCallOptions {
  /**
   * When true, automatically triggers the peer's configured wake command if initial
   * reachability fails. Defaults to `false` so background recovery, periodic retries,
   * and passive probes never wake sleeping environments unattended.
   */
  readonly wakeIfUnreachable?: boolean | undefined;
  /** Internal server-only hint when proxying a human user's answer via an authenticated client RPC. */
  readonly proxyResponder?: "user" | undefined;
  /** Reuse a verified peer link resolution so capability checks and forwarded calls hit the same peer. */
  readonly resolved?: PeerLinks.ResolvedPeerLink | undefined;
}

export interface PeerForwardingWaitOptions extends PeerForwardingCallOptions {
  readonly questionTriage?: string | undefined;
  readonly questionCursor?: string | undefined;
  readonly approvalCursor?: string | undefined;
}

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
      options?: PeerForwardingCallOptions,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
      options?: PeerForwardingCallOptions & { readonly resolved?: PeerLinks.ResolvedPeerLink },
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
      options?: PeerForwardingCallOptions,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      options?: PeerForwardingWaitOptions,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

/** Extra client-side budget beyond the peer's `timeoutMs` before treating a silent wait as dropped. */
const WAIT_RESPONSE_GRACE_MS = 30_000;
/** Client-side budget for short follower/control calls (`readThread`, `interruptThread`) so a half-open TCP stream cannot stall forever. */
const SHORT_CALL_TIMEOUT_MS = 60_000;
/**
 * Passive remote capability/status probes that must never trigger `peerLinkWakeCommands`
 * (otherwise probing linked machines to inspect models or host load would wake sleeping VMs).
 */
const PASSIVE_PROBE_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "t3_environment_read",
]);

/** Passive remote capability/status probes that must never trigger auto-wake commands. */
export const isPassiveProbeTool = (toolName: string): boolean => PASSIVE_PROBE_TOOLS.has(toolName);
/**
 * The next step for an agent whose machine is not in the list: without it, an
 * empty list reads as a dead end and agents go looking elsewhere, and an agent
 * looking for the machine it is on takes that one for unlinked.
 */
export const notListedHint = (hereLabel: string) =>
  `This machine, ${JSON.stringify(hereLabel)}, is left out: you are already running on it. Any other machine not listed is not linked yet: call t3_environment_link with a hint from the user's words.`;

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

const emptyAttachments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ attachments: Schema.Tuple([]) })),
);
// Retry only a parameter rejection, never a failure that could follow a committed send.
const envelopeRefusal =
  /^(?:Invalid parameters for tool 't3_thread_(?:launch|send)': )?Unknown arguments? (?:"[^"]+", )*"peerEnvelope"(?:, "[^"]+")*(?:\. Accepted arguments: |\.?$)/u;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': (?:Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: |Expected no excess property\s+at \["beforePosition"\])/;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

// Older peers (pre-#84) reject verbose during parameter validation.
const VERBOSE_REFUSAL =
  /^(?:Invalid parameters for tool 't3_thread_read': )?(?:Unknown arguments? (?:"[^"]+", )*"verbose"(?:, "[^"]+")*(?:\. Accepted arguments: |\.?$)|Expected no excess property\s+at \["verbose"\])/u;
export const refusesVerbose = (failure: { readonly code: string; readonly message: string }) =>
  failure.code === "invalid_request" && VERBOSE_REFUSAL.test(failure.message);

const omitVerbose = (params: unknown): unknown => {
  if (typeof params !== "object" || params === null || !("verbose" in params)) return params;
  const { verbose: _verbose, ...rest } = params as Record<string, unknown>;
  return rest;
};

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(
    Effect.catchIf(refusesBeforePosition, (failure) =>
      read(refusesVerbose(failure) ? omitVerbose(params) : params),
    ),
  );
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    options?: {
      readonly questionTriage?: string | undefined;
      readonly questionCursor?: string | undefined;
      readonly approvalCursor?: string | undefined;
      readonly proxyResponder?: "user" | undefined;
      readonly requestTimeout?: Duration.Duration | undefined;
      readonly resolved?: PeerLinks.ResolvedPeerLink | undefined;
      readonly wakeIfUnreachable?: boolean | undefined;
    },
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    // Linked peer clients run with scope.thread === undefined and already receive full reads;
    // omitting verbose: true avoids -32602 Unknown argument "verbose" on pre-#84 peers.
    if (toolName === "t3_thread_read" && args.verbose === true) {
      delete args.verbose;
    }
    if (toolName === "t3_thread_launch" && caller) {
      const depth = delegationDepth(caller);
      if (
        depth === 2 ||
        (depth === 1 && args.delegatedFrom === undefined) ||
        (args.delegatedFrom !== undefined && args.parentDepth !== depth)
      )
        return yield* depthDenied;
      args.parentDepth = depth;
    }
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    const send = (parameters: Record<string, unknown>) =>
      peers.call({
        environmentId,
        tool: toolName,
        questionTriage: options?.questionTriage,
        questionCursor: options?.questionCursor,
        approvalCursor: options?.approvalCursor,
        proxyResponder: options?.proxyResponder,
        requestTimeout: options?.requestTimeout,
        resolved: options?.resolved,
        wakeIfUnreachable: options?.wakeIfUnreachable,
        arguments: parameters,
        limits,
        ...(sender === undefined ? {} : { sender }),
        success: success as Schema.Decoder<A>,
      });
    if (toolName === "t3_thread_read" && args.verbose !== undefined) {
      const { verbose: _verbose, ...legacyRead } = args;
      return yield* send(args).pipe(
        Effect.catchIf(
          (failure) => refusesVerbose(failure) && !refusesBeforePosition(failure),
          () => send(legacyRead),
        ),
      );
    }
    if (
      (toolName !== "t3_thread_launch" && toolName !== "t3_thread_send") ||
      args.peerEnvelope === undefined
    )
      return yield* send(args);
    const { peerEnvelope, ...legacy } = args;
    return yield* send(args).pipe(
      Effect.catchIf(
        (failure) => failure.code === "invalid_request" && envelopeRefusal.test(failure.message),
        () =>
          Option.isSome(emptyAttachments(peerEnvelope))
            ? send(legacy)
            : Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    "Upgrade the linked environment to forward attachments. No message was sent.",
                }),
              ),
      ),
    );
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (
    scope,
    environmentId,
    input,
    options,
  ) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
      {
        requestTimeout: Duration.millis(SHORT_CALL_TIMEOUT_MS),
        resolved: options?.resolved,
        wakeIfUnreachable: options?.wakeIfUnreachable === true,
      },
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
    options,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
      {
        requestTimeout: Duration.millis(SHORT_CALL_TIMEOUT_MS),
        wakeIfUnreachable: options?.wakeIfUnreachable === true,
      },
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    options,
  ) => {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    return forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs,
      },
      {
        questionTriage: options?.questionTriage,
        questionCursor: options?.questionCursor,
        approvalCursor: options?.approvalCursor,
        requestTimeout: Duration.millis(timeoutMs + WAIT_RESPONSE_GRACE_MS),
        wakeIfUnreachable: options?.wakeIfUnreachable === true,
      },
    );
  };

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = Effect.fn("PeerForwarding.call")(function* <
    T extends Tool.Any,
  >(
    scope: Scope,
    tool: T,
    environmentId: EnvironmentId,
    params: Tool.Parameters<T>,
    options?: PeerForwardingCallOptions,
  ) {
    yield* requireEnabled;
    const requestTimeout =
      tool.name === "t3_thread_read" || tool.name === "t3_thread_interrupt"
        ? Duration.millis(SHORT_CALL_TIMEOUT_MS)
        : undefined;
    const wakeIfUnreachable =
      options?.wakeIfUnreachable === true && !PASSIVE_PROBE_TOOLS.has(tool.name);
    const forwardTool = (args: unknown): Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args, {
        requestTimeout,
        wakeIfUnreachable,
        proxyResponder: options?.proxyResponder,
        resolved: options?.resolved,
      });
    if (tool.name === "t3_thread_wait") {
      const waitInput = params as OrchestratorMcpThreadWaitInput;
      const timeoutMs = yield* validateThreadWaitTimeoutMs(waitInput.timeoutMs);
      return (yield* waitForThread(
        scope,
        environmentId,
        { ...waitInput, timeoutMs },
        { wakeIfUnreachable },
      )) as Tool.Success<T>;
    }
    const newest = newestPage(tool.name, params);
    return newest === undefined
      ? yield* forwardTool(params)
      : yield* readNewestOrRetry(forwardTool, newest, params);
  });

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      const host = yield* environment.getDescriptor;
      const issued = Option.isSome(sql)
        ? yield* issueEnvironmentCodes(
            sql.value,
            host,
            listed.map((link) => ({ environmentId: link.environmentId, label: link.label })),
          ).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const fallbackCodes = new Map<EnvironmentId, string>();
      if (issued === undefined) {
        const allIds = [host.environmentId, ...listed.map((link) => link.environmentId)];
        const full = new Map(allIds.map((id) => [id, envCode(id)]));
        for (const [id, code] of full) {
          const others = [...full.entries()].filter(([other]) => other !== id).map(([, c]) => c);
          fallbackCodes.set(id, uniqueEnvCode(code, others) ?? code);
        }
      }
      const hostCode =
        issued?.get(host.environmentId)?.shortCode ??
        fallbackCodes.get(host.environmentId) ??
        envCode(host.environmentId).slice(0, 6);
      return {
        environmentId: scope.environmentId,
        label: host.label,
        shortCode: hostCode,
        link: shortEnvLink(hostCode),
        platform: host.platform,
        links: listed.map((link) => {
          const entry = issued?.get(link.environmentId);
          const code =
            entry?.shortCode ??
            fallbackCodes.get(link.environmentId) ??
            envCode(link.environmentId).slice(0, 6);
          return {
            environmentId: link.environmentId,
            label: link.label,
            shortCode: code,
            link: shortEnvLink(code),
            ...(entry?.os !== undefined
              ? {
                  platform: {
                    os: entry.os,
                    arch: entry.arch ?? ("other" as const),
                    ...(entry.machine !== undefined ? { machine: entry.machine } : {}),
                  },
                }
              : {}),
            status: link.status,
            access: link.access,
            expiresAt: DateTime.formatIso(link.expiresAt),
            lastError: link.lastError,
            hasWakeCommand: link.hasWakeCommand === true,
          };
        }),
        notListed: notListedHint(host.label),
      };
    },
  );

  return PeerForwarding.of({
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
