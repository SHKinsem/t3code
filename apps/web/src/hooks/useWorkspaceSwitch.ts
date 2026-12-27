import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { create } from "zustand";
import { getAppModalReturnThreadHref, isAppModalPage } from "../components/sidebar/mainAppLocation";
import {
  useCoordinatorHubStore,
  useCoordinatorMode,
} from "../components/coordinator/coordinatorHubStore";
import { resolveThreadRouteTarget } from "../threadRoutes";

// Keep the return location per window. Drafts and thread state stay in their own stores.
let classicHref: string | null = null;
export const useWorkspaceSwitching = create<boolean>(() => false);

export function useWorkspaceSwitch() {
  const router = useRouter();
  const gt = useGT();
  const coordinator = useCoordinatorMode();
  const mode = coordinator ? gt`Coordinator` : gt`Classic`;
  const label = coordinator ? gt`Switch to classic mode` : gt`Switch to Coordinator mode`;
  const toggle = async () => {
    if (useWorkspaceSwitching.getState()) return;
    const { location, matches } = router.state;
    if (!coordinator) {
      classicHref = resolveThreadRouteTarget(matches.at(-1)?.params ?? {})
        ? location.href
        : isAppModalPage(location.pathname)
          ? getAppModalReturnThreadHref()
          : null;
    }
    const href = coordinator ? (classicHref ?? "/") : "/";
    useWorkspaceSwitching.setState(true);
    try {
      await router.navigate({ href, replace: true });
      if (router.state.location.href === href) {
        useCoordinatorHubStore.getState().setWorkspaceMode(coordinator ? "classic" : "coordinator");
      }
    } finally {
      useWorkspaceSwitching.setState(false);
    }
  };
  return { coordinator, mode, label, toggle };
}
