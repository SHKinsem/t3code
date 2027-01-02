import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentMachineKind,
  ExecutionEnvironmentPlatformOs,
} from "@t3tools/contracts/environment";
import type {
  EnvironmentCodeQuery,
  EnvironmentCodeResult,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkName, PeerLinkStatus, PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { resolveEnvironmentMachineKind, type ServerConfig } from "@t3tools/contracts/server";
import {
  canonicalEnvLinkHref,
  hasEnvLinks,
  replaceEnvLinks,
  unlinkedEnvLinkHref,
  type ShortEnvLink,
} from "@t3tools/shared/envLinks";
import { expandShortEnvLinks, shortEnvFallback } from "@t3tools/shared/envLinksCopy";
import { envCode, shortEnvLink, uniqueEnvCode } from "@t3tools/shared/envShortId";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { threadLinkLabelText } from "@t3tools/shared/threadLinks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/index.ts";
import { toolEnvLink } from "../work-log/itemDetail.ts";
import { executeAtomQuery } from "./runtime.ts";

export type ResolvedEnvOnlineStatus = "online" | "wake" | "offline" | "unlinked";
export type ResolvedEnvRole = "viewer-local" | "host" | "linked" | "known" | "unlinked";

export interface ResolvedEnvPresentation {
  readonly status: "resolved";
  readonly code: string;
  readonly shortHref: string;
  readonly canonicalHref: string;
  readonly environmentId: EnvironmentId;
  /** Real live environment label (never replaced by "This machine"). */
  readonly realLabel: string;
  /** True only when `environmentId` matches the viewing client's own local machine. */
  readonly isViewerLocal: boolean;
  readonly role: ResolvedEnvRole;
  readonly onlineStatus: ResolvedEnvOnlineStatus;
  readonly machine: EnvironmentMachineKind;
  readonly os: ExecutionEnvironmentPlatformOs | null;
  readonly active: boolean;
  readonly savedInCatalog: boolean;
  readonly hasWakeCommand: boolean;
}

export type EnvCodeResolution =
  | ResolvedEnvPresentation
  | { readonly status: "loading"; readonly code: string; readonly shortHref: string }
  | {
      readonly status: "not_found" | "ambiguous";
      readonly code: string;
      readonly shortHref: string;
    };

export interface EnvPresentationEntry {
  readonly entry: {
    readonly target: {
      readonly label: string;
    };
  };
  readonly connection: {
    readonly phase: EnvironmentConnectionPhase;
  };
  readonly serverConfig: {
    readonly environment: Pick<ServerConfig["environment"], "platform">;
    readonly settings?: Pick<ServerConfig["settings"], "environmentIcon">;
  } | null;
}

export interface KnownEnvCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly savedInCatalog: boolean;
  readonly connected: boolean;
  readonly os: ExecutionEnvironmentPlatformOs | null;
  readonly machine: EnvironmentMachineKind | null;
  readonly inPeerLinks: boolean;
  readonly peerStatus?: PeerLinkStatus | undefined;
  readonly hasWakeCommand: boolean;
}

export interface EnvChipLabelOptions {
  readonly includeMachineNameOnLocal?: boolean | undefined;
  readonly writtenLabel?: string | null | undefined;
}

/**
 * Determines which environmentId, if any, is physically local to the current viewer client:
 * - Desktop app: its local primary/host backend environmentId.
 * - Self-hosted browser on loopback (`localhost` / `127.0.0.1` / `::1`): its loopback primary environmentId.
 * - Hosted web (`app.t3.codes`), remote Tailscale/LAN browser, or mobile apps: always `null`.
 */
export function resolveViewerLocalEnvironmentId(input: {
  readonly isDesktopApp: boolean;
  readonly desktopLocalEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly pageHostname?: string | null | undefined;
  readonly primaryHttpBaseUrl?: string | null | undefined;
}): EnvironmentId | null {
  if (input.isDesktopApp) return input.desktopLocalEnvironmentId;
  if (input.primaryEnvironmentId === null) return null;
  if (!input.pageHostname || !isLocalLoopbackHost(input.pageHostname)) return null;
  if (input.primaryHttpBaseUrl) {
    try {
      if (!isLocalLoopbackHost(new URL(input.primaryHttpBaseUrl).hostname)) return null;
    } catch {
      return null;
    }
  }
  return input.primaryEnvironmentId;
}

const candidateIndexes = new WeakMap<
  readonly KnownEnvCandidate[],
  ReadonlyMap<string, KnownEnvCandidate | "ambiguous">
>();

function localEnvCode(
  candidates: readonly KnownEnvCandidate[],
  code: string,
): KnownEnvCandidate | "ambiguous" | undefined {
  let index = candidateIndexes.get(candidates);
  if (!index) {
    const next = new Map<string, KnownEnvCandidate | "ambiguous">();
    for (const candidate of candidates) {
      const hash = envCode(candidate.environmentId);
      for (let size = 6; size <= 8; size++) {
        const prefix = hash.slice(0, size);
        const existing = next.get(prefix);
        if (existing === undefined) {
          next.set(prefix, candidate);
        } else if (existing === "ambiguous" || existing.environmentId !== candidate.environmentId) {
          next.set(prefix, "ambiguous");
        }
      }
    }
    index = next;
    candidateIndexes.set(candidates, index);
  }
  return index.get(code.toLowerCase());
}

export function formatEnvChipDisplayLabel(
  resolution: EnvCodeResolution,
  options: EnvChipLabelOptions = {},
  resolve: M = mSource,
): string {
  if (resolution.status === "resolved") {
    if (!resolution.active) {
      return resolve(msg`${{ label: resolution.realLabel }} (unlinked)`);
    }
    if (resolution.isViewerLocal) {
      return options.includeMachineNameOnLocal === true
        ? resolve(msg`This machine (${{ label: resolution.realLabel }})`)
        : resolve(
            msg({
              context: "environment chip label for the viewer's own local computer",
            })`This machine`,
          );
    }
    return resolution.realLabel;
  }
  if (resolution.status === "loading") {
    return options.writtenLabel?.trim() || shortEnvFallback("loading", resolve);
  }
  return options.writtenLabel?.trim() || `env/${resolution.code}`;
}

export function formatEnvRoleLabel(role: ResolvedEnvRole, resolve: M = mSource): string {
  switch (role) {
    case "viewer-local":
      return resolve(msg({ context: "role of an environment in tooltip" })`This machine`);
    case "host":
      return resolve(msg({ context: "role of an environment in tooltip" })`Remote host`);
    case "linked":
      return resolve(msg({ context: "role of an environment in tooltip" })`Linked machine`);
    case "known":
      return resolve(msg({ context: "role of an environment in tooltip" })`Connected machine`);
    case "unlinked":
      return resolve(msg({ context: "role of an environment in tooltip" })`Unlinked environment`);
  }
}

export function formatEnvStatusLabel(
  status: ResolvedEnvOnlineStatus,
  resolve: M = mSource,
): string {
  switch (status) {
    case "online":
      return resolve(msg({ context: "environment availability status" })`Online`);
    case "wake":
      return resolve(
        msg({ context: "environment availability status" })`Offline · auto-wake configured`,
      );
    case "offline":
      return resolve(msg({ context: "environment availability status" })`Offline`);
    case "unlinked":
      return resolve(msg({ context: "environment availability status" })`Unlinked`);
  }
}

export function formatEnvOsLabel(
  os: ExecutionEnvironmentPlatformOs | null,
  machine: EnvironmentMachineKind,
): string {
  const osName =
    os === "darwin" ? "macOS" : os === "linux" ? "Linux" : os === "windows" ? "Windows" : null;
  return osName ? `${osName} · ${machine}` : machine;
}

export function formatEnvChipTooltip(resolution: EnvCodeResolution, resolve: M = mSource): string {
  if (resolution.status !== "resolved") {
    return `${shortEnvFallback(resolution.status, resolve)} · ${resolution.shortHref}`;
  }
  const parts = [
    resolution.realLabel,
    `${formatEnvRoleLabel(resolution.role, resolve)} · ${formatEnvStatusLabel(resolution.onlineStatus, resolve)}`,
    `${formatEnvOsLabel(resolution.os, resolution.machine)} · ${resolution.shortHref}`,
  ];
  return parts.join("\n");
}

function buildResolvedPresentation(input: {
  readonly code: string;
  readonly environmentId: EnvironmentId;
  readonly messageEnvironmentId: EnvironmentId;
  readonly viewerLocalEnvironmentId: EnvironmentId | null;
  readonly local?: KnownEnvCandidate | undefined;
  readonly rpc?: Extract<EnvironmentCodeResult, { status: "resolved" }> | undefined;
}): ResolvedEnvPresentation {
  const { code, environmentId, messageEnvironmentId, viewerLocalEnvironmentId, local, rpc } = input;
  const active =
    local !== undefined ||
    environmentId === messageEnvironmentId ||
    (rpc !== undefined ? rpc.active : false);
  const isViewerLocal =
    active && viewerLocalEnvironmentId !== null && environmentId === viewerLocalEnvironmentId;
  const savedInCatalog = local?.savedInCatalog === true;
  const hasWakeCommand = local?.hasWakeCommand === true || rpc?.hasWakeCommand === true;
  const peerStatus = local?.peerStatus ?? rpc?.peerStatus;

  let role: ResolvedEnvRole;
  if (!active) role = "unlinked";
  else if (isViewerLocal) role = "viewer-local";
  else if (environmentId === messageEnvironmentId) role = "host";
  else if (local?.inPeerLinks || rpc !== undefined) role = "linked";
  else role = "known";

  let onlineStatus: ResolvedEnvOnlineStatus;
  if (!active) {
    onlineStatus = "unlinked";
  } else if (savedInCatalog) {
    if (local.connected || peerStatus === "reachable") {
      onlineStatus = "online";
    } else if (peerStatus === "expired") {
      onlineStatus = "offline";
    } else if (hasWakeCommand) {
      onlineStatus = "wake";
    } else {
      onlineStatus = "offline";
    }
  } else if (environmentId === messageEnvironmentId) {
    onlineStatus = "online";
  } else if (peerStatus === "reachable") {
    onlineStatus = "online";
  } else if (peerStatus === "unreachable") {
    onlineStatus = hasWakeCommand ? "wake" : "offline";
  } else if (peerStatus === "expired") {
    onlineStatus = "offline";
  } else {
    onlineStatus = "online";
  }

  const realLabel =
    (savedInCatalog ? local.label : undefined) ?? local?.label ?? rpc?.label ?? environmentId;
  const machine = local?.machine ?? rpc?.machine ?? "server";
  const os = local?.os ?? rpc?.os ?? null;
  const shortHref = shortEnvLink(code);
  const canonicalHref = active
    ? canonicalEnvLinkHref(environmentId)
    : unlinkedEnvLinkHref(code, environmentId);

  return {
    status: "resolved",
    code,
    shortHref,
    canonicalHref,
    environmentId,
    realLabel,
    isViewerLocal,
    role,
    onlineStatus,
    machine,
    os,
    active,
    savedInCatalog,
    hasWakeCommand,
  };
}

export interface CreateShortEnvLinksOptions {
  readonly viewerLocalEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvPresentationEntry>>;
  readonly peerLinksNamesAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<PeerLinkName> }, unknown>>;
  readonly peerLinksListAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<PeerLinkSummary> }, unknown>
  >;
  readonly lookup: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentCodeQuery;
  }) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentCodeResult, unknown>>;
}

const noEnvResult = Atom.make<EnvCodeResolution>({
  status: "not_found",
  code: "",
  shortHref: "",
});

export function createShortEnvLinks(options: CreateShortEnvLinksOptions) {
  interface CachedEnvResolution {
    readonly displayCode: string;
    readonly lookupCode?: string | undefined;
    readonly rpc?: Extract<EnvironmentCodeResult, { status: "resolved" }> | undefined;
  }

  const resolvedByIdCache = new Map<string, CachedEnvResolution>();
  const byIdCacheKey = (messageEnvironmentId: EnvironmentId, environmentId: EnvironmentId) =>
    `${messageEnvironmentId}\0${environmentId}`;

  function rememberResolution(
    messageEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
    displayCode: string,
    lookupCode?: string,
    rpc?: Extract<EnvironmentCodeResult, { status: "resolved" }>,
  ) {
    const key = byIdCacheKey(messageEnvironmentId, environmentId);
    const previous = resolvedByIdCache.get(key);
    const nextDisplayCode =
      previous !== undefined && previous.displayCode.length > displayCode.length
        ? previous.displayCode
        : displayCode;
    resolvedByIdCache.set(key, {
      displayCode: nextDisplayCode,
      lookupCode: lookupCode ?? previous?.lookupCode,
      rpc: rpc ?? previous?.rpc,
    });
  }

  function preferredCodeForId(
    messageEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
    candidates: readonly KnownEnvCandidate[],
  ): string {
    const cached = resolvedByIdCache.get(byIdCacheKey(messageEnvironmentId, environmentId));
    const full = envCode(environmentId);
    const otherFullCodes = candidates
      .filter((candidate) => candidate.environmentId !== environmentId)
      .map((candidate) => envCode(candidate.environmentId));
    const unique = uniqueEnvCode(full, otherFullCodes) ?? full;
    if (cached !== undefined && full.startsWith(cached.displayCode)) {
      return cached.displayCode.length >= unique.length ? cached.displayCode : unique;
    }
    return unique;
  }

  function gatherCandidates(
    get: Atom.AtomContext,
    messageEnvironmentId: EnvironmentId,
  ): readonly KnownEnvCandidate[] {
    const byId = new Map<EnvironmentId, KnownEnvCandidate>();
    const presentations = get(options.presentationsAtom);
    for (const [environmentId, presentation] of presentations) {
      byId.set(environmentId, {
        environmentId,
        label: presentation.entry.target.label,
        savedInCatalog: true,
        connected: presentation.connection.phase === "connected",
        os: presentation.serverConfig?.environment.platform.os ?? null,
        machine: presentation.serverConfig
          ? resolveEnvironmentMachineKind(presentation.serverConfig)
          : null,
        inPeerLinks: false,
        hasWakeCommand: false,
      });
    }

    let namesSucceeded = false;
    if (options.peerLinksNamesAtom !== undefined) {
      const namesResult = get(options.peerLinksNamesAtom(messageEnvironmentId));
      if (AsyncResult.isSuccess(namesResult)) {
        namesSucceeded = true;
        for (const link of namesResult.value.links) {
          const existing = byId.get(link.environmentId);
          byId.set(link.environmentId, {
            environmentId: link.environmentId,
            label: existing?.label || link.label || link.environmentId,
            savedInCatalog: existing?.savedInCatalog ?? false,
            connected: existing?.connected ?? false,
            os: existing?.os ?? null,
            machine: existing?.machine ?? null,
            inPeerLinks: true,
            peerStatus: existing?.peerStatus,
            hasWakeCommand: existing?.hasWakeCommand ?? false,
          });
        }
      }
    }

    if (options.peerLinksListAtom !== undefined) {
      const listResult = get(options.peerLinksListAtom(messageEnvironmentId));
      if (AsyncResult.isSuccess(listResult)) {
        for (const link of listResult.value.links) {
          const existing = byId.get(link.environmentId);
          // Ignore stale list entries for peers that live names no longer include and this client does not save.
          if (namesSucceeded && existing === undefined) continue;
          byId.set(link.environmentId, {
            environmentId: link.environmentId,
            label: existing?.savedInCatalog
              ? existing.label
              : link.label || existing?.label || link.environmentId,
            savedInCatalog: existing?.savedInCatalog ?? false,
            connected: existing?.connected ?? false,
            os: existing?.os ?? null,
            machine: existing?.machine ?? null,
            inPeerLinks: true,
            peerStatus: link.status,
            hasWakeCommand: link.hasWakeCommand === true || (existing?.hasWakeCommand ?? false),
          });
        }
      }
    }

    return [...byId.values()];
  }

  function resolveCode(
    get: Atom.AtomContext,
    messageEnvironmentId: EnvironmentId,
    rawCode: string,
  ): EnvCodeResolution {
    const code = rawCode.toLowerCase();
    const shortHref = shortEnvLink(code);
    const viewerLocalEnvironmentId = get(options.viewerLocalEnvironmentIdAtom);
    const candidates = gatherCandidates(get, messageEnvironmentId);
    const local = localEnvCode(candidates, code);
    if (local === "ambiguous") {
      return { status: "ambiguous", code, shortHref };
    }

    // Query the server when local state lacks the machine, lacks catalog metadata, or is an offline
    // saved machine that may have a host-side wake command configured.
    const needsRpc =
      local === undefined ||
      !local.savedInCatalog ||
      (!local.connected && local.environmentId !== messageEnvironmentId);
    let rpcResult: Extract<EnvironmentCodeResult, { status: "resolved" }> | undefined;
    let lookupCodeUsed: string | undefined;
    if (needsRpc) {
      const answer = get(options.lookup({ environmentId: messageEnvironmentId, input: { code } }));
      if (AsyncResult.isSuccess(answer)) {
        if (answer.value.status === "ambiguous") {
          if (local === undefined || !local.savedInCatalog) {
            return { status: "ambiguous", code, shortHref };
          }
          const fullCode = envCode(local.environmentId);
          const exactAnswer = get(
            options.lookup({ environmentId: messageEnvironmentId, input: { code: fullCode } }),
          );
          if (AsyncResult.isSuccess(exactAnswer) && exactAnswer.value.status === "resolved") {
            rpcResult = exactAnswer.value;
            lookupCodeUsed = fullCode;
          }
        } else if (answer.value.status === "resolved") {
          rpcResult = answer.value;
          lookupCodeUsed = code;
        }
      } else if (local === undefined && AsyncResult.isInitial(answer)) {
        return { status: "loading", code, shortHref };
      }
    }

    const matchedId = local?.environmentId ?? rpcResult?.environmentId;
    if (matchedId === undefined) {
      return { status: "not_found", code, shortHref };
    }

    rememberResolution(messageEnvironmentId, matchedId, code, lookupCodeUsed, rpcResult);

    return buildResolvedPresentation({
      code,
      environmentId: matchedId,
      messageEnvironmentId,
      viewerLocalEnvironmentId,
      local,
      rpc: rpcResult,
    });
  }

  function resolveById(
    get: Atom.AtomContext,
    messageEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
  ): EnvCodeResolution {
    const viewerLocalEnvironmentId = get(options.viewerLocalEnvironmentIdAtom);
    const candidates = gatherCandidates(get, messageEnvironmentId);
    const cached = resolvedByIdCache.get(byIdCacheKey(messageEnvironmentId, environmentId));
    const code = preferredCodeForId(messageEnvironmentId, environmentId, candidates);
    const local = candidates.find((candidate) => candidate.environmentId === environmentId);
    const needsRpc =
      local === undefined ||
      !local.savedInCatalog ||
      (!local.connected && environmentId !== messageEnvironmentId);

    let rpcResult: Extract<EnvironmentCodeResult, { status: "resolved" }> | undefined;
    if (needsRpc) {
      // Reuse the code already queried by `resolveCode` when available so synchronous reads hit
      // the warm lookup atom on first click instead of starting a cold 8-char query.
      const queryCode = cached?.lookupCode ?? envCode(environmentId);
      const answer = get(
        options.lookup({ environmentId: messageEnvironmentId, input: { code: queryCode } }),
      );
      if (AsyncResult.isSuccess(answer)) {
        if (answer.value.status === "resolved") {
          rpcResult = answer.value;
          rememberResolution(messageEnvironmentId, environmentId, code, queryCode, rpcResult);
        } else if (answer.value.status === "ambiguous" && queryCode.length < 8) {
          const fullCode = envCode(environmentId);
          const exactAnswer = get(
            options.lookup({ environmentId: messageEnvironmentId, input: { code: fullCode } }),
          );
          if (AsyncResult.isSuccess(exactAnswer) && exactAnswer.value.status === "resolved") {
            rpcResult = exactAnswer.value;
            rememberResolution(messageEnvironmentId, environmentId, code, fullCode, rpcResult);
          }
        }
      } else if (cached?.rpc !== undefined) {
        rpcResult = cached.rpc;
      } else if (local === undefined && AsyncResult.isInitial(answer)) {
        return { status: "loading", code, shortHref: shortEnvLink(code) };
      }
    }

    if (local === undefined && rpcResult === undefined) {
      return { status: "not_found", code, shortHref: shortEnvLink(code) };
    }
    return buildResolvedPresentation({
      code,
      environmentId,
      messageEnvironmentId,
      viewerLocalEnvironmentId,
      local,
      rpc: rpcResult,
    });
  }

  const targetFamily = Atom.family((key: string) => {
    const { messageEnvironmentId, code } = JSON.parse(key) as {
      messageEnvironmentId: EnvironmentId;
      code: string;
    };
    return Atom.make((get) => resolveCode(get, messageEnvironmentId, code));
  });

  const byIdFamily = Atom.family((key: string) => {
    const { messageEnvironmentId, environmentId } = JSON.parse(key) as {
      messageEnvironmentId: EnvironmentId;
      environmentId: EnvironmentId;
    };
    return Atom.make((get) => resolveById(get, messageEnvironmentId, environmentId));
  });

  const target = (
    messageEnvironmentId: EnvironmentId,
    link: ShortEnvLink | undefined,
  ): Atom.Atom<EnvCodeResolution> => {
    if (!link) return noEnvResult;
    return targetFamily(JSON.stringify({ messageEnvironmentId, code: link.code }));
  };

  const byEnvironmentId = (
    messageEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId | undefined,
  ): Atom.Atom<EnvCodeResolution> => {
    if (!environmentId) return noEnvResult;
    return byIdFamily(JSON.stringify({ messageEnvironmentId, environmentId }));
  };

  const markdownFamily = Atom.family((key: string) => {
    const [messageEnvironmentId, codes, includeMachineNameOnLocal] = JSON.parse(key) as [
      EnvironmentId,
      string[],
      boolean,
    ];
    const targets = codes.map((code) => [code, target(messageEnvironmentId, { code })] as const);
    return Atom.make((get) => {
      const answers = new Map(targets.map(([code, atom]) => [code, get(atom)]));
      return (text: string, resolve: M) =>
        expandShortEnvLinks(
          text,
          (link, writtenLabel) => {
            const resolution = answers.get(link.code);
            if (!resolution) return "loading";
            if (resolution.status === "resolved") {
              const label = formatEnvChipDisplayLabel(
                resolution,
                { includeMachineNameOnLocal, writtenLabel },
                resolve,
              );
              return resolution.active
                ? { kind: "environment", environmentId: resolution.environmentId, label }
                : {
                    kind: "unlinked",
                    code: resolution.code,
                    environmentId: resolution.environmentId,
                    label,
                  };
            }
            return resolution.status;
          },
          resolve,
        );
    });
  });

  const plainTextFamily = Atom.family((key: string) => {
    const [messageEnvironmentId, shortCodes, envIds] = JSON.parse(key) as [
      EnvironmentId,
      string[],
      EnvironmentId[],
    ];
    const shortTargets = shortCodes.map(
      (code) => [code, target(messageEnvironmentId, { code })] as const,
    );
    const idTargets = envIds.map(
      (environmentId) =>
        [environmentId, byEnvironmentId(messageEnvironmentId, environmentId)] as const,
    );
    return Atom.make((get) => {
      const shortAnswers = new Map(shortTargets.map(([code, atom]) => [code, get(atom)]));
      const idAnswers = new Map(idTargets.map(([id, atom]) => [id, get(atom)]));
      return (text: string, resolve: M) =>
        replaceEnvLinks(
          text,
          (canonical, label) => {
            const writtenLabel = label === undefined ? undefined : threadLinkLabelText(label);
            const resolution =
              canonical.kind === "environment"
                ? idAnswers.get(canonical.environmentId)
                : shortAnswers.get(canonical.code);
            if (!resolution) return writtenLabel?.trim() || undefined;
            return formatEnvChipDisplayLabel(resolution, { writtenLabel }, resolve);
          },
          (short, label) => {
            const writtenLabel = label === undefined ? undefined : threadLinkLabelText(label);
            const resolution = shortAnswers.get(short.code);
            if (!resolution) return writtenLabel?.trim() || `env/${short.code}`;
            return formatEnvChipDisplayLabel(resolution, { writtenLabel }, resolve);
          },
        );
    });
  });

  const unchanged = Atom.make(() => (text: string, _resolve: M) => text);

  return {
    read: async (
      registry: AtomRegistry.AtomRegistry,
      messageEnvironmentId: EnvironmentId,
      link: ShortEnvLink,
    ): Promise<EnvCodeResolution> => {
      const atom = Atom.make((get) => {
        const result = resolveCode(get, messageEnvironmentId, link.code);
        return result.status === "loading"
          ? AsyncResult.initial<EnvCodeResolution>()
          : AsyncResult.success(result);
      });
      const answer = await executeAtomQuery(registry, atom);
      return answer._tag === "Success"
        ? answer.value
        : { status: "not_found", code: link.code, shortHref: shortEnvLink(link.code) };
    },
    readByEnvironmentId: async (
      registry: AtomRegistry.AtomRegistry,
      messageEnvironmentId: EnvironmentId,
      environmentId: EnvironmentId,
    ): Promise<EnvCodeResolution> => {
      const atom = Atom.make((get) => {
        const result = resolveById(get, messageEnvironmentId, environmentId);
        return result.status === "loading"
          ? AsyncResult.initial<EnvCodeResolution>()
          : AsyncResult.success(result);
      });
      const answer = await executeAtomQuery(registry, atom);
      if (answer._tag === "Success") return answer.value;
      const fallbackCode = envCode(environmentId).slice(0, 6);
      return { status: "not_found", code: fallbackCode, shortHref: shortEnvLink(fallbackCode) };
    },
    target,
    byEnvironmentId,
    tool: (item: OrchestrationV2TurnItem | undefined, messageEnvironmentId: EnvironmentId) => {
      const link = toolEnvLink(item);
      if (!item || !link) return noEnvResult;
      return target(messageEnvironmentId, link);
    },
    markdown: (
      text: string,
      messageEnvironmentId: EnvironmentId,
      isStreaming = false,
      labelOptions?: Pick<EnvChipLabelOptions, "includeMachineNameOnLocal">,
    ) => {
      if (!text.includes("t3://env/")) return unchanged;
      const codes = new Set<string>();
      replaceEnvLinks(
        text,
        () => undefined,
        (link, _label, bareEnd) => {
          if (!(isStreaming && bareEnd && link.code.length < 8)) codes.add(link.code);
          return undefined;
        },
      );
      if (codes.size === 0) return unchanged;
      const sorted = [...codes].sort();
      return markdownFamily(
        JSON.stringify([
          messageEnvironmentId,
          sorted,
          labelOptions?.includeMachineNameOnLocal === true,
        ]),
      );
    },
    plainText: (text: string, messageEnvironmentId: EnvironmentId) => {
      if (!hasEnvLinks(text)) return unchanged;
      const shortCodes = new Set<string>();
      const envIds = new Set<EnvironmentId>();
      replaceEnvLinks(
        text,
        (canonical) => {
          if (canonical.kind === "environment") envIds.add(canonical.environmentId);
          else shortCodes.add(canonical.code);
          return undefined;
        },
        (short) => {
          shortCodes.add(short.code);
          return undefined;
        },
      );
      if (shortCodes.size === 0 && envIds.size === 0) return unchanged;
      return plainTextFamily(
        JSON.stringify([messageEnvironmentId, [...shortCodes].sort(), [...envIds].sort()]),
      );
    },
  };
}
