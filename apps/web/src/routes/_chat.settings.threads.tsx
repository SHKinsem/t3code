import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";
import { ThreadsSettingsPanel } from "../components/settings/SettingsPanels";

export const Route = createFileRoute("/_chat/settings/threads")({
  validateSearch: (raw: Record<string, unknown>): { profileProject?: ProjectId } =>
    typeof raw.profileProject === "string" && raw.profileProject.trim()
      ? { profileProject: ProjectId.make(raw.profileProject.trim()) }
      : {},
  component: ThreadsSettingsPanel,
});
