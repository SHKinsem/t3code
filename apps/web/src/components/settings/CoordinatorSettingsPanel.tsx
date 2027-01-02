import { CoordinatorAdvancedRulesSettings } from "./CoordinatorAdvancedRulesSettings";
import { CoordinatorDefaultsSettings } from "./CoordinatorDefaultsSettings";
import { CoordinatorModelTiersSettings } from "./CoordinatorModelTiersSettings";
import { CoordinatorProfileSettings } from "./CoordinatorProfileSettings";
import { CoordinatorRolloverSettingsSection } from "./CoordinatorRolloverSettings";
import { SettingsPageContainer } from "./settingsLayout";

export const COORDINATOR_SEARCH_TARGET_FALLBACKS: Readonly<Record<string, string>> = {
  "model-tiers": "model-tiers-section",
  "peer-rounds": "coordinator-advanced-rules",
  "coordinator-wake-commands": "coordinator-advanced-rules",
  "coordinator-context-guardrails": "coordinator-advanced-rules",
  "coordinator-question-triage": "coordinator-advanced-rules",
  "quota-pacing-action": "coordinator-profiles",
};

export function CoordinatorSettingsPanel() {
  return (
    <SettingsPageContainer searchTargetFallbacks={COORDINATOR_SEARCH_TARGET_FALLBACKS}>
      <CoordinatorDefaultsSettings />
      <CoordinatorModelTiersSettings />
      <CoordinatorProfileSettings />
      <CoordinatorRolloverSettingsSection />
      <CoordinatorAdvancedRulesSettings />
    </SettingsPageContainer>
  );
}
