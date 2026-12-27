import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  useCoordinatorHubStore,
  useCoordinatorMode,
} from "../components/coordinator/coordinatorHubStore";
import { resolveThreadRouteTarget } from "../threadRoutes";

// Keep the return location per window. Drafts and thread state stay in their own stores.
let classicHref: string | null = null;

export function useWorkspaceSwitch() {
  const router = useRouter();
  const gt = useGT();
  const coordinator = useCoordinatorMode();
  const mode = coordinator ? gt`Coordinator` : gt`Classic`;
  const label = coordinator ? gt`Switch to classic mode` : gt`Switch to Coordinator mode`;
  const toggle = async () => {
    const store = useCoordinatorHubStore.getState();
    if (!coordinator) {
      classicHref = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {})
        ? router.state.location.href
        : null;
    }
    const href = coordinator ? (classicHref ?? "/") : "/";
    store.setWorkspaceMode(coordinator ? "classic" : "coordinator");
    await router.navigate({ href, replace: true });
  };
  return { coordinator, mode, label, toggle };
}
