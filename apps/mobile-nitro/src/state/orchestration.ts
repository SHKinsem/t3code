import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createShortEnvLinks } from "@t3tools/client-runtime/state/env-links";
import {
  createShortThreadLinks,
  createOrchestrationEnvironmentAtoms,
} from "@t3tools/client-runtime/state/orchestration";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations, environmentShell } from "./environments.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadShells } from "./threads.ts";

/** Thread reads beyond the live projection: a work row's full output, as apps/mobile fetches it. */
export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const shortThreadLinks = createShortThreadLinks(
  () => environmentThreadShells,
  orchestrationEnvironment.threadCode,
);

// Mobile Nitro has no local T3 server host, so environment pills always show real machine names.
const NITRO_VIEWER_LOCAL_ENV_ATOM = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.withLabel("nitro:viewer-local-environment-id"),
);

const offeredPeerLinkNamesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(get(serverEnvironment.configValueAtom(environmentId)))
      ? get(peerLinkEnvironment.names({ environmentId, input: {} }))
      : AsyncResult.success<{ readonly links: ReadonlyArray<PeerLinkName> }>({ links: [] }),
  ).pipe(Atom.withLabel(`nitro:env-links:peer-names:${environmentId}`)),
);

export const shortEnvLinks = createShortEnvLinks({
  viewerLocalEnvironmentIdAtom: NITRO_VIEWER_LOCAL_ENV_ATOM,
  presentationsAtom: environmentPresentations.presentationsAtom,
  peerLinksNamesAtom: offeredPeerLinkNamesAtom,
  peerLinksListAtom: peerLinkEnvironment.lastList,
  lookup: orchestrationEnvironment.environmentCode,
});
