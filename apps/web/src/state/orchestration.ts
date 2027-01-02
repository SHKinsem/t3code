import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadShells } from "./threads";
import { createShortEnvLinks } from "@t3tools/client-runtime/state/env-links";
import {
  createShortThreadLinks,
  createOrchestrationEnvironmentAtoms,
} from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { viewerLocalEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const shortThreadLinks = createShortThreadLinks(
  () => environmentThreadShells,
  orchestrationEnvironment.threadCode,
);

const offeredPeerLinkNamesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(offersLinkedEnvironmentsAtom(environmentId))
      ? get(peerLinkEnvironment.names({ environmentId, input: {} }))
      : AsyncResult.success<{ readonly links: ReadonlyArray<PeerLinkName> }>({ links: [] }),
  ).pipe(Atom.withLabel(`web-env-links:peer-names:${environmentId}`)),
);

export const shortEnvLinks = createShortEnvLinks({
  viewerLocalEnvironmentIdAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  peerLinksNamesAtom: offeredPeerLinkNamesAtom,
  peerLinksListAtom: peerLinkEnvironment.lastList,
  lookup: orchestrationEnvironment.environmentCode,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

const wakeCheckPermissionsAtom = environmentAtomList(
  "web-wake-check-permissions",
  (environmentId) => orchestrationEnvironment.wakeCheckThread.permissionAtom(environmentId),
);

const wakeCheckPermittedIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  const permissionsAtom = wakeCheckPermissionsAtom(idsKey);
  return Atom.make((get) => {
    const allowed = get(permissionsAtom);
    return new Set(ids.filter((_, index) => allowed[index] === true));
  }).pipe(Atom.withLabel(`web-wake-check-permitted-ids:${idsKey}`));
});

export function useWakeCheckPermittedEnvironments(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): ReadonlySet<EnvironmentId> {
  return useAtomValue(
    wakeCheckPermittedIdsAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
}
