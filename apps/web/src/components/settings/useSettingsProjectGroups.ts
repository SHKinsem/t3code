import { useMessages } from "gt-react";
import { useSidebarLayout } from "../../hooks/useSidebarLayoutSync";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useProjects } from "../../state/entities";

export function useSettingsProjectGroups() {
  const projects = useProjects();
  const sidebarLayout = useSidebarLayout();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const m = useMessages();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  return buildSidebarProjectSnapshots(
    {
      projects,
      settings: {
        sidebarProjectGroupingMode: sidebarLayout.projectGroupingMode,
        sidebarProjectGroupingOverrides: sidebarLayout.projectGroupingOverrides,
      },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
    },
    m,
  ).sort((a, b) => a.displayName.localeCompare(b.displayName));
}
