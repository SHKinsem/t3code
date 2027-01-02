import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { CoordinatorSettingsPanel } from "../components/settings/CoordinatorSettingsPanel";

export const Route = createFileRoute("/_chat/settings/coordinator")({
  validateSearch: (raw: Record<string, unknown>): { profileProject?: ProjectId } =>
    typeof raw.profileProject === "string" && raw.profileProject.trim()
      ? { profileProject: ProjectId.make(raw.profileProject.trim()) }
      : {},
  component: CoordinatorSettingsPanel,
});
