import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { msg, type Msg } from "gt-i18n";

export type WhatsNewCopy = string | Msg;

export type WhatsNewSettingsWebPath =
  | "/settings/general"
  | "/settings/threads"
  | "/settings/coordinator"
  | "/settings/about";

export type WhatsNewMobileRoute =
  | "SettingsProjectGrouping"
  | "SettingsThreads"
  | "SettingsCoordinator"
  | "SettingsAbout";

export type WhatsNewNitroRoute =
  | { readonly name: "General" }
  | {
      readonly name: "ServerSettings";
      readonly params: { readonly page: "threads" | "coordinator" };
    }
  | { readonly name: "About" };

export interface WhatsNewDestination {
  readonly kind: "settings";
  readonly webPath: WhatsNewSettingsWebPath;
  readonly mobileRoute: WhatsNewMobileRoute;
  readonly nitroRoute: WhatsNewNitroRoute;
}

export interface WhatsNewAction {
  readonly destination: WhatsNewDestination;
  /** Stable `data-whats-new-target` DOM anchor used by Web/Desktop static spotlight. */
  readonly spotlightAnchor?: string;
  readonly coachmarkTitle: WhatsNewCopy;
  readonly coachmarkBody: WhatsNewCopy;
  /** Shown as a non-blocking toast when the spotlight anchor is unavailable or collapsed. */
  readonly fallbackHint: WhatsNewCopy;
}

export interface WhatsNewHighlight {
  readonly id: string;
  readonly title: WhatsNewCopy;
  readonly description: WhatsNewCopy;
  readonly action?: WhatsNewAction;
}

export interface WhatsNewRelease {
  /** Canonical Mod release tag (e.g. `"mod-v0.1.28"`). */
  readonly version: string;
  /** ISO calendar date (`YYYY-MM-DD`) of the release. */
  readonly date: string;
  /** Maintenance-only releases advance the watermark silently without interrupting the user. */
  readonly silent?: boolean;
  readonly items: ReadonlyArray<WhatsNewHighlight>;
}

export interface WhatsNewDecision {
  readonly action: "none" | "silent-advance" | "show";
  readonly mode: "fresh" | "upgrade" | null;
  readonly targetVersion: string | null;
  readonly previousVersion: string | null;
  readonly releases: ReadonlyArray<WhatsNewRelease>;
  readonly skippedSilentCount: number;
}

export const whatsNewCopy = {
  title: msg("What's New"),
  aboutDescription: msg("Review recent T3 Code Mod highlights and jump directly to new controls."),
  viewHighlights: msg("View highlights"),
  showMe: msg("Show me"),
  gotIt: msg("Got it"),
  closeDialog: msg("Close release highlights"),
  closeSpotlight: msg("Close highlight guide"),
  spotlightAriaLabel: msg("Feature highlight guide"),
  spotlightDismissHint: msg("Press Esc or click outside to dismiss"),
  freshSubtitle: msg("Highlights from this release. Earlier versions stay out of your way."),
  historySubtitle: msg("Recent T3 Code Mod highlights and direct shortcuts to key controls."),
  defaultFallbackHint: msg(
    "Opened the target page. The highlighted control is not currently visible in this view.",
  ),
} as const;

export const whatsNewFreshTitle = (version: string) => msg`Welcome to T3 Code Mod · ${{ version }}`;

export const whatsNewUpgradeSubtitle = (previous: string, current: string) =>
  msg`Upgraded from ${{ previous }} to ${{ current }}.`;

export const whatsNewUpgradeSubtitleWithSilent = (previous: string, current: string) =>
  msg`Upgraded from ${{ previous }} to ${{ current }}. Maintenance-only releases were skipped silently.`;

export const whatsNewWatermarkNotice = (version: string) =>
  msg`Dismissing marks updates through ${{ version }} as read.`;

/**
 * Single-source release catalog for T3 Code Mod.
 * When cutting a `mod-v0.1.x` release with user-visible changes, prepend an entry with 2-4
 * concise highlights (and optional `data-whats-new-target` spotlight anchors). For internal-only
 * fixes, prepend `{ version: "mod-v0.1.x", date: "YYYY-MM-DD", silent: true, items: [] }`.
 */
export const MOD_WHATS_NEW_RELEASES: ReadonlyArray<WhatsNewRelease> = [
  {
    version: "mod-v0.1.29",
    date: "2027-01-02",
    items: [
      {
        id: "mod-0-1-29-coordinator-settings-auto-pace",
        title: msg("Unified Coordinator settings, Auto Pace & model tiers"),
        description: msg(
          "Manage Coordinator defaults, Auto Pace quota throttling, dispatch profiles, and model tier fallbacks from one dedicated Settings page.",
        ),
        action: {
          destination: {
            kind: "settings",
            webPath: "/settings/coordinator",
            mobileRoute: "SettingsCoordinator",
            nitroRoute: { name: "ServerSettings", params: { page: "coordinator" } },
          },
          spotlightAnchor: "coordinator-profile-selector",
          coachmarkTitle: msg("Unified Coordinator settings & Auto Pace"),
          coachmarkBody: msg(
            "Switch Auto Pace, Economy, Balanced, or Turbo here, and tune model tiers and project overrides right below.",
          ),
          fallbackHint: msg(
            "Opened Coordinator settings. Scroll to “Dispatch profile” to configure Auto Pace and dispatch presets.",
          ),
        },
      },
      {
        id: "mod-0-1-29-coordinator-hub-handoff-rollover",
        title: msg("Coordinator Hub session controls, wake pills & zero-lookup handoffs"),
        description: msg(
          "Launch or manage Coordinator sessions from the right-hand board, track wake-up anchor pills in the timeline, and roll over cold sessions without losing context.",
        ),
        action: {
          destination: {
            kind: "settings",
            webPath: "/settings/coordinator",
            mobileRoute: "SettingsCoordinator",
            nitroRoute: { name: "ServerSettings", params: { page: "coordinator" } },
          },
          spotlightAnchor: "coordinator-rollover",
          coachmarkTitle: msg("Rollover & context guardrails"),
          coachmarkBody: msg(
            "Configure rolling session thresholds and cache guardrails here so long-running Coordinators hand off cleanly.",
          ),
          fallbackHint: msg(
            "Opened Coordinator settings. Scroll to “Rollover & context” to configure session rollover.",
          ),
        },
      },
      {
        id: "mod-0-1-29-sidebar-sync-env-shortcodes",
        title: msg("Cross-device sidebar sync & environment shortcode pills"),
        description: msg(
          "Keep custom project sections, order, and collapse state synced across devices, and reference remote machines unambiguously with t3://env pills.",
        ),
        action: {
          destination: {
            kind: "settings",
            webPath: "/settings/general",
            mobileRoute: "SettingsProjectGrouping",
            nitroRoute: { name: "General" },
          },
          spotlightAnchor: "boring-sidebar-grouping",
          coachmarkTitle: msg("Project-grouped sidebar & cross-device sync"),
          coachmarkBody: msg(
            "Enable project grouping and cross-device collapse sync here to keep your workspace layout consistent everywhere.",
          ),
          fallbackHint: msg(
            "Opened General settings. Look for “Boring sidebar (group by project)” under Sidebar.",
          ),
        },
      },
      {
        id: "mod-0-1-29-history-search-refs-whats-new",
        title: msg("FTS5 project history search, cross-thread references & What's New"),
        description: msg(
          "Search full project history with FTS5, quote messages across threads on demand, and explore new Mod releases anytime from About or the Command Palette.",
        ),
      },
    ],
  },
  {
    version: "mod-v0.1.28",
    date: "2027-01-01",
    items: [
      {
        id: "mod-0-1-28-sidebar-grouping-sync",
        title: msg("Project-grouped sidebar by default & cross-device layout sync"),
        description: msg(
          "New installs organize threads into project folders out of the box, and your sections, order, and collapse state stay in sync across devices.",
        ),
        action: {
          destination: {
            kind: "settings",
            webPath: "/settings/general",
            mobileRoute: "SettingsProjectGrouping",
            nitroRoute: { name: "General" },
          },
          spotlightAnchor: "boring-sidebar-grouping",
          coachmarkTitle: msg("Group sidebar by project"),
          coachmarkBody: msg(
            "Toggle project-folder grouping here. Cross-device collapse sync sits right below.",
          ),
          fallbackHint: msg(
            "Opened General settings. Look for “Boring sidebar (group by project)” under Sidebar.",
          ),
        },
      },
      {
        id: "mod-0-1-28-cross-device-coordinator",
        title: msg("Cross-device Coordinator P0"),
        description: msg(
          "Worker titles stay synchronized across machines, Coordinator bindings persist on the server, and remote question cards can be answered inline.",
        ),
      },
      {
        id: "mod-0-1-28-native-file-transfer",
        title: msg("Native cross-machine file transfer & slimmer prompts"),
        description: msg(
          "Agents can stream files and archives directly between environments with checksum verification, while three-layer prompt slimming trims prefix overhead.",
        ),
      },
    ],
  },
  {
    version: "mod-v0.1.27",
    date: "2026-12-30",
    items: [
      {
        id: "mod-0-1-27-coordinator-rollover-coexist",
        title: msg("Coordinator & classic threads side by side with cache guardrails"),
        description: msg(
          "Run Coordinator and classic threads together in the same workspace, backed by hot-cache guardrails and automatic cold-cache session rollover.",
        ),
        action: {
          destination: {
            kind: "settings",
            webPath: "/settings/coordinator",
            mobileRoute: "SettingsCoordinator",
            nitroRoute: { name: "ServerSettings", params: { page: "coordinator" } },
          },
          spotlightAnchor: "coordinator-rollover",
          coachmarkTitle: msg("Coordinator rolling sessions"),
          coachmarkBody: msg(
            "Tune cold-cache thresholds, context limits, and provider cache TTLs without losing UI history or running workers.",
          ),
          fallbackHint: msg(
            "Opened Coordinator settings. Scroll to “Rollover & context” to configure rollover thresholds.",
          ),
        },
      },
      {
        id: "mod-0-1-27-sidebar-visibility-questions",
        title: msg("Cross-environment sidebar visibility & unified answered questions"),
        description: msg(
          "New cross-machine threads stay visible across reconnects, and answered question cards share the same compact bubble style across clients.",
        ),
      },
    ],
  },
  {
    version: "mod-v0.1.26",
    date: "2026-12-27",
    items: [
      {
        id: "mod-0-1-26-coordinator-profiles",
        title: msg("Coordinator dispatch profiles (Economy / Balanced / Turbo)"),
        description: msg(
          "Switch dispatch intensity from the Coordinator model menu or customize each profile's prompt presets; changes take effect on the next turn.",
        ),
        action: {
          destination: {
            kind: "settings",
            webPath: "/settings/coordinator",
            mobileRoute: "SettingsCoordinator",
            nitroRoute: { name: "ServerSettings", params: { page: "coordinator" } },
          },
          spotlightAnchor: "coordinator-profile-selector",
          coachmarkTitle: msg("Coordinator dispatch profiles"),
          coachmarkBody: msg(
            "Pick Auto Pace, Economy, Balanced, or Turbo, edit built-in prompts inline, or add custom dispatch profiles here.",
          ),
          fallbackHint: msg(
            "Opened Coordinator settings. Scroll to “Dispatch profile” to pick a strategy or edit prompts.",
          ),
        },
      },
      {
        id: "mod-0-1-26-unified-questions-l1",
        title: msg("Unified question triage & L1 topic sub-coordinators"),
        description: msg(
          "Coordinators can triage questions quietly before handing off to you, and L1 topic sub-coordinators keep L2 worker tasks neatly grouped.",
        ),
      },
    ],
  },
  {
    version: "mod-v0.1.25",
    date: "2026-12-27",
    silent: true,
    items: [],
  },
];

const MOD_VERSION_PREFIX = /^(?:mod-)?v?/i;

function stripModVersionDecorations(raw: string): string {
  // Drop mobile build suffixes like "2.6.3 (142)" and leading "mod-v" / "v".
  const withoutParens = raw.trim().replace(/\s*\([^)]*\)\s*$/, "");
  return withoutParens.replace(MOD_VERSION_PREFIX, "");
}

/**
 * Normalizes `"mod-v0.1.28"`, `"v0.1.28"`, or `"0.1.28"` into `"mod-v0.1.28"`.
 * Returns `null` for empty, unparseable, or placeholder `"0.0.0"` dev versions.
 */
export function parseModReleaseVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const stripped = stripModVersionDecorations(raw);
  const parsed = parseSemver(stripped);
  if (!parsed) return null;
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) return null;
  const prerelease = parsed.prerelease.length > 0 ? `-${parsed.prerelease.join(".")}` : "";
  return `mod-v${parsed.major}.${parsed.minor}.${parsed.patch}${prerelease}`;
}

/** Compares two Mod release version strings using semver ordering. */
export function compareModReleaseVersions(left: string, right: string): number {
  return compareSemverVersions(stripModVersionDecorations(left), stripModVersionDecorations(right));
}

function isSilentWhatsNewRelease(release: WhatsNewRelease): boolean {
  return release.silent === true || release.items.length === 0;
}

function sortReleasesDescending(
  releases: ReadonlyArray<WhatsNewRelease>,
): ReadonlyArray<WhatsNewRelease> {
  return [...releases].sort((left, right) =>
    compareModReleaseVersions(right.version, left.version),
  );
}

/** Latest cataloged Mod release version (used by mobile clients whose store version is on a separate train). */
export const LATEST_MOD_RELEASE_VERSION: string =
  sortReleasesDescending(MOD_WHATS_NEW_RELEASES)[0]?.version ?? "mod-v0.1.29";

/**
 * Resolves the Mod release version for mobile clients: honors an explicit `mod-v*` version if
 * injected, otherwise uses the newest Mod release bundled with this client build.
 */
export function resolveMobileModReleaseVersion(
  injectedModVersion?: string | null,
  releases: ReadonlyArray<WhatsNewRelease> = MOD_WHATS_NEW_RELEASES,
): string | null {
  const explicit = parseModReleaseVersion(injectedModVersion);
  if (explicit !== null) return explicit;
  return sortReleasesDescending(releases)[0]?.version ?? null;
}

/**
 * Computes whether a client launch should do nothing, silently advance the read watermark, or
 * open the incremental What's New dialog.
 */
export function resolveWhatsNewDecision(input: {
  readonly currentVersion: string | null | undefined;
  readonly lastSeenVersion: string | null | undefined;
  readonly releases?: ReadonlyArray<WhatsNewRelease> | undefined;
}): WhatsNewDecision {
  const releases = input.releases ?? MOD_WHATS_NEW_RELEASES;
  const current = parseModReleaseVersion(input.currentVersion);
  if (current === null) {
    return {
      action: "none",
      mode: null,
      targetVersion: null,
      previousVersion: null,
      releases: [],
      skippedSilentCount: 0,
    };
  }

  const eligible = sortReleasesDescending(releases).filter(
    (release) =>
      parseModReleaseVersion(release.version) !== null &&
      compareModReleaseVersions(release.version, current) <= 0,
  );
  if (eligible.length === 0) {
    return {
      action: "none",
      mode: null,
      targetVersion: null,
      previousVersion: null,
      releases: [],
      skippedSilentCount: 0,
    };
  }

  const lastSeen = parseModReleaseVersion(input.lastSeenVersion);
  if (lastSeen !== null) {
    if (compareModReleaseVersions(current, lastSeen) <= 0) {
      return {
        action: "none",
        mode: null,
        targetVersion: current,
        previousVersion: lastSeen,
        releases: [],
        skippedSilentCount: 0,
      };
    }

    const unread = eligible.filter(
      (release) => compareModReleaseVersions(release.version, lastSeen) > 0,
    );
    const visible = unread.filter((release) => !isSilentWhatsNewRelease(release));
    const skippedSilentCount = unread.length - visible.length;

    if (visible.length === 0) {
      return {
        action: "silent-advance",
        mode: "upgrade",
        targetVersion: current,
        previousVersion: lastSeen,
        releases: [],
        skippedSilentCount,
      };
    }

    return {
      action: "show",
      mode: "upgrade",
      targetVersion: current,
      previousVersion: lastSeen,
      releases: visible,
      skippedSilentCount,
    };
  }

  // Fresh install or first build with watermark tracking: show only the latest release's highlights.
  const newest = eligible[0]!;
  if (isSilentWhatsNewRelease(newest)) {
    return {
      action: "silent-advance",
      mode: "fresh",
      targetVersion: current,
      previousVersion: null,
      releases: [],
      skippedSilentCount: 1,
    };
  }

  return {
    action: "show",
    mode: "fresh",
    targetVersion: current,
    previousVersion: null,
    releases: [newest],
    skippedSilentCount: 0,
  };
}

/**
 * Returns non-silent releases for the permanent About / Command Palette history view.
 * Falls back to all non-silent catalog entries on unversioned dev builds so the button always works.
 */
export function resolveWhatsNewHistory(input: {
  readonly currentVersion?: string | null | undefined;
  readonly releases?: ReadonlyArray<WhatsNewRelease> | undefined;
}): ReadonlyArray<WhatsNewRelease> {
  const nonSilent = sortReleasesDescending(input.releases ?? MOD_WHATS_NEW_RELEASES).filter(
    (release) => !isSilentWhatsNewRelease(release),
  );
  const current = parseModReleaseVersion(input.currentVersion);
  if (current === null) return nonSilent;
  const upToCurrent = nonSilent.filter(
    (release) => compareModReleaseVersions(release.version, current) <= 0,
  );
  return upToCurrent.length > 0 ? upToCurrent : nonSilent;
}

/** Returns `targetVersion` only when it advances past `lastSeenVersion` (never regresses). */
export function nextWhatsNewWatermark(
  lastSeenVersion: string | null | undefined,
  targetVersion: string | null | undefined,
): string | null {
  const target = parseModReleaseVersion(targetVersion);
  if (target === null) return null;
  const seen = parseModReleaseVersion(lastSeenVersion);
  if (seen !== null && compareModReleaseVersions(target, seen) <= 0) return null;
  return target;
}
