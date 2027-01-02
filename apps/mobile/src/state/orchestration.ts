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

import { connectionAtomRuntime } from "../connection/runtime";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";
import { recordReviewTurnDiffAnswer } from "./reviewTurnDiffs";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
  onCheckpointDiffAnswer: recordReviewTurnDiffAnswer,
});

export const shortThreadLinks = createShortThreadLinks(
  () => environmentThreadShells,
  orchestrationEnvironment.threadCode,
);

// Mobile has no local T3 server host, so environment pills always show real machine names.
const MOBILE_VIEWER_LOCAL_ENV_ATOM = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.withLabel("mobile-viewer-local-environment-id"),
);

const offeredPeerLinkNamesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(
      get(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
    )
      ? get(peerLinkEnvironment.names({ environmentId, input: {} }))
      : AsyncResult.success<{ readonly links: ReadonlyArray<PeerLinkName> }>({ links: [] }),
  ).pipe(Atom.withLabel(`mobile-env-links:peer-names:${environmentId}`)),
);

export const shortEnvLinks = createShortEnvLinks({
  viewerLocalEnvironmentIdAtom: MOBILE_VIEWER_LOCAL_ENV_ATOM,
  presentationsAtom: environmentPresentations.presentationsAtom,
  peerLinksNamesAtom: offeredPeerLinkNamesAtom,
  peerLinksListAtom: peerLinkEnvironment.lastList,
  lookup: orchestrationEnvironment.environmentCode,
});
