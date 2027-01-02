import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createThreadLinksAtom } from "@t3tools/client-runtime/state/thread-links";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  formatEnvChipDisplayLabel,
  formatEnvChipTooltip,
  type EnvCodeResolution,
} from "@t3tools/client-runtime/state/env-links";
import { hasEnvLinks, parseEnvLinkHref } from "@t3tools/shared/envLinks";
import { envCode, shortEnvLink } from "@t3tools/shared/envShortId";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import { relabelThreadLinks } from "@t3tools/shared/threadLinksCopy";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { Alert } from "react-native";

import type { MessageResolver } from "../../i18n/messages";
import { formatMobileEnvContextMenu } from "../../lib/enrichedLinkPresentation";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  orchestrationEnvironment,
  shortEnvLinks,
  shortThreadLinks,
} from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentThreadShells } from "../../state/threads";

/** Stands for the localized fallback title, resolved where the link renders. */
const FALLBACK_THREAD_TITLE = Symbol("fallback-thread-title");
type ThreadLinkTitle = string | typeof FALLBACK_THREAD_TITLE;

const EMPTY_THREAD_LINK_TITLES_ATOM = Atom.make<ReadonlyMap<string, ThreadLinkTitle>>(
  new Map(),
).pipe(Atom.withLabel("mobile-thread-link-titles:empty"));

const decodeThreadKey = Schema.decodeUnknownSync(Schema.Tuple([EnvironmentId, ThreadId]));
const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);

// Omitted and archived targets need only a metadata lookup, not their conversation history.
const threadTitleAtom = Atom.family((key: string) => {
  const ref = scopeThreadRef(...decodeThreadKey(JSON.parse(key)));
  return Atom.make((get): ThreadLinkTitle | null => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    if (shell !== null) return shell.title;
    const titles = get(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId: ref.environmentId,
        input: { threadIds: [ref.threadId] },
      }),
    );
    return AsyncResult.isSuccess(titles)
      ? (titles.value[ref.threadId]?.title ?? (titles.waiting ? FALLBACK_THREAD_TITLE : null))
      : FALLBACK_THREAD_TITLE;
  }).pipe(Atom.withLabel(`mobile-thread-title:${key}`));
});

const decodeThreadKeys = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const threadLinkTitlesAtom = Atom.family((key: string) => {
  const refKeys = decodeThreadKeys(JSON.parse(key));
  return Atom.make((get) => {
    const titles = new Map<string, ThreadLinkTitle>();
    for (const refKey of refKeys) {
      const title = get(threadTitleAtom(refKey));
      if (title !== null) titles.set(refKey, title);
    }
    return titles;
  }).pipe(Atom.withLabel(`mobile-thread-link-titles:${key}`));
});

const EMPTY_ENV_RESOLUTIONS: ReadonlyMap<string, EnvCodeResolution> = new Map();
const EMPTY_ENV_RESOLUTIONS_ATOM = Atom.make<ReadonlyMap<string, EnvCodeResolution>>(
  EMPTY_ENV_RESOLUTIONS,
).pipe(Atom.withLabel("mobile-env-link-resolutions:empty"));

const envLinkResolutionsAtom = Atom.family((key: string) => {
  const [environmentId, ...hrefs] = JSON.parse(key) as [EnvironmentId, ...string[]];
  return Atom.make((get) => {
    const map = new Map<string, EnvCodeResolution>();
    for (const href of hrefs) {
      const link = parseEnvLinkHref(href);
      if (link === null) continue;
      const resolution = get(
        link.kind === "environment"
          ? shortEnvLinks.byEnvironmentId(environmentId, link.environmentId)
          : shortEnvLinks.target(environmentId, { code: link.code }),
      );
      map.set(href, resolution);
    }
    return map;
  }).pipe(Atom.withLabel(`mobile-env-link-resolutions:${key}`));
});

function extractEnvLinkResolutionsKey(
  environmentId: EnvironmentId,
  markdown: string,
): string | null {
  if (!hasEnvLinks(markdown)) return null;
  const hrefs = new Set<string>();
  for (const match of markdown.matchAll(/\]\(<?(t3-env:\/\/[^\s>)]+)>?\)/g)) {
    const href = match[1];
    if (href) hrefs.add(href);
  }
  for (const match of markdown.matchAll(/<(t3-env:\/\/[^\s>]+)>/g)) {
    const href = match[1];
    if (href) hrefs.add(href);
  }
  if (hrefs.size === 0) return null;
  return JSON.stringify([environmentId, ...[...hrefs].sort()]);
}

export function useEnvLinkResolutions(
  environmentId: EnvironmentId,
  markdown: string,
): ReadonlyMap<string, EnvCodeResolution> {
  const key = useMemo(
    () => extractEnvLinkResolutionsKey(environmentId, markdown),
    [environmentId, markdown],
  );
  return useAtomValue(key === null ? EMPTY_ENV_RESOLUTIONS_ATOM : envLinkResolutionsAtom(key));
}

export function resolveMobileEnvLink(
  href: string,
  sourceEnvironmentId: EnvironmentId,
): {
  readonly link: NonNullable<ReturnType<typeof parseEnvLinkHref>>;
  readonly resolution: EnvCodeResolution;
  readonly shortHref: string;
} | null {
  const normalized = normalizeMarkdownLinkDestination(href);
  const envLink = parseEnvLinkHref(normalized);
  if (envLink === null) return null;
  const resolution = appAtomRegistry.get(
    envLink.kind === "environment"
      ? shortEnvLinks.byEnvironmentId(sourceEnvironmentId, envLink.environmentId)
      : shortEnvLinks.target(sourceEnvironmentId, { code: envLink.code }),
  );
  const fallbackCode =
    envLink.kind === "environment" ? envCode(envLink.environmentId).slice(0, 6) : envLink.code;
  return {
    link: envLink,
    resolution,
    shortHref: resolution.shortHref || shortEnvLink(fallbackCode),
  };
}

export function mobileEnvContextMenu(
  href: string,
  sourceEnvironmentId: EnvironmentId,
  resolve: MessageResolver,
): {
  readonly title: string;
  readonly actions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
} | null {
  const resolved = resolveMobileEnvLink(href, sourceEnvironmentId);
  if (resolved === null) return null;
  const menu = formatMobileEnvContextMenu(href, resolved.resolution, resolve);
  return menu === null ? null : { title: menu.title, actions: menu.actions };
}

export function handleMobileEnvLinkPress(
  href: string,
  sourceEnvironmentId: EnvironmentId,
  navigateToEnvironment: (environmentId: EnvironmentId) => void,
  resolve: MessageResolver,
): boolean {
  const resolved = resolveMobileEnvLink(href, sourceEnvironmentId);
  if (resolved === null) return false;
  const { link: envLink, resolution } = resolved;
  if (
    envLink.kind === "environment" &&
    resolution.status === "resolved" &&
    resolution.savedInCatalog
  ) {
    navigateToEnvironment(envLink.environmentId);
    return true;
  }
  const title = formatEnvChipDisplayLabel(resolution, {}, resolve);
  Alert.alert(title, formatEnvChipTooltip(resolution, resolve));
  return true;
}

export function useLiveThreadLinkLabels(
  text: string,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  isStreaming = false,
): string {
  const resolve = useMessages();
  const gt = useGT();
  const expandEnv = useAtomValue(shortEnvLinks.markdown(text, environmentId, isStreaming));
  const withEnv = expandEnv(text, resolve);
  const expand = useAtomValue(
    shortThreadLinks.markdown(withEnv, { environmentId, threadId }, isStreaming),
  );
  const markdown = expand(withEnv, resolve);
  const parsed = useAtomValue(useMemo(() => createThreadLinksAtom(markdown), [markdown]));
  const refs = parsed ? threadLinkRefs(parsed, environmentId) : [];
  const linked = useLinkedEnvironments(
    refs.length ? environmentId : null,
    refs.map((ref) => ref.environmentId),
  );
  const titles = useAtomValue(
    refs.length
      ? threadLinkTitlesAtom(JSON.stringify(refs.map(threadKey)))
      : EMPTY_THREAD_LINK_TITLES_ATOM,
  );
  if (!parsed) return markdown;
  return relabelThreadLinks(
    parsed,
    environmentId,
    (ref, label) => {
      const title = titles.get(threadKey(ref));
      if (typeof title === "string") return title;
      // A thread only the message's environment can reach keeps its written name.
      const machine = linked.get(ref.environmentId);
      if (machine !== undefined) {
        return label?.trim() || gt`Thread on ${{ label: machine }}`;
      }
      return (
        title &&
        (label?.trim() || resolve(msg({ context: "fallback title of a linked thread" })`Thread`))
      );
    },
    resolve,
  );
}
