import { msg, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import type {
  SidebarProjectGroupingMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SettingsScreen } from "./components/SettingsScreen";
import {
  setMobileSyncedProjectGroupingMode,
  setMobileSyncedProjectSortOrder,
  useMobileSidebarLayout,
} from "../../state/sidebar-layout-sync";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { LanguageSettingsSection } from "./SettingsLanguageRouteScreen";
import { NewThreadSettingsSection, SidebarSettings } from "./ThreadSettingsSections";

const GROUPING_OPTIONS: ReadonlyArray<{
  readonly mode: SidebarProjectGroupingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "repository",
    label: msg("Group by repository"),
    description: msg("Matching repositories appear as one project."),
  },
  {
    mode: "repository_path",
    label: msg("Group by repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  {
    mode: "separate",
    label: msg("Keep separate"),
    description: msg("Show every workspace as its own project."),
  },
];

const SORT_ORDER_OPTIONS: ReadonlyArray<{
  readonly sortOrder: SidebarProjectSortOrder;
  readonly label: string;
  readonly description: string;
}> = [
  {
    sortOrder: "updated_at",
    label: msg("Recent activity"),
    description: msg("Sort projects by their most recently updated thread."),
  },
  {
    sortOrder: "created_at",
    label: msg("Recently created"),
    description: msg("Sort projects by when their newest thread was created."),
  },
  {
    sortOrder: "manual",
    label: msg("Manual"),
    description: msg("Keep your custom project order across devices."),
  },
];

export function SettingsProjectGroupingRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const sidebarLayout = useMobileSidebarLayout();
  const preferencesReady = sidebarLayout.loaded;
  const selectedMode = preferencesReady ? sidebarLayout.projectGroupingMode : null;
  const selectedSortOrder = preferencesReady ? sidebarLayout.projectSortOrder : null;

  return (
    <SettingsScreen title={gt`General`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <LanguageSettingsSection />
        <SettingsSection title={gt`Project grouping`}>
          {GROUPING_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.mode}
              label={m(option.label)}
              description={m(option.description)}
              selected={selectedMode === option.mode}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                setMobileSyncedProjectGroupingMode(option.mode);
              }}
            />
          ))}
        </SettingsSection>
        <SettingsSection title={gt`Project order`}>
          {SORT_ORDER_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.sortOrder}
              label={m(option.label)}
              description={m(option.description)}
              selected={selectedSortOrder === option.sortOrder}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                setMobileSyncedProjectSortOrder(option.sortOrder);
              }}
            />
          ))}
        </SettingsSection>
        <SidebarSettings />
        <NewThreadSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}
