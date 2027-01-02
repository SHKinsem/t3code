import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentCodeQuery,
  EnvironmentCodeResult,
} from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkName, PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ServerConfig } from "@t3tools/contracts/server";
import { canonicalEnvLinkHref, unlinkedEnvLinkHref } from "@t3tools/shared/envLinks";
import { envCode, shortEnvLink } from "@t3tools/shared/envShortId";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  createShortEnvLinks,
  formatEnvChipDisplayLabel,
  formatEnvChipTooltip,
  resolveViewerLocalEnvironmentId,
  type EnvPresentationEntry,
} from "./envLinks.ts";

const DESKTOP_ID = EnvironmentId.make("11111111-1111-4111-8111-111111111111");
const LAPTOP_ID = EnvironmentId.make("22222222-2222-4222-8222-222222222222");
const GCP_ID = EnvironmentId.make("33333333-3333-4333-8333-333333333333");
const UNLINKED_ID = EnvironmentId.make("44444444-4444-4444-8444-444444444444");

function makePresentation(input: {
  environmentId: EnvironmentId;
  label: string;
  connected?: boolean;
  os?: "darwin" | "linux" | "windows" | "unknown";
  machine?: "desktop" | "laptop" | "cloud" | "server";
}): EnvPresentationEntry {
  return {
    entry: { target: { label: input.label } },
    connection: { phase: input.connected === false ? "offline" : "connected" },
    serverConfig: {
      environment: {
        environmentId: input.environmentId,
        label: input.label,
        platform: {
          os: input.os ?? "linux",
          arch: "x64",
          ...(input.machine ? { machine: input.machine } : {}),
        },
        serverVersion: "0.1.28",
        capabilities: { repositoryIdentity: true },
      },
    } as unknown as ServerConfig,
  };
}

describe("resolveViewerLocalEnvironmentId", () => {
  it("resolves viewer-local environment per client surface without false positives", () => {
    // Desktop app uses its local environment id.
    expect(
      resolveViewerLocalEnvironmentId({
        isDesktopApp: true,
        desktopLocalEnvironmentId: DESKTOP_ID,
        primaryEnvironmentId: LAPTOP_ID,
        pageHostname: "app.t3.codes",
      }),
    ).toBe(DESKTOP_ID);

    // Local loopback browser uses primary environment id.
    expect(
      resolveViewerLocalEnvironmentId({
        isDesktopApp: false,
        desktopLocalEnvironmentId: null,
        primaryEnvironmentId: DESKTOP_ID,
        pageHostname: "127.0.0.1",
        primaryHttpBaseUrl: "http://127.0.0.1:3773",
      }),
    ).toBe(DESKTOP_ID);

    // Remote browser / hosted app / Tailscale web URL never claims "This machine".
    expect(
      resolveViewerLocalEnvironmentId({
        isDesktopApp: false,
        desktopLocalEnvironmentId: null,
        primaryEnvironmentId: LAPTOP_ID,
        pageHostname: "jaccobs-laptop.ts.net",
        primaryHttpBaseUrl: "https://jaccobs-laptop.ts.net",
      }),
    ).toBeNull();
    expect(
      resolveViewerLocalEnvironmentId({
        isDesktopApp: false,
        desktopLocalEnvironmentId: null,
        primaryEnvironmentId: null,
        pageHostname: "app.t3.codes",
      }),
    ).toBeNull();
  });
});

describe("createShortEnvLinks", () => {
  it("adapts 'This machine' by viewer perspective and refreshes live when renamed", () => {
    const registry = AtomRegistry.make();
    const viewerLocalAtom = Atom.make<EnvironmentId | null>(DESKTOP_ID);
    const presentationsAtom = Atom.make<ReadonlyMap<EnvironmentId, EnvPresentationEntry>>(
      new Map([
        [
          DESKTOP_ID,
          makePresentation({
            environmentId: DESKTOP_ID,
            label: "JaccobsDesktop",
            os: "windows",
            machine: "desktop",
          }),
        ],
        [
          LAPTOP_ID,
          makePresentation({
            environmentId: LAPTOP_ID,
            label: "JaccobsLaptop",
            os: "darwin",
            machine: "laptop",
          }),
        ],
        [
          GCP_ID,
          makePresentation({
            environmentId: GCP_ID,
            label: "GCP-DevBox",
            connected: false,
            os: "linux",
            machine: "cloud",
          }),
        ],
      ]),
    );
    const peerListAtom = Atom.make(
      AsyncResult.success<{ readonly links: ReadonlyArray<PeerLinkSummary> }>({
        links: [
          {
            environmentId: GCP_ID,
            label: "GCP-DevBox",
            urls: ["https://gcp.ts.net"],
            access: "full-access",
            linkedAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
            expiresAt: DateTime.makeUnsafe("2027-02-01T00:00:00.000Z"),
            lastReachedAt: null,
            lastError: null,
            status: "unreachable",
            hasWakeCommand: true,
          },
        ],
      }),
    );
    const unlinkedCode = envCode(UNLINKED_ID).slice(0, 6);
    const lookup = ({
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentCodeQuery;
    }) =>
      Atom.make(
        AsyncResult.success<EnvironmentCodeResult>(
          input.code === unlinkedCode
            ? {
                status: "resolved",
                environmentId: UNLINKED_ID,
                label: "RetiredBox",
                os: "linux",
                machine: "server",
                active: false,
              }
            : { status: "not_found" },
        ),
      );

    const shortEnvLinks = createShortEnvLinks({
      viewerLocalEnvironmentIdAtom: viewerLocalAtom,
      presentationsAtom,
      peerLinksNamesAtom: () =>
        Atom.make(
          AsyncResult.success<{ readonly links: ReadonlyArray<PeerLinkName> }>({
            links: [{ environmentId: GCP_ID, label: "GCP-DevBox" }],
          }),
        ),
      peerLinksListAtom: () => peerListAtom,
      lookup,
    });

    const desktopCode = envCode(DESKTOP_ID).slice(0, 6);
    const laptopCode = envCode(LAPTOP_ID).slice(0, 6);
    const gcpCode = envCode(GCP_ID).slice(0, 6);
    const msgText = `Desktop ${shortEnvLink(desktopCode)}, Laptop ${shortEnvLink(laptopCode)}, Cloud ${shortEnvLink(gcpCode)}, Old ${shortEnvLink(unlinkedCode)}, Missing t3://env/zzzzzz.`;

    // 1. Viewed from Desktop: Desktop -> "This machine", Laptop -> "JaccobsLaptop", GCP -> wake status.
    const desktopResolved = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: desktopCode }));
    expect(desktopResolved.status).toBe("resolved");
    if (desktopResolved.status === "resolved") {
      expect(desktopResolved.isViewerLocal).toBe(true);
      expect(desktopResolved.realLabel).toBe("JaccobsDesktop");
      expect(formatEnvChipDisplayLabel(desktopResolved)).toBe("This machine");
      expect(formatEnvChipDisplayLabel(desktopResolved, { includeMachineNameOnLocal: true })).toBe(
        "This machine (JaccobsDesktop)",
      );
      expect(formatEnvChipTooltip(desktopResolved)).toContain("JaccobsDesktop");
      expect(formatEnvChipTooltip(desktopResolved)).toContain(shortEnvLink(desktopCode));
    }

    const gcpResolved = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: gcpCode }));
    expect(gcpResolved.status).toBe("resolved");
    if (gcpResolved.status === "resolved") {
      expect(gcpResolved.onlineStatus).toBe("wake");
      expect(gcpResolved.machine).toBe("cloud");
      expect(gcpResolved.hasWakeCommand).toBe(true);
    }

    // 2. Switch viewer perspective to Laptop: same message recomputes live!
    registry.set(viewerLocalAtom, LAPTOP_ID);
    const expandFromLaptop = registry.get(shortEnvLinks.markdown(msgText, LAPTOP_ID));
    expect(expandFromLaptop(msgText, mSource)).toBe(
      `Desktop [JaccobsDesktop](${canonicalEnvLinkHref(DESKTOP_ID)}), Laptop [This machine](${canonicalEnvLinkHref(LAPTOP_ID)}), Cloud [GCP-DevBox](${canonicalEnvLinkHref(GCP_ID)}), Old [RetiredBox (unlinked)](${unlinkedEnvLinkHref(unlinkedCode, UNLINKED_ID)}), Missing [env/zzzzzz](${unlinkedEnvLinkHref("zzzzzz")}).`,
    );

    // 3. Mobile / remote browser (`viewerLocalEnvironmentId = null`): always shows real device names.
    registry.set(viewerLocalAtom, null);
    const laptopOnMobile = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: laptopCode }));
    expect(laptopOnMobile.status).toBe("resolved");
    if (laptopOnMobile.status === "resolved") {
      expect(laptopOnMobile.isViewerLocal).toBe(false);
      expect(formatEnvChipDisplayLabel(laptopOnMobile)).toBe("JaccobsLaptop");
    }

    // 4. Live rename: updating label in catalog refreshes historical chips immediately.
    const nextPresentations = new Map(registry.get(presentationsAtom));
    nextPresentations.set(
      LAPTOP_ID,
      makePresentation({
        environmentId: LAPTOP_ID,
        label: "MacBook-Pro-M4",
        os: "darwin",
        machine: "laptop",
      }),
    );
    registry.set(presentationsAtom, nextPresentations);
    const renamed = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: laptopCode }));
    expect(renamed.status).toBe("resolved");
    if (renamed.status === "resolved") {
      expect(renamed.realLabel).toBe("MacBook-Pro-M4");
      expect(formatEnvChipDisplayLabel(renamed)).toBe("MacBook-Pro-M4");
    }

    // 5. Streaming guard defers short <8-char bare code at the very end of streaming text.
    const streamingText = `Deploy to t3://env/${gcpCode}`;
    const streamingExpand = registry.get(shortEnvLinks.markdown(streamingText, LAPTOP_ID, true));
    expect(streamingExpand(streamingText, mSource)).toBe(streamingText);

    // 6. plainText transcribes env links to live labels while leaving inline code untouched.
    const plainSource = `Deploy to ${shortEnvLink(gcpCode)} (keep \`${shortEnvLink(gcpCode)}\`)`;
    const expandPlain = registry.get(shortEnvLinks.plainText(plainSource, LAPTOP_ID));
    expect(expandPlain(plainSource, mSource)).toBe(
      `Deploy to GCP-DevBox (keep \`${shortEnvLink(gcpCode)}\`)`,
    );
  });

  it("never misreports online peers with wake commands as wake, and fetches wake metadata for offline saved machines via RPC", () => {
    const registry = AtomRegistry.make();
    const viewerLocalAtom = Atom.make<EnvironmentId | null>(LAPTOP_ID);
    const unsavedPeerId = EnvironmentId.make("55555555-5555-4555-8555-555555555555");
    const unsavedPeerCode = envCode(unsavedPeerId).slice(0, 6);
    const gcpCode = envCode(GCP_ID).slice(0, 6);

    // Saved offline GCP box + online Laptop; NO peerLinksListAtom wired (mirrors real cold 3-client startup).
    const presentationsAtom = Atom.make<ReadonlyMap<EnvironmentId, EnvPresentationEntry>>(
      new Map([
        [
          LAPTOP_ID,
          makePresentation({
            environmentId: LAPTOP_ID,
            label: "JaccobsLaptop",
            connected: true,
            os: "darwin",
            machine: "laptop",
          }),
        ],
        [
          GCP_ID,
          makePresentation({
            environmentId: GCP_ID,
            label: "GCP-DevBox",
            connected: false,
            os: "linux",
            machine: "cloud",
          }),
        ],
      ]),
    );

    const shortEnvLinks = createShortEnvLinks({
      viewerLocalEnvironmentIdAtom: viewerLocalAtom,
      presentationsAtom,
      peerLinksNamesAtom: () =>
        Atom.make(
          AsyncResult.success<{ readonly links: ReadonlyArray<PeerLinkName> }>({
            links: [
              { environmentId: GCP_ID, label: "GCP-DevBox" },
              { environmentId: unsavedPeerId, label: "RemoteCloud" },
            ],
          }),
        ),
      lookup: ({ input }) =>
        Atom.make(
          AsyncResult.success<EnvironmentCodeResult>(
            envCode(GCP_ID).startsWith(input.code)
              ? {
                  status: "resolved",
                  environmentId: GCP_ID,
                  label: "GCP-DevBox",
                  os: "linux",
                  machine: "cloud",
                  active: true,
                  hasWakeCommand: true,
                }
              : envCode(unsavedPeerId).startsWith(input.code)
                ? {
                    status: "resolved",
                    environmentId: unsavedPeerId,
                    label: "RemoteCloud",
                    os: "linux",
                    machine: "cloud",
                    active: true,
                    // Server resolveEnvironmentCodes does not probe reachability; peerStatus is omitted.
                    hasWakeCommand: true,
                  }
                : { status: "not_found" },
          ),
        ),
    });

    // Offline saved cloud box gets hasWakeCommand via resolveEnvironmentCodes -> amber "wake" (via target & byEnvironmentId).
    const gcpByCode = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: gcpCode }));
    expect(gcpByCode).toMatchObject({
      status: "resolved",
      environmentId: GCP_ID,
      onlineStatus: "wake",
      hasWakeCommand: true,
    });
    const gcpById = registry.get(shortEnvLinks.byEnvironmentId(LAPTOP_ID, GCP_ID));
    expect(gcpById).toMatchObject({
      status: "resolved",
      environmentId: GCP_ID,
      onlineStatus: "wake",
      hasWakeCommand: true,
    });

    // Unsaved peer with hasWakeCommand=true and no unreachable probe stays "online", never falsely "wake".
    const peerByCode = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: unsavedPeerCode }));
    expect(peerByCode).toMatchObject({
      status: "resolved",
      environmentId: unsavedPeerId,
      onlineStatus: "online",
      hasWakeCommand: true,
    });
  });

  it("hits cached short-code resolutions synchronously in byEnvironmentId and preserves 7-char disambiguation", async () => {
    const registry = AtomRegistry.make();
    const peerId = EnvironmentId.make("66666666-6666-4666-8666-666666666666");
    const disambiguatedCode = envCode(peerId).slice(0, 7);
    const lookupAtoms = new Map<
      string,
      Atom.Writable<AsyncResult.AsyncResult<EnvironmentCodeResult, unknown>>
    >();
    const lookup = ({ input }: { readonly input: EnvironmentCodeQuery }) => {
      const existing = lookupAtoms.get(input.code);
      if (existing !== undefined) return existing;
      // Only the 7-char code queried during markdown rendering is already resolved; an 8-char cold query would stay initial.
      const initialValue =
        input.code === disambiguatedCode
          ? AsyncResult.success<EnvironmentCodeResult>({
              status: "resolved",
              environmentId: peerId,
              label: "DisambiguatedBox",
              os: "linux",
              machine: "cloud",
              active: true,
            })
          : AsyncResult.initial<EnvironmentCodeResult>();
      const created = Atom.make(
        initialValue as AsyncResult.AsyncResult<EnvironmentCodeResult, unknown>,
      );
      lookupAtoms.set(input.code, created);
      return created;
    };

    const shortEnvLinks = createShortEnvLinks({
      viewerLocalEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
      presentationsAtom: Atom.make<ReadonlyMap<EnvironmentId, EnvPresentationEntry>>(new Map()),
      lookup,
    });

    // Warm via markdown / target resolution using the 7-char code.
    const warmed = registry.get(shortEnvLinks.target(LAPTOP_ID, { code: disambiguatedCode }));
    expect(warmed).toMatchObject({
      status: "resolved",
      code: disambiguatedCode,
      shortHref: shortEnvLink(disambiguatedCode),
      realLabel: "DisambiguatedBox",
    });

    // First synchronous click via byEnvironmentId hits the warmed 7-char lookup without loading fallback or 6-char truncation.
    const onFirstClick = registry.get(shortEnvLinks.byEnvironmentId(LAPTOP_ID, peerId));
    expect(onFirstClick).toMatchObject({
      status: "resolved",
      code: disambiguatedCode,
      shortHref: shortEnvLink(disambiguatedCode),
      realLabel: "DisambiguatedBox",
    });
    expect(lookupAtoms.has(envCode(peerId))).toBe(false);

    // Cold readByEnvironmentId awaits async lookup completion.
    const coldPeerId = EnvironmentId.make("77777777-7777-4777-8777-777777777777");
    const coldFull = envCode(coldPeerId);
    const coldAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentCodeResult, unknown>>(
      AsyncResult.initial(),
    );
    lookupAtoms.set(coldFull, coldAtom);
    const pending = shortEnvLinks.readByEnvironmentId(registry, LAPTOP_ID, coldPeerId);
    registry.set(
      coldAtom,
      AsyncResult.success({
        status: "resolved",
        environmentId: coldPeerId,
        label: "ColdBox",
        os: "linux",
        machine: "server",
        active: true,
      }),
    );
    await expect(pending).resolves.toMatchObject({
      status: "resolved",
      environmentId: coldPeerId,
      realLabel: "ColdBox",
    });
  });
});
