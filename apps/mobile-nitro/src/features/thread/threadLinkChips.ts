import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvCodeResolution } from "@t3tools/client-runtime/state/env-links";
import { createThreadLinksAtom } from "@t3tools/client-runtime/state/thread-links";
import { hasEnvLinks, parseEnvLinkHref } from "@t3tools/shared/envLinks";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import {
  orchestrationEnvironment,
  shortEnvLinks,
  shortThreadLinks,
} from "../../state/orchestration.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { markdownLinkUrls } from "../markdown/markdownDocument.ts";
import type { MarkdownStyleVariant } from "../markdown/markdownStyle.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  ENV_CHIP_ACCENT,
  ENV_CHIP_OFFLINE_ACCENT,
  ENV_CHIP_UNLINKED_ACCENT,
  ENV_CHIP_WAKE_ACCENT,
  FALLBACK_THREAD_TITLE,
  liveThreadLinkMarkdown,
  messageChipColor,
  messageTextColor,
  THREAD_CHIP_ACCENT,
  threadLinkEntries,
  threadLinkKey,
  type ThreadLinkTitle,
} from "./threadLinkChips.logic.ts";

export { hasT3Links } from "@t3tools/shared/envLinks";
export { hasThreadLinks } from "@t3tools/shared/threadLinks";

const decodeThreadKey = Schema.decodeUnknownSync(Schema.Tuple([EnvironmentId, ThreadId]));
const decodeTitlesKey = Schema.decodeUnknownSync(Schema.Array(Schema.String));

// A thread this app has not listed (omitted, archived) needs only a metadata lookup.
const threadTitleAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = decodeThreadKey(JSON.parse(key));
  return Atom.make((get): ThreadLinkTitle | null => {
    const shell = get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
    if (shell !== null) return shell.title;
    const titles = get(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId,
        input: { threadIds: [threadId] },
      }),
    );
    return AsyncResult.isSuccess(titles)
      ? (titles.value[threadId]?.title ?? (titles.waiting ? FALLBACK_THREAD_TITLE : null))
      : FALLBACK_THREAD_TITLE;
  }).pipe(Atom.withLabel(`nitro:thread-link-title:${key}`));
});

/** The titles of one message's linked threads; its key is the message's environment, then theirs. */
const threadLinkTitlesAtom = Atom.family((key: string) => {
  const [environment = "", ...refKeys] = decodeTitlesKey(JSON.parse(key));
  const environmentId = EnvironmentId.make(environment);
  const refs = refKeys.map((refKey) => ({
    refKey,
    environmentId: decodeThreadKey(JSON.parse(refKey))[0],
  }));
  return Atom.make((get) => {
    const titles = new Map<string, ThreadLinkTitle>();
    for (const ref of refs) {
      const title = get(threadTitleAtom(ref.refKey));
      if (typeof title !== "string" && ref.environmentId !== environmentId) {
        // Read only for a thread on another machine that has no title here: the machines the
        // message's environment links to, whose threads it can still open.
        const machine = offersLinkedEnvironments(
          get(serverEnvironment.configValueAtom(environmentId)),
        )
          ? AsyncResult.getOrElse(
              get(peerLinkEnvironment.names({ environmentId, input: {} })),
              () => null,
            )?.links.find((link) => link.environmentId === ref.environmentId)?.label
          : undefined;
        if (machine !== undefined) {
          titles.set(ref.refKey, { machine });
          continue;
        }
      }
      if (title !== null) titles.set(ref.refKey, title);
    }
    return titles;
  }).pipe(Atom.withLabel(`nitro:thread-link-titles:${key}`));
});

const EMPTY_ENV_RESOLUTIONS: ReadonlyMap<string, EnvCodeResolution> = new Map();
const EMPTY_ENV_RESOLUTIONS_ATOM = Atom.make<ReadonlyMap<string, EnvCodeResolution>>(
  EMPTY_ENV_RESOLUTIONS,
).pipe(Atom.withLabel("nitro:env-link-resolutions:empty"));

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
  }).pipe(Atom.withLabel(`nitro:env-link-resolutions:${key}`));
});

/**
 * A message's markdown with its thread links as apps/mobile's chips: each written with its
 * thread's live title, plus their `linksJson` entries. It subscribes to those titles, so call it
 * only from a component mounted for text that `hasThreadLinks`.
 */
export function useThreadLinkChips(
  raw: string,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  variant?: MarkdownStyleVariant,
  isStreaming = false,
): { readonly text: string; readonly linksJson: string } {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const expandEnv = useAtomValue(shortEnvLinks.markdown(raw, environmentId, isStreaming));
  const withEnv = expandEnv(raw, m);
  const expand = useAtomValue(
    shortThreadLinks.markdown(withEnv, { environmentId, threadId }, isStreaming),
  );
  const text = expand(withEnv, m);
  const parsed = useAtomValue(useMemo(() => createThreadLinksAtom(text), [text]));
  const key = useMemo(
    () =>
      JSON.stringify([
        environmentId,
        ...(parsed ? threadLinkRefs(parsed, environmentId).map(threadLinkKey) : []),
      ]),
    [parsed, environmentId],
  );
  const titles = useAtomValue(threadLinkTitlesAtom(key));
  const envKey = useMemo(() => {
    if (!hasEnvLinks(text)) return null;
    const hrefs = new Set<string>();
    for (const url of markdownLinkUrls(text)) {
      const normalized = normalizeMarkdownLinkDestination(url);
      if (parseEnvLinkHref(normalized) !== null) hrefs.add(normalized);
    }
    return hrefs.size === 0 ? null : JSON.stringify([environmentId, ...[...hrefs].sort()]);
  }, [text, environmentId]);
  const envResolutions = useAtomValue(
    envKey === null ? EMPTY_ENV_RESOLUTIONS_ATOM : envLinkResolutionsAtom(envKey),
  );
  const { regular, medium } = typography.nativeUiFonts;
  return useMemo(() => {
    const live = parsed ? liveThreadLinkMarkdown(parsed, environmentId, titles, m) : text;
    const textColor = messageTextColor(theme, variant);
    const entries = threadLinkEntries(
      live,
      {
        color: messageChipColor(theme, THREAD_CHIP_ACCENT, textColor),
        envColor: messageChipColor(theme, ENV_CHIP_ACCENT, textColor),
        wakeEnvColor: messageChipColor(theme, ENV_CHIP_WAKE_ACCENT, textColor),
        offlineEnvColor: messageChipColor(theme, ENV_CHIP_OFFLINE_ACCENT, textColor),
        unlinkedEnvColor: messageChipColor(theme, ENV_CHIP_UNLINKED_ACCENT, textColor),
        fontFamily: medium === regular ? "" : medium,
      },
      envResolutions,
    );
    return { text: live, linksJson: entries.length === 0 ? "" : JSON.stringify(entries) };
  }, [parsed, text, environmentId, titles, envResolutions, m, theme, variant, regular, medium]);
}
