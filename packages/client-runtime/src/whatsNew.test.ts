import { describe, expect, it } from "vite-plus/test";

import {
  compareModReleaseVersions,
  LATEST_MOD_RELEASE_VERSION,
  MOD_WHATS_NEW_RELEASES,
  nextWhatsNewWatermark,
  parseModReleaseVersion,
  resolveMobileModReleaseVersion,
  resolveWhatsNewDecision,
  resolveWhatsNewHistory,
  type WhatsNewRelease,
} from "./whatsNew.ts";

const FIXTURE_RELEASES: ReadonlyArray<WhatsNewRelease> = [
  {
    version: "mod-v0.1.26",
    date: "2026-12-27",
    items: [
      {
        id: "r26-a",
        title: "Dispatch profiles",
        description: "Switch profiles.",
      },
    ],
  },
  {
    version: "mod-v0.1.28",
    date: "2027-01-01",
    items: [
      {
        id: "r28-a",
        title: "Grouped sidebar",
        description: "Default grouped sidebar.",
      },
    ],
  },
  {
    version: "mod-v0.1.27",
    date: "2026-12-30",
    silent: true,
    items: [
      {
        id: "r27-silent",
        title: "Internal cleanup",
        description: "Marked silent.",
      },
    ],
  },
  {
    version: "mod-v0.1.29",
    date: "2027-01-05",
    items: [],
  },
];

describe("parseModReleaseVersion & compareModReleaseVersions", () => {
  it("normalizes mod-v, v, plain semver, and mobile build suffix formats", () => {
    expect(parseModReleaseVersion("mod-v0.1.28")).toBe("mod-v0.1.28");
    expect(parseModReleaseVersion("0.1.28")).toBe("mod-v0.1.28");
    expect(parseModReleaseVersion("v0.1.28")).toBe("mod-v0.1.28");
    expect(parseModReleaseVersion("0.1.28 (42)")).toBe("mod-v0.1.28");
    expect(parseModReleaseVersion("0.0.0")).toBeNull();
    expect(parseModReleaseVersion("")).toBeNull();
    expect(parseModReleaseVersion(null)).toBeNull();
    expect(compareModReleaseVersions("mod-v0.1.28", "0.1.28")).toBe(0);
    expect(compareModReleaseVersions("mod-v0.1.28", "mod-v0.1.26")).toBeGreaterThan(0);
  });
});

describe("resolveWhatsNewDecision", () => {
  it("aggregates unread releases in descending order across multi-version upgrades and skips silent ones", () => {
    const decision = resolveWhatsNewDecision({
      currentVersion: "0.1.28",
      lastSeenVersion: "mod-v0.1.25",
      releases: FIXTURE_RELEASES,
    });

    expect(decision.action).toBe("show");
    expect(decision.mode).toBe("upgrade");
    expect(decision.targetVersion).toBe("mod-v0.1.28");
    expect(decision.previousVersion).toBe("mod-v0.1.25");
    expect(decision.releases.map((release) => release.version)).toEqual([
      "mod-v0.1.28",
      "mod-v0.1.26",
    ]);
    expect(decision.skippedSilentCount).toBe(1);
  });

  it("shows only the latest release on a fresh install when lastSeenVersion is null", () => {
    const decision = resolveWhatsNewDecision({
      currentVersion: "0.1.28",
      lastSeenVersion: null,
      releases: FIXTURE_RELEASES,
    });

    expect(decision.action).toBe("show");
    expect(decision.mode).toBe("fresh");
    expect(decision.targetVersion).toBe("mod-v0.1.28");
    expect(decision.releases.map((release) => release.version)).toEqual(["mod-v0.1.28"]);
  });

  it("silently advances watermark when upgrade only covers silent or empty releases", () => {
    const explicitSilent = resolveWhatsNewDecision({
      currentVersion: "0.1.27",
      lastSeenVersion: "mod-v0.1.26",
      releases: FIXTURE_RELEASES,
    });
    expect(explicitSilent).toEqual({
      action: "silent-advance",
      mode: "upgrade",
      targetVersion: "mod-v0.1.27",
      previousVersion: "mod-v0.1.26",
      releases: [],
      skippedSilentCount: 1,
    });

    const emptyRelease = resolveWhatsNewDecision({
      currentVersion: "mod-v0.1.29",
      lastSeenVersion: "0.1.28",
      releases: FIXTURE_RELEASES,
    });
    expect(emptyRelease).toEqual({
      action: "silent-advance",
      mode: "upgrade",
      targetVersion: "mod-v0.1.29",
      previousVersion: "mod-v0.1.28",
      releases: [],
      skippedSilentCount: 1,
    });
  });

  it("silently advances watermark on a fresh install of a silent release", () => {
    const decision = resolveWhatsNewDecision({
      currentVersion: "mod-v0.1.29",
      lastSeenVersion: null,
      releases: FIXTURE_RELEASES,
    });

    expect(decision.action).toBe("silent-advance");
    expect(decision.mode).toBe("fresh");
    expect(decision.targetVersion).toBe("mod-v0.1.29");
    expect(decision.releases).toEqual([]);
  });

  it("stays quiet when watermark is already at or ahead of currentVersion, or on dev/older builds", () => {
    expect(
      resolveWhatsNewDecision({
        currentVersion: "0.1.28",
        lastSeenVersion: "mod-v0.1.28",
        releases: FIXTURE_RELEASES,
      }).action,
    ).toBe("none");

    expect(
      resolveWhatsNewDecision({
        currentVersion: "0.1.26",
        lastSeenVersion: "mod-v0.1.28",
        releases: FIXTURE_RELEASES,
      }).action,
    ).toBe("none");

    expect(
      resolveWhatsNewDecision({
        currentVersion: "0.0.0",
        lastSeenVersion: null,
        releases: FIXTURE_RELEASES,
      }).action,
    ).toBe("none");

    expect(
      resolveWhatsNewDecision({
        currentVersion: "0.1.18",
        lastSeenVersion: null,
        releases: FIXTURE_RELEASES,
      }).action,
    ).toBe("none");
  });
});

describe("history, mobile resolution, and watermark monotonicity", () => {
  it("returns non-silent history newest-first and falls back on dev builds", () => {
    expect(
      resolveWhatsNewHistory({ currentVersion: "0.1.28", releases: FIXTURE_RELEASES }).map(
        (release) => release.version,
      ),
    ).toEqual(["mod-v0.1.28", "mod-v0.1.26"]);

    expect(
      resolveWhatsNewHistory({ currentVersion: "0.0.0", releases: FIXTURE_RELEASES }).map(
        (release) => release.version,
      ),
    ).toEqual(["mod-v0.1.28", "mod-v0.1.26"]);

    expect(
      resolveWhatsNewHistory({ currentVersion: LATEST_MOD_RELEASE_VERSION }).length,
    ).toBeGreaterThan(0);
    expect(LATEST_MOD_RELEASE_VERSION).toBe("mod-v0.1.29");
    expect(MOD_WHATS_NEW_RELEASES[0]?.version).toBe("mod-v0.1.29");
    expect(
      MOD_WHATS_NEW_RELEASES[0]?.items
        .map((item) => item.action?.spotlightAnchor)
        .filter((anchor): anchor is string => anchor !== undefined),
    ).toEqual(["coordinator-profile-selector", "coordinator-rollover", "boring-sidebar-grouping"]);
    expect(MOD_WHATS_NEW_RELEASES.some((r) => r.version === "mod-v0.1.26")).toBe(true);
  });

  it("uses bundled latest release version on mobile unless explicitly overridden", () => {
    expect(resolveMobileModReleaseVersion(undefined, FIXTURE_RELEASES)).toBe("mod-v0.1.29");
    expect(resolveMobileModReleaseVersion("0.1.28", FIXTURE_RELEASES)).toBe("mod-v0.1.28");
  });

  it("never regresses an existing watermark", () => {
    expect(nextWhatsNewWatermark(null, "0.1.28")).toBe("mod-v0.1.28");
    expect(nextWhatsNewWatermark("mod-v0.1.26", "0.1.28")).toBe("mod-v0.1.28");
    expect(nextWhatsNewWatermark("mod-v0.1.28", "0.1.28")).toBeNull();
    expect(nextWhatsNewWatermark("mod-v0.1.28", "0.1.26")).toBeNull();
    expect(nextWhatsNewWatermark("mod-v0.1.26", "0.0.0")).toBeNull();
  });
});
