import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATOR_PROFILE_IDS,
  DEFAULT_COORDINATOR_PROMPTS,
  CoordinatorProfiles,
  coordinatorProfileNameKey,
  isReservedCoordinatorProfileName,
  resolveCoordinatorProfile,
  type CoordinatorBuiltinId,
} from "@t3tools/contracts/coordinatorProfiles";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";
import type { EnvironmentThreadShell } from "./models.ts";
import { isCoordinatorInstance } from "./unstartedThreadModel.ts";

export const profileCopy = {
  picker: msg("Dispatch profile"),
  back: msg("Back"),
  title: msg("Dispatch profile"),
  description: msg(
    "Choose how the Coordinator paces quota, parallelism, and model choices. Changes apply on the next turn while running tasks continue.",
  ),
  manage: msg("Manage profile prompts…"),
  add: msg("Custom profile"),
  name: msg("Profile name"),
  prompt: msg("Dispatch prompt"),
  editPrompt: msg("Edit prompt"),
  hidePrompt: msg("Hide editor"),
  reset: msg("Restore default"),
  remove: msg("Delete"),
  cancel: msg("Cancel"),
  save: msg("Save"),
  current: msg("Current"),
  default: msg("Recommended"),
  recommended: msg("Recommended"),
  custom: msg("Custom"),
  auto: msg("Auto Pace"),
  economy: msg("Economy"),
  balanced: msg("Balanced"),
  turbo: msg("Turbo"),
  autoDescription: msg(
    "Tracks live provider quota windows against an even burn baseline and adapts dispatch intensity automatically.",
  ),
  economyDescription: msg(
    "Conserves quota by favoring lighter models, reusing prior results, and keeping concurrency low.",
  ),
  balancedDescription: msg("Matches model strength and parallelism to task difficulty and risk."),
  turboDescription: msg(
    "Maximizes speed and depth with stronger models, parallel work, and independent review within scope.",
  ),
  paceActionLabel: msg("Auto Pace action"),
  paceActionDescription: msg(
    "Controls whether tight or critical quota windows only guide the Coordinator or automatically downgrade exhausted model tiers.",
  ),
  paceActionAdvisory: msg("Advisory only"),
  paceActionAdvisoryDescription: msg(
    "Injects live quota pacing guidance into the Coordinator prompt without overriding tier exhaustion policies.",
  ),
  paceActionAutoDowngrade: msg("Auto downgrade"),
  paceActionAutoDowngradeDescription: msg(
    "Allows exhausted or quota-critical model tiers to downgrade automatically instead of pausing to ask.",
  ),
  failed: msg(
    "Could not save the profile. Check the connection and the latest settings, then try again.",
  ),
  conflict: msg(
    "Profiles changed on another device. Reopen the editor to review the latest version.",
  ),
  invalid: msg("Enter a valid name and a non-empty prompt of up to 8,000 characters."),
  duplicate: msg("A profile with this name already exists."),
  unavailable: msg("Reconnect with permission to edit settings to change profiles."),
  chooseEnvironment: msg("Select one environment to edit profile prompts."),
};

export const profileLabel = (name: string) => msg`Dispatch profile · ${{ name }}`;
export const confirmProfileDeletion = (name: string) =>
  msg`Delete “${{ name }}”? Projects using it will switch to Auto Pace.`;

export interface CoordinatorProfile {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly builtin?: CoordinatorBuiltinId;
}

export function coordinatorProfileList(
  settings: ServerSettings,
  projectId: ProjectId | null,
  m: M,
) {
  const library = settings.coordinatorProfiles;
  const profiles: CoordinatorProfile[] = [
    ...COORDINATOR_PROFILE_IDS.map((id) => ({
      id,
      builtin: id,
      name: m(profileCopy[id]),
      prompt: library.overrides[id] ?? DEFAULT_COORDINATOR_PROMPTS[id],
    })),
    ...library.custom,
  ];
  const active = resolveCoordinatorProfile(settings, projectId).id;
  const current = profiles.find((profile) => profile.id === active)!;
  return { profiles, current, library };
}

export function profileSelectionLocked(
  config: { readonly managedPolicy?: ManagedPolicySummary | undefined },
  projectId: ProjectId,
) {
  return (
    isManagedSettingPath(config.managedPolicy, "coordinatorProfileId") ||
    isManagedSettingPath(
      config.managedPolicy,
      `projectSettingsOverrides.${projectId}.coordinatorProfileId`,
    )
  );
}

/**
 * Computes independent managed/permission locks for dispatch profile prompts, profile selection,
 * and Auto Pace action mode so locking one never accidentally locks another.
 */
export function resolveCoordinatorProfileLocks(input: {
  readonly canWrite: boolean;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly selectionDisabled?: boolean;
  readonly actionModeDisabled?: boolean;
  readonly projectId?: ProjectId | null;
}): {
  readonly promptLocked: boolean;
  readonly selectLocked: boolean;
  readonly actionModeLocked: boolean;
} {
  const projectProfileLocked =
    input.projectId != null &&
    isManagedSettingPath(
      input.managedPolicy,
      `projectSettingsOverrides.${input.projectId}.coordinatorProfileId`,
    );
  const projectActionModeLocked =
    input.projectId != null &&
    isManagedSettingPath(
      input.managedPolicy,
      `projectSettingsOverrides.${input.projectId}.quotaPacingActionMode`,
    );
  return {
    promptLocked:
      !input.canWrite || isManagedSettingPath(input.managedPolicy, "coordinatorProfiles"),
    selectLocked:
      input.selectionDisabled === true ||
      !input.canWrite ||
      projectProfileLocked ||
      isManagedSettingPath(input.managedPolicy, "coordinatorProfileId"),
    actionModeLocked:
      input.actionModeDisabled === true ||
      !input.canWrite ||
      projectActionModeLocked ||
      isManagedSettingPath(input.managedPolicy, "quotaPacingActionMode"),
  };
}

export function selectProfile(
  projectId: ProjectId,
  previousId: string,
  id: string,
): ServerSettingsPatch {
  return { selectCoordinatorProfile: { projectId, previousId, id } };
}

export function profileDraft(library: CoordinatorProfiles, profile?: CoordinatorProfile) {
  return {
    profile,
    revision: library.revision,
    dirty: false,
    name: profile?.name ?? "",
    prompt: profile?.prompt ?? "",
  };
}
export type ProfileDraft = ReturnType<typeof profileDraft>;

const isValidLibrary = Schema.is(CoordinatorProfiles);

export function editProfile(
  list: ReturnType<typeof coordinatorProfileList>,
  draft: ProfileDraft,
  resetOrDelete = false,
) {
  const { library, profiles } = list;
  const { profile, revision } = draft;
  if (revision !== library.revision) return { error: profileCopy.conflict };
  const prompt = draft.prompt;
  const name = draft.name.trim();
  const overrides = { ...library.overrides };
  const custom = [...library.custom];
  if (profile?.builtin) {
    if (resetOrDelete || prompt === DEFAULT_COORDINATOR_PROMPTS[profile.builtin]) {
      delete overrides[profile.builtin];
    } else {
      overrides[profile.builtin] = prompt;
    }
  } else if (resetOrDelete) {
    const index = custom.findIndex((item) => item.id === profile?.id);
    if (index < 0) return { error: profileCopy.conflict };
    custom.splice(index, 1);
  } else {
    if (
      isReservedCoordinatorProfileName(name) ||
      profiles.some(
        (item) =>
          item.id !== profile?.id &&
          coordinatorProfileNameKey(item.name) === coordinatorProfileNameKey(name),
      )
    ) {
      return { error: profileCopy.duplicate };
    }
    if (profile) {
      const index = custom.findIndex((item) => item.id === profile.id);
      if (index < 0) return { error: profileCopy.conflict };
      custom[index] = { id: profile.id, name, prompt };
    } else {
      let serial = revision + 1;
      while (custom.some((item) => item.id === "custom-" + serial)) serial++;
      custom.push({ id: "custom-" + serial, name, prompt });
    }
  }
  const coordinatorProfiles = { revision: revision + 1, overrides, custom };
  if (!isValidLibrary(coordinatorProfiles)) return { error: profileCopy.invalid };
  return {
    patch: { coordinatorProfiles },
    unchanged:
      !resetOrDelete &&
      profile?.prompt === prompt &&
      (profile.builtin !== undefined || profile.name === name),
  };
}

// Mobile opens the coordinator's root thread directly, without the web hub's side panes.
export function mobileCoordinatorThread(
  thread:
    | Pick<
        EnvironmentThreadShell,
        "id" | "title" | "modelSelection" | "lineage" | "delegatedFrom" | "archivedAt" | "deletedAt"
      >
    | null
    | undefined,
  config: ServerConfig | null | undefined,
) {
  if (
    !thread ||
    thread.lineage.parentThreadId !== null ||
    thread.delegatedFrom != null ||
    thread.archivedAt != null ||
    thread.deletedAt != null
  )
    return false;
  const instanceId = thread.modelSelection.instanceId;
  return (
    thread.title.trim().toLowerCase().startsWith("[coordinator]") ||
    isCoordinatorInstance({
      instanceId,
      displayName: config?.settings.providerInstances[instanceId]?.displayName,
    })
  );
}

export function profilePickerItems(list: ReturnType<typeof coordinatorProfileList>, m: M) {
  return [
    ...list.profiles.map((profile) => ({
      id: profile.id,
      title: profile.name,
      on: profile.id === list.current.id,
    })),
    { id: "manage", title: m(profileCopy.manage), on: false },
  ];
}

export function mobileProfileHint(list: ReturnType<typeof coordinatorProfileList> | null, m: M) {
  if (!list || list.current.id === "auto") return null;
  const icon =
    list.current.builtin === "economy"
      ? "leaf"
      : list.current.builtin === "balanced"
        ? "scalemass"
        : list.current.builtin === "turbo"
          ? "flame"
          : "slider.horizontal.3";
  return { icon, label: m(profileLabel(list.current.name)) } as const;
}
