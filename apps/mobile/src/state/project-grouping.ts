import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";

import { readMobileSidebarLayout, useMobileSidebarLayout } from "./sidebar-layout-sync";

export * from "./project-grouping.logic";

export function useMobileProjectGroupingSettings(): ProjectGroupingSettings {
  const layout = useMobileSidebarLayout();
  return {
    sidebarProjectGroupingMode: layout.projectGroupingMode,
    sidebarProjectGroupingOverrides: layout.projectGroupingOverrides,
  };
}

export function readMobileProjectGroupingSettings(): ProjectGroupingSettings {
  const layout = readMobileSidebarLayout();
  return {
    sidebarProjectGroupingMode: layout.projectGroupingMode,
    sidebarProjectGroupingOverrides: layout.projectGroupingOverrides,
  };
}
