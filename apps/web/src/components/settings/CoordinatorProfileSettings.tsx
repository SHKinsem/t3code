import { patchProjectOverrides } from "@t3tools/client-runtime/scoped-settings";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATOR_PROFILE_NAME_LIMIT,
  COORDINATOR_PROMPT_LIMIT,
  DEFAULT_COORDINATOR_PROFILE_ID,
  type CoordinatorBuiltinId,
} from "@t3tools/contracts/coordinatorProfiles";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  DEFAULT_QUOTA_PACE_ACTION_MODE,
  type QuotaPaceActionMode,
} from "@t3tools/contracts/quotaPacing";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  confirmProfileDeletion,
  coordinatorProfileList,
  editProfile,
  profileCopy,
  profileDraft,
  profileSelectionLocked,
  selectProfile,
  type ProfileDraft,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useSearch } from "@tanstack/react-router";
import { useGT, useMessages, type M, type Msg } from "gt-react";
import { PlusIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { readEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProfileIcon } from "../coordinator/CoordinatorProfilePicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const BUILTIN_DESCRIPTIONS: Readonly<Record<CoordinatorBuiltinId, string | Msg>> = {
  auto: profileCopy.autoDescription,
  economy: profileCopy.economyDescription,
  balanced: profileCopy.balancedDescription,
  turbo: profileCopy.turboDescription,
};

export interface CoordinatorProfileListViewProps {
  readonly list: ReturnType<typeof coordinatorProfileList>;
  readonly activeProfileId: string | null;
  readonly mixedActionMode: boolean;
  readonly actionMode: QuotaPaceActionMode;
  readonly selectionWritable: boolean;
  readonly selectionLockReason?: string | null | undefined;
  readonly actionModeWritable?: boolean;
  readonly actionModeLockReason?: string | null | undefined;
  readonly canEditPrompts: boolean;
  readonly serverScoped?: boolean;
  readonly multiEnvironmentHint?: boolean;
  readonly draftScopeKey: string | null;
  readonly onSelectProfile: (profileId: string) => void;
  readonly onSelectActionMode: (mode: QuotaPaceActionMode) => void;
  readonly onSaveLibraryPatch: (patch: ServerSettingsPatch) => Promise<boolean>;
  readonly onConfirmDelete?: (message: string) => Promise<boolean>;
}

export function CoordinatorProfileListView({
  list,
  activeProfileId,
  mixedActionMode,
  actionMode,
  selectionWritable,
  selectionLockReason,
  actionModeWritable = selectionWritable,
  actionModeLockReason,
  canEditPrompts,
  serverScoped = true,
  multiEnvironmentHint = false,
  draftScopeKey,
  onSelectProfile,
  onSelectActionMode,
  onSaveLibraryPatch,
  onConfirmDelete,
}: CoordinatorProfileListViewProps) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const [draftState, setDraftState] = useState<{
    readonly scopeKey: string | null;
    readonly draft: ProfileDraft | null;
  }>({ scopeKey: draftScopeKey, draft: null });
  const [failure, setFailure] = useState(false);
  const [savingPrompt, setSavingPrompt] = useState(false);

  const draft = draftState.scopeKey === draftScopeKey ? draftState.draft : null;
  const setDraft = (next: ProfileDraft | null) => {
    setFailure(false);
    setDraftState({ scopeKey: draftScopeKey, draft: next });
  };

  const resolvedActiveId =
    activeProfileId !== null && list.profiles.some((profile) => profile.id === activeProfileId)
      ? activeProfileId
      : activeProfileId === null
        ? null
        : list.current.id;
  const isAutoSelected = resolvedActiveId === "auto";
  const promptEditorDisabled = !canEditPrompts || savingPrompt;

  const savePrompt = async (resetOrDelete: boolean) => {
    if (!draft || promptEditorDisabled) return;
    const edit = editProfile(list, draft, resetOrDelete);
    if (!edit.patch || edit.unchanged) return;
    if (resetOrDelete && draft.profile && !draft.profile.builtin) {
      const confirmed = onConfirmDelete
        ? await onConfirmDelete(m(confirmProfileDeletion(draft.profile.name)))
        : await ensureLocalApi().dialogs.confirm(m(confirmProfileDeletion(draft.profile.name)), {
            variant: "destructive",
          });
      if (!confirmed) return;
    }
    setSavingPrompt(true);
    const saved = await onSaveLibraryPatch(edit.patch);
    setSavingPrompt(false);
    if (saved) setDraft(null);
    else setFailure(true);
  };

  const validation = draft?.dirty ? editProfile(list, draft) : null;

  const renderEditor = (currentDraft: ProfileDraft) => (
    <form
      className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!currentDraft.dirty) setDraft({ ...currentDraft, dirty: true });
        void savePrompt(false);
      }}
    >
      {!currentDraft.profile?.builtin ? (
        <label className="block space-y-1 text-xs text-muted-foreground">
          <span>{m(profileCopy.name)}</span>
          <Input
            size="sm"
            value={currentDraft.name}
            maxLength={COORDINATOR_PROFILE_NAME_LIMIT}
            disabled={promptEditorDisabled}
            onChange={(event) =>
              setDraft({ ...currentDraft, dirty: true, name: event.target.value })
            }
          />
        </label>
      ) : null}
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>{m(profileCopy.prompt)}</span>
        <Textarea
          rows={4}
          value={currentDraft.prompt}
          maxLength={COORDINATOR_PROMPT_LIMIT}
          disabled={promptEditorDisabled}
          onChange={(event) =>
            setDraft({ ...currentDraft, dirty: true, prompt: event.target.value })
          }
        />
      </label>
      {validation?.error || failure ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {m(validation?.error ?? profileCopy.failed)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {currentDraft.profile ? (
          <div className="me-auto">
            <Button
              type="button"
              variant={currentDraft.profile.builtin ? "ghost" : "destructive"}
              size="sm"
              disabled={
                promptEditorDisabled ||
                (currentDraft.profile.builtin !== undefined &&
                  !list.library.overrides[currentDraft.profile.builtin])
              }
              onClick={() => void savePrompt(true)}
            >
              {m(currentDraft.profile.builtin ? profileCopy.reset : profileCopy.remove)}
            </Button>
          </div>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={savingPrompt}
          onClick={() => setDraft(null)}
        >
          {m(profileCopy.cancel)}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={promptEditorDisabled || !validation?.patch || validation.unchanged}
        >
          {m(profileCopy.save)}
        </Button>
      </div>
    </form>
  );

  return (
    <SettingsSection
      {...setting("coordinator-profiles")}
      title={m(profileCopy.title)}
      description={selectionLockReason ?? m(profileCopy.description)}
      headerAction={
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={promptEditorDisabled}
          onClick={() => setDraft(profileDraft(list.library))}
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          {m(profileCopy.add)}
        </Button>
      }
    >
      <div role="radiogroup" aria-label={m(profileCopy.title)}>
        {list.profiles.map((profile, index) => {
          const selected = resolvedActiveId === profile.id;
          const expanded = profile.id === draft?.profile?.id;
          const description = profile.builtin
            ? m(BUILTIN_DESCRIPTIONS[profile.builtin])
            : profile.prompt;
          return (
            <Fragment key={profile.id}>
              <div
                data-whats-new-target={index === 0 ? "coordinator-profile-selector" : undefined}
                data-testid={`coordinator-profile-row-${profile.id}`}
                className={cn(
                  "flex items-start justify-between gap-3 px-3 py-3 sm:px-4",
                  index > 0 && "border-t border-border/50",
                )}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!selectionWritable}
                  onClick={() => {
                    if (selectionWritable && resolvedActiveId !== profile.id) {
                      onSelectProfile(profile.id);
                    }
                  }}
                  className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                      selected ? "border-foreground" : "border-muted-foreground/45",
                    )}
                  >
                    {selected ? <span className="size-2 rounded-full bg-foreground" /> : null}
                  </span>
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
                      <ProfileIcon profile={profile} />
                      <span className="truncate" dir="auto">
                        {profile.name}
                      </span>
                      {profile.id === DEFAULT_COORDINATOR_PROFILE_ID ? (
                        <span className="text-xs font-normal text-muted-foreground">
                          ({m(profileCopy.recommended)})
                        </span>
                      ) : !profile.builtin ? (
                        <span className="text-xs font-normal text-muted-foreground">
                          ({m(profileCopy.custom)})
                        </span>
                      ) : null}
                    </span>
                    {!expanded ? (
                      <span
                        dir="auto"
                        className="block max-w-2xl truncate text-xs leading-normal text-muted-foreground"
                      >
                        {description}
                      </span>
                    ) : null}
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!canEditPrompts && !expanded}
                    aria-expanded={expanded}
                    onClick={() => setDraft(expanded ? null : profileDraft(list.library, profile))}
                  >
                    {m(expanded ? profileCopy.hidePrompt : profileCopy.editPrompt)}
                  </Button>
                </div>
              </div>

              {profile.id === "auto" && isAutoSelected ? (
                <div
                  className="border-t border-border/50 bg-muted/20"
                  data-testid="auto-pace-action-row"
                >
                  <SettingsRow
                    {...(serverScoped
                      ? { serverScoped: true, settingKeys: ["quotaPacingActionMode"] as const }
                      : {})}
                    {...(actionModeLockReason ? { managed: actionModeLockReason } : {})}
                    mixed={mixedActionMode}
                    id="quota-pacing-action"
                    title={m(profileCopy.paceActionLabel)}
                    description={m(profileCopy.paceActionDescription)}
                    resetAction={
                      actionModeWritable &&
                      actionMode !== DEFAULT_SERVER_SETTINGS.quotaPacingActionMode ? (
                        <SettingResetButton
                          ariaLabel={gt`Reset Auto Pace action to default`}
                          onClick={() => onSelectActionMode(DEFAULT_QUOTA_PACE_ACTION_MODE)}
                        />
                      ) : null
                    }
                    control={
                      <Select
                        value={mixedActionMode ? null : actionMode}
                        disabled={!actionModeWritable}
                        onValueChange={(value) => {
                          if (value === "advisory" || value === "auto_downgrade") {
                            onSelectActionMode(value);
                          }
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          className="w-full sm:w-48"
                          aria-label={m(profileCopy.paceActionLabel)}
                        >
                          <SelectValue>
                            {mixedActionMode
                              ? gt({ context: "values differ across targets" })`Mixed`
                              : actionMode === "auto_downgrade"
                                ? m(profileCopy.paceActionAutoDowngrade)
                                : m(profileCopy.paceActionAdvisory)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end" alignItemWithTrigger={false}>
                          <SelectItem value="advisory">
                            <div className="grid gap-0.5">
                              <span className="font-medium">
                                {m(profileCopy.paceActionAdvisory)}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {m(profileCopy.paceActionAdvisoryDescription)}
                              </span>
                            </div>
                          </SelectItem>
                          <SelectItem value="auto_downgrade">
                            <div className="grid gap-0.5">
                              <span className="font-medium">
                                {m(profileCopy.paceActionAutoDowngrade)}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {m(profileCopy.paceActionAutoDowngradeDescription)}
                              </span>
                            </div>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    }
                  />
                </div>
              ) : null}

              {expanded && draft ? renderEditor(draft) : null}
            </Fragment>
          );
        })}
      </div>

      {draft && !draft.profile ? renderEditor(draft) : null}

      {multiEnvironmentHint ? (
        <p className="border-t border-border/50 px-3 py-2 text-xs text-muted-foreground sm:px-4">
          {m(profileCopy.chooseEnvironment)}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function resolveRouteScopedProfileState(input: {
  readonly scopeKind: "all" | "environment" | "project" | "checkout" | "unavailable";
  readonly scopedProjectId: ProjectId | null;
  readonly routeProjectId: ProjectId | undefined;
  readonly scopedSettings: ServerSettings;
  readonly singleEnvironmentConfig:
    | {
        readonly settings: ServerSettings;
        readonly managedPolicy?: ManagedPolicySummary | undefined;
      }
    | undefined;
  readonly mixedProfile: boolean;
  readonly mixedActionMode: boolean;
  readonly profileSelectionWritable: boolean;
  readonly actionModeLockWritable: boolean;
  readonly m: M;
}) {
  const isScopedProject = input.scopeKind === "project" || input.scopeKind === "checkout";
  const routeScopedProjectId =
    !isScopedProject && input.singleEnvironmentConfig != null
      ? (input.routeProjectId ?? null)
      : null;
  const effectiveProjectId = isScopedProject ? input.scopedProjectId : routeScopedProjectId;
  const routeProjectSettings =
    routeScopedProjectId !== null && input.singleEnvironmentConfig != null
      ? resolveProjectSettings(input.singleEnvironmentConfig.settings, routeScopedProjectId)
          .settings
      : null;
  const list = coordinatorProfileList(
    input.singleEnvironmentConfig?.settings ?? input.scopedSettings,
    effectiveProjectId,
    input.m,
  );
  const activeProfileId =
    routeScopedProjectId !== null
      ? list.current.id
      : input.mixedProfile
        ? null
        : input.scopedSettings.coordinatorProfileId;
  const actionMode: QuotaPaceActionMode =
    (routeProjectSettings ?? input.scopedSettings).quotaPacingActionMode ??
    DEFAULT_QUOTA_PACE_ACTION_MODE;
  const routeSelectionLocked =
    routeScopedProjectId !== null &&
    input.singleEnvironmentConfig != null &&
    profileSelectionLocked(input.singleEnvironmentConfig, routeScopedProjectId);
  const routeActionModeLocked =
    routeScopedProjectId !== null &&
    input.singleEnvironmentConfig != null &&
    isManagedSettingPath(
      input.singleEnvironmentConfig.managedPolicy,
      `projectSettingsOverrides.${routeScopedProjectId}.quotaPacingActionMode`,
    );

  return {
    routeScopedProjectId,
    list,
    activeProfileId,
    actionMode,
    mixedActionMode: routeScopedProjectId !== null ? false : input.mixedActionMode,
    selectionWritable: input.profileSelectionWritable && !routeSelectionLocked,
    actionModeWritable: input.actionModeLockWritable && !routeActionModeLocked,
    buildProfilePatch: (profileId: string): ServerSettingsPatch =>
      routeScopedProjectId !== null
        ? selectProfile(routeScopedProjectId, list.current.id, profileId)
        : { coordinatorProfileId: profileId },
    buildActionModePatch: (
      mode: QuotaPaceActionMode,
      latestSettings?: ServerSettings,
    ): ServerSettingsPatch =>
      routeScopedProjectId !== null && input.singleEnvironmentConfig != null
        ? {
            projectSettingsOverrides: {
              [routeScopedProjectId]: patchProjectOverrides(
                latestSettings ?? input.singleEnvironmentConfig.settings,
                routeScopedProjectId,
                { quotaPacingActionMode: mode },
              ),
            },
          }
        : { quotaPacingActionMode: mode },
  };
}

export function CoordinatorProfileSettings() {
  const m = useMessages();
  const setting = useSearchableSetting();
  const { scope, target, environments, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateScopedSettings = useUpdateScopedSettings();
  const routeProject = useSearch({ strict: false, select: (search) => search.profileProject });
  const mixedProfile = useScopedSettingsMixed(["coordinatorProfileId"]);
  const mixedActionMode = useScopedSettingsMixed(["quotaPacingActionMode"]);

  const profileSelectionLock = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ["coordinatorProfileId"],
  });
  const actionModeLock = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ["quotaPacingActionMode"],
  });
  const libraryLock = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ["coordinatorProfiles"],
  });
  const updateEnvironmentSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const singleEnvironment =
    connectedEnvironments.length === 1
      ? connectedEnvironments[0]
      : environments.length === 1 && environments[0]?.serverConfig
        ? environments[0]
        : undefined;

  if (connectedEnvironments.length === 0) {
    return (
      <SettingsSection {...setting("coordinator-profiles")} title={m(profileCopy.title)}>
        <SettingsRow
          data-whats-new-target="coordinator-profile-selector"
          title={m(profileCopy.unavailable)}
        />
      </SettingsSection>
    );
  }

  const resolved = resolveRouteScopedProfileState({
    scopeKind: scope.kind,
    scopedProjectId: target?.projectId ?? null,
    routeProjectId: routeProject,
    scopedSettings: settings,
    singleEnvironmentConfig: singleEnvironment?.serverConfig ?? undefined,
    mixedProfile,
    mixedActionMode,
    profileSelectionWritable: profileSelectionLock.writable,
    actionModeLockWritable: actionModeLock.writable,
    m,
  });

  const saveRouteProjectPatch = async (patch: ServerSettingsPatch) => {
    if (!singleEnvironment) return;
    const result = await updateEnvironmentSettings({
      environmentId: singleEnvironment.environmentId,
      input: { patch },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: m(profileCopy.failed) });
    }
  };

  return (
    <CoordinatorProfileListView
      list={resolved.list}
      activeProfileId={resolved.activeProfileId}
      mixedActionMode={resolved.mixedActionMode}
      actionMode={resolved.actionMode}
      selectionWritable={resolved.selectionWritable}
      selectionLockReason={profileSelectionLock.reason}
      actionModeWritable={resolved.actionModeWritable}
      actionModeLockReason={
        resolved.routeScopedProjectId !== null ? actionModeLock.reason : undefined
      }
      canEditPrompts={singleEnvironment?.serverConfig != null && libraryLock.writable}
      serverScoped={resolved.routeScopedProjectId === null}
      multiEnvironmentHint={!singleEnvironment && connectedEnvironments.length > 1}
      draftScopeKey={singleEnvironment?.environmentId ?? null}
      onSelectProfile={(profileId) => {
        if (resolved.routeScopedProjectId !== null && singleEnvironment) {
          void saveRouteProjectPatch(resolved.buildProfilePatch(profileId));
          return;
        }
        updateScopedSettings({ coordinatorProfileId: profileId });
      }}
      onSelectActionMode={(mode) => {
        if (resolved.routeScopedProjectId !== null && singleEnvironment?.serverConfig) {
          const latestSettings =
            readEnvironment(singleEnvironment.environmentId)?.serverConfig?.settings ??
            singleEnvironment.serverConfig.settings;
          void saveRouteProjectPatch(resolved.buildActionModePatch(mode, latestSettings));
          return;
        }
        updateScopedSettings({ quotaPacingActionMode: mode });
      }}
      onSaveLibraryPatch={async (patch) => {
        if (!singleEnvironment) return false;
        const result = await updateEnvironmentSettings({
          environmentId: singleEnvironment.environmentId,
          input: { patch },
        });
        return result._tag === "Success";
      }}
    />
  );
}
