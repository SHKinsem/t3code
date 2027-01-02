import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  formatEnvChipDisplayLabel,
  type EnvCodeResolution,
} from "@t3tools/client-runtime/state/env-links";
import { envCode, shortEnvLink } from "@t3tools/shared/envShortId";
import { mSource, msg } from "gt-react-native";
import {
  composerChipSizeSuffix,
  contextChipIcon,
  contextChipPresentation,
  contextRecordFileName,
  type ContextChipIcon,
  type ContextChipIconRef,
  UNAVAILABLE_CONTEXT_CHIP_PRESENTATION,
} from "./composerChipPresentation";
import type { MessageResolver } from "../i18n/messages";
import {
  formatComposerModelMention,
  modelMentionLinkPattern,
} from "@t3tools/client-runtime/composer-model-mentions";
import type {
  SelectableMarkdownModel,
  SelectableMarkdownSkill,
} from "../native/SelectableMarkdownText.types";
import {
  formatComposerContextHref,
  parseComposerContextHref,
} from "@t3tools/shared/composerContextReferences";
import { parseEnvLinkHref } from "@t3tools/shared/envLinks";
import {
  hasThreadLinks,
  parseMarkdownThreadLink,
  parseThreadLinkHref,
} from "@t3tools/shared/threadLinks";
import {
  INLINE_CODE_FILE_LINK_REGEX,
  normalizeMarkdownLinkDestination,
} from "@t3tools/shared/markdownLinks";

const ENV_CHIP_ONLINE_ACCENT = "#3f9a4f";
const ENV_CHIP_WAKE_ACCENT = "#b87501";
const ENV_CHIP_OFFLINE_ACCENT = "#7f8793";

function envMachineChipIcon(machine: EnvironmentMachineKind | undefined): ContextChipIcon {
  switch (machine) {
    case "cloud":
      return "cloud";
    case "laptop":
      return "laptop";
    case "desktop":
    case "mac-studio":
      return "monitor";
    case "linux":
      return "terminal";
    case "mac-mini":
    case "server":
    default:
      return "server";
  }
}

export function enrichedContextLinkPresentation(
  href: string,
  records?: ReadonlyArray<ComposerContextRecord>,
  resolve?: MessageResolver,
  locale?: string,
): { accent?: string; icon: ContextChipIconRef; label?: string } | undefined {
  const reference = parseComposerContextHref(href);
  if (!reference) return undefined;
  const record = records?.find((candidate) => candidate.contextId === reference.contextId);
  // A saved key is named by the message's text, not by a context record.
  const presentation =
    records && !record && reference.kind !== "secret"
      ? UNAVAILABLE_CONTEXT_CHIP_PRESENTATION
      : contextChipPresentation(reference.kind, record);
  const size = composerChipSizeSuffix(record, resolve, locale);
  return {
    ...(presentation.accent ? { accent: presentation.accent } : {}),
    icon: contextChipIcon(presentation, contextRecordFileName(record)),
    ...(record && size ? { label: `${record.label} · ${size}` } : {}),
  };
}

export function formatMobileEnvContextMenu(
  href: string,
  resolution: EnvCodeResolution,
  resolve: MessageResolver = mSource,
): {
  readonly title: string;
  readonly copyHref: string;
  readonly actions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
} | null {
  const normalized = normalizeMarkdownLinkDestination(href);
  const envLink = parseEnvLinkHref(normalized);
  if (envLink === null) return null;
  const fallbackCode =
    envLink.kind === "environment" ? envCode(envLink.environmentId).slice(0, 6) : envLink.code;
  return {
    title: formatEnvChipDisplayLabel(resolution, {}, resolve),
    copyHref: resolution.shortHref || shortEnvLink(fallbackCode),
    actions: [
      { id: "open-environment", title: resolve(msg("Environment details")) },
      { id: "copy-env-link", title: resolve(msg("Copy link")) },
    ],
  };
}

export function enrichedThreadLinkPresentation(
  href: string,
  resolveEnv?: (href: string) => EnvCodeResolution | undefined,
): { accent?: string; icon: ContextChipIconRef } | undefined {
  const normalized = normalizeMarkdownLinkDestination(href);
  const envLink = parseEnvLinkHref(normalized);
  if (envLink !== null) {
    const resolution = resolveEnv?.(href) ?? resolveEnv?.(normalized);
    if (resolution !== undefined) {
      if (resolution.status !== "resolved") {
        return {
          accent: ENV_CHIP_OFFLINE_ACCENT,
          icon: { kind: "chip", name: "circle-dashed" },
        };
      }
      if (!resolution.active) {
        return {
          accent: ENV_CHIP_OFFLINE_ACCENT,
          icon: { kind: "chip", name: "server-off" },
        };
      }
      const accent =
        resolution.onlineStatus === "online"
          ? ENV_CHIP_ONLINE_ACCENT
          : resolution.onlineStatus === "wake"
            ? ENV_CHIP_WAKE_ACCENT
            : ENV_CHIP_OFFLINE_ACCENT;
      return {
        accent,
        icon: { kind: "chip", name: envMachineChipIcon(resolution.machine) },
      };
    }
    const presentation =
      envLink.kind === "environment"
        ? contextChipPresentation("environment")
        : { accent: ENV_CHIP_OFFLINE_ACCENT, icon: "circle-dashed" as const };
    return {
      ...(presentation.accent ? { accent: presentation.accent } : {}),
      icon: contextChipIcon(presentation, ""),
    };
  }
  if (!parseMarkdownThreadLink(normalized)) return undefined;
  const presentation = contextChipPresentation("thread");
  return {
    ...(presentation.accent ? { accent: presentation.accent } : {}),
    icon: contextChipIcon(presentation, ""),
  };
}

export interface ThreadChipTarget {
  readonly href: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly link: boolean;
}

export function threadChipTargets(
  environmentId: EnvironmentId,
  markdown: string,
  records?: ReadonlyArray<ComposerContextRecord>,
): ReadonlyArray<ThreadChipTarget> {
  const targets = new Map<string, ThreadChipTarget>();
  if (hasThreadLinks(markdown)) {
    for (const [, href = ""] of markdown.matchAll(/\]\(<?(t3-thread:\/\/v[12]\/[^\s>)]+)>?\)/g)) {
      const link = parseThreadLinkHref(href);
      if (link) {
        targets.set(href, {
          href,
          environmentId: link.environmentId ?? environmentId,
          threadId: link.threadId,
          link: true,
        });
      }
    }
  }
  for (const record of records ?? []) {
    if (record.kind !== "thread" || !("threadId" in record)) continue;
    const href = formatComposerContextHref("thread", record.contextId);
    targets.set(href, {
      href,
      environmentId: record.environmentId,
      threadId: record.threadId,
      link: false,
    });
  }
  return [...targets.values()];
}

export function enrichedLinkVariantPattern(url: string) {
  return `^${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

export const ENRICHED_INLINE_FILE_LINK_REGEX = INLINE_CODE_FILE_LINK_REGEX;

export function enrichedSkillLinkRegex(skills?: ReadonlyArray<SelectableMarkdownSkill>) {
  const names = [...new Set(skills?.map((skill) => skill.name) ?? [])].filter(Boolean);
  if (names.length === 0) return null;
  names.sort((a, b) => b.length - a.length);
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(
    `(?<![A-Za-z0-9_-])(?<!\\p{Sc})\\p{Sc}(?:${alternatives.join("|")})(?![A-Za-z0-9_-])`,
    "u",
  );
}

export function enrichedSkillReference(
  url: string,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
) {
  const match = /^\p{Sc}(.+)$/u.exec(url);
  return match ? skills?.find((skill) => skill.name === match[1]) : undefined;
}

export function enrichedSkillInstructionsPath(skill: SelectableMarkdownSkill) {
  return skill.path && !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path) ? skill.path : undefined;
}

export function buildEnrichedModelReferences(
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string | undefined;
    readonly iconUrl?: string | undefined;
    readonly models: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly subProvider?: string | undefined;
    }>;
  }>,
  sources?: ReadonlySet<string>,
): ReadonlyArray<SelectableMarkdownModel> {
  return providers.flatMap((provider) =>
    provider.models
      .filter(
        (model) =>
          !sources || sources.has(formatComposerModelMention(provider.instanceId, model.slug)),
      )
      .map((model) => {
        const qualifier = model.subProvider?.trim();
        const label = qualifier
          ? model.name
              .replace(
                new RegExp(
                  `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
                  "iu",
                ),
                "",
              )
              .trim() || model.name
          : model.name;
        return {
          source: formatComposerModelMention(provider.instanceId, model.slug),
          label,
          providerLabel: qualifier || provider.displayName || provider.instanceId,
          driver: provider.driver,
          iconUrl: provider.iconUrl,
        };
      }),
  );
}

export function enrichedModelLinkRegex(models?: ReadonlyArray<SelectableMarkdownModel>) {
  if (!models?.length) return null;
  return new RegExp(modelMentionLinkPattern(models.map((model) => model.source)), "u");
}

export function enrichedModelReference(
  source: string,
  models?: ReadonlyArray<SelectableMarkdownModel>,
) {
  return models?.find((model) => model.source === source);
}

export function enrichedModelDetails(model: SelectableMarkdownModel) {
  return `${model.providerLabel}\n${model.source}`;
}

export function enrichedTextLinkRegex(
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
  models?: ReadonlyArray<SelectableMarkdownModel>,
) {
  const patterns = [enrichedSkillLinkRegex(skills), enrichedModelLinkRegex(models)]
    .filter((pattern) => pattern !== null)
    .map((pattern) => `(?:${pattern.source})`);
  return patterns.length ? new RegExp(patterns.join("|"), "u") : null;
}
