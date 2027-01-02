import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveViewerLocalEnvironmentId } from "@t3tools/client-runtime/state/env-links";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const primaryEnvironmentIdAtom = Atom.make((get) => {
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (entry.target._tag === "PrimaryConnectionTarget") {
      return environmentId;
    }
  }
  return null;
}).pipe(Atom.withLabel("web-primary-environment-id"));

export const hostEnvironmentIdAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-host-environment-id"),
);

// This computer's environment: the primary, else a connection to the service sharing the app's T3 home.
export function createLocalEnvironmentIdAtom(input: {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly hostEnvironmentIdAtom: Atom.Atom<string | null>;
  readonly catalogValueAtom: Atom.Atom<{ readonly entries: ReadonlyMap<EnvironmentId, unknown> }>;
}) {
  return Atom.make((get) => {
    const primaryEnvironmentId = get(input.primaryEnvironmentIdAtom);
    if (primaryEnvironmentId !== null) return primaryEnvironmentId;
    const hostEnvironmentId = get(input.hostEnvironmentIdAtom);
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      if (environmentId === hostEnvironmentId) return environmentId;
    }
    return null;
  }).pipe(Atom.withLabel("web-local-environment-id"));
}

export const localEnvironmentIdAtom = createLocalEnvironmentIdAtom({
  primaryEnvironmentIdAtom,
  hostEnvironmentIdAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
});

/**
 * The environment physically local to this viewer client, or null when viewing remotely
 * (hosted web app or remote browser URL). Used to transcribe `t3://env/<code>` as "This machine".
 */
export const viewerLocalEnvironmentIdAtom = Atom.make((get) => {
  const isDesktopApp = typeof window !== "undefined" && window.desktopBridge !== undefined;
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  const desktopLocalEnvironmentId = get(localEnvironmentIdAtom);
  const primaryEntry =
    primaryEnvironmentId === null
      ? undefined
      : get(environmentCatalog.catalogValueAtom).entries.get(primaryEnvironmentId);
  const primaryHttpBaseUrl =
    primaryEntry?.target._tag === "PrimaryConnectionTarget"
      ? primaryEntry.target.httpBaseUrl
      : undefined;
  return resolveViewerLocalEnvironmentId({
    isDesktopApp,
    desktopLocalEnvironmentId,
    primaryEnvironmentId,
    pageHostname: typeof window === "undefined" ? null : window.location.hostname,
    primaryHttpBaseUrl,
  });
}).pipe(Atom.withLabel("web-viewer-local-environment-id"));

export function readHostEnvironmentId(): string | null {
  return appAtomRegistry.get(hostEnvironmentIdAtom);
}

export function startHostEnvironmentLookup(): void {
  void window.desktopBridge
    ?.getHostEnvironmentId?.()
    .then((environmentId) => appAtomRegistry.set(hostEnvironmentIdAtom, environmentId))
    .catch(() => {});
}
