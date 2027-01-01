import { useAtomValue } from "@effect/atom-react";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { toggleThreadGroupCollapse } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadListGroupHeading } from "@t3tools/client-runtime/state/thread-list";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import {
  reorderMobileSyncedProjects,
  saveMobileSidebarProjectSections,
  toggleMobileSyncedProjectFolder,
  toggleMobileSyncedSection,
  useMobileSidebarLayout,
} from "../../state/sidebar-layout-sync";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const sidebarLayout = useMobileSidebarLayout();
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const workingShelfEnabled = loaded && preferencesResult.value.workingShelfEnabled !== false;
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded === true;
  const boringSidebarEnabled = loaded && sidebarLayout.boringSidebarEnabled;
  const toggledGroups = loaded ? preferencesResult.value.threadListToggledGroups : null;
  const toggledGroupKeys = useMemo(() => new Set(toggledGroups ?? []), [toggledGroups]);

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
      }),
    });
  };
  const toggleProjectFolder = (
    folderKey: string,
    scope?: HomeProjectScope,
    otherStorageKeys?: ReadonlySet<string>,
  ) => {
    if (!loaded) return;
    if (scope) {
      toggleMobileSyncedProjectFolder(scope, otherStorageKeys);
      return;
    }
    void savePreferences({
      transform: (current) => {
        const next = new Set(current.threadListCollapsedProjectFolders ?? []);
        if (!next.delete(folderKey)) next.add(folderKey);
        return { threadListCollapsedProjectFolders: [...next] };
      },
    });
  };

  const toggleProjectSection = (sectionId: string) => {
    if (!loaded) return;
    toggleMobileSyncedSection(sectionId);
  };

  const toggleThreadGroup = ({ section, group }: ThreadListGroupHeading) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListToggledGroups: toggleThreadGroupCollapse(
          current.threadListToggledGroups ?? [],
          section,
          group.id,
        ),
      }),
    });
  };

  return {
    loaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    boringSidebarEnabled,
    collapsedProjectFolderKeys: sidebarLayout.collapsedProjectKeySet,
    collapsedProjectsMap: sidebarLayout.collapsedProjects,
    collapsedSectionIds: sidebarLayout.collapsedSectionIdSet,
    sectionsConfig: sidebarLayout.sectionsConfig,
    canEditSections: sidebarLayout.anchor.environmentId !== null && sidebarLayout.anchor.writable,
    projectSortOrder: sidebarLayout.projectSortOrder,
    projectOrder: sidebarLayout.projectOrder,
    projectGroupingOverrides: sidebarLayout.projectGroupingOverrides,
    toggledGroupKeys,
    toggleThreadGroup,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
    toggleProjectSection,
    reorderProjectFolders: reorderMobileSyncedProjects,
    saveSectionsConfig: saveMobileSidebarProjectSections,
  } as const;
}
