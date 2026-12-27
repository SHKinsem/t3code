import { createFileRoute } from "@tanstack/react-router";

import { useCoordinatorHubStore } from "../components/coordinator/coordinatorHubStore";
import { validateCoordinatorHubSearch } from "../components/coordinator/coordinatorNavigation";

// _chat owns ProjectCoordinatorHubPage so Settings and Usage modals keep the hub mounted.
export const Route = createFileRoute("/_chat/coordinator/$projectKey")({
  validateSearch: validateCoordinatorHubSearch,
  onEnter: () => useCoordinatorHubStore.getState().setWorkspaceMode("coordinator"),
});
