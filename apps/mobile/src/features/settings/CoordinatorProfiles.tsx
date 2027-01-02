import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATOR_PROFILE_NAME_LIMIT,
  COORDINATOR_PROMPT_LIMIT,
  DEFAULT_COORDINATOR_PROFILE_ID,
  type CoordinatorBuiltinId,
} from "@t3tools/contracts/coordinatorProfiles";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  DEFAULT_QUOTA_PACE_ACTION_MODE,
  type QuotaPaceActionMode,
} from "@t3tools/contracts/quotaPacing";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useAtomValue } from "@effect/atom-react";
import {
  confirmProfileDeletion,
  coordinatorProfileList,
  editProfile,
  profileCopy,
  profileDraft,
  type CoordinatorProfile,
  type ProfileDraft,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import { useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

const BUILTIN_DESCRIPTIONS: Readonly<Record<CoordinatorBuiltinId, string | Msg>> = {
  auto: profileCopy.autoDescription,
  economy: profileCopy.economyDescription,
  balanced: profileCopy.balancedDescription,
  turbo: profileCopy.turboDescription,
};

export function useProfileWriteAccess(environmentId: EnvironmentId) {
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const connected = useWorkspaceEnvironments().some(
    (environment) =>
      environment.environmentId === environmentId && environment.connectionState === "connected",
  );
  return canWrite && connected;
}

export function CoordinatorProfilesSection({
  environmentId,
  projectId = null,
  activeProfileId: controlledProfileId,
  actionMode: controlledActionMode,
  mixedProfile = false,
  mixedActionMode = false,
  selectionDisabled = false,
  onSelectProfile,
  onSelectActionMode,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly activeProfileId?: string | null;
  readonly actionMode?: QuotaPaceActionMode;
  readonly mixedProfile?: boolean;
  readonly mixedActionMode?: boolean;
  readonly selectionDisabled?: boolean;
  readonly onSelectProfile?: (profileId: string) => void;
  readonly onSelectActionMode?: (mode: QuotaPaceActionMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useProfileWriteAccess(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(false);
  if (!config) return <Text>{m(profileCopy.unavailable)}</Text>;

  const projectOverrides =
    projectId !== null ? config.settings.projectSettingsOverrides[projectId] : undefined;
  const list = coordinatorProfileList(config.settings, projectId, m);
  const promptLocked =
    !canWrite || isManagedSettingPath(config.managedPolicy, "coordinatorProfiles");
  const selectLocked =
    selectionDisabled ||
    !canWrite ||
    isManagedSettingPath(config.managedPolicy, "coordinatorProfileId");
  const actionModeLocked =
    selectionDisabled ||
    !canWrite ||
    isManagedSettingPath(config.managedPolicy, "quotaPacingActionMode");
  const promptDisabled = saving || promptLocked;

  const activeProfileId = mixedProfile
    ? null
    : (controlledProfileId ??
      projectOverrides?.coordinatorProfileId ??
      config.settings.coordinatorProfileId);
  const resolvedActiveId =
    activeProfileId !== null && list.profiles.some((profile) => profile.id === activeProfileId)
      ? activeProfileId
      : activeProfileId === null
        ? null
        : list.current.id;
  const isAutoSelected = resolvedActiveId === "auto";
  const actionMode: QuotaPaceActionMode =
    controlledActionMode ??
    projectOverrides?.quotaPacingActionMode ??
    config.settings.quotaPacingActionMode ??
    DEFAULT_QUOTA_PACE_ACTION_MODE;

  const writeScopedPatch = async (patch: {
    readonly coordinatorProfileId?: string;
    readonly quotaPacingActionMode?: QuotaPaceActionMode;
  }) => {
    setSaving(true);
    const result = await update({
      environmentId,
      input: {
        patch:
          projectId !== null
            ? {
                projectSettingsOverrides: {
                  [projectId]: {
                    ...config.settings.projectSettingsOverrides[projectId],
                    ...patch,
                  },
                },
              }
            : patch,
      },
    });
    setSaving(false);
    if (result._tag !== "Success") setFailure(true);
  };

  const selectProfile = (profile: CoordinatorProfile) => {
    if (selectLocked || saving || resolvedActiveId === profile.id) return;
    if (onSelectProfile) {
      onSelectProfile(profile.id);
      return;
    }
    void writeScopedPatch({ coordinatorProfileId: profile.id });
  };

  const selectActionMode = (mode: QuotaPaceActionMode) => {
    if (actionModeLocked || saving || (!mixedActionMode && actionMode === mode)) return;
    if (onSelectActionMode) {
      onSelectActionMode(mode);
      return;
    }
    void writeScopedPatch({ quotaPacingActionMode: mode });
  };

  const open = (value: ProfileDraft | null) => {
    setFailure(false);
    setDraft(value);
  };
  const save = async (remove: boolean) => {
    if (!draft || promptDisabled) return;
    const edit = editProfile(list, draft, remove);
    if (!edit.patch || edit.unchanged) return;
    setSaving(true);
    const result = await update({ environmentId, input: { patch: edit.patch } });
    setSaving(false);
    if (result._tag === "Success") open(null);
    else setFailure(true);
  };
  const validation = draft?.dirty ? editProfile(list, draft) : null;
  const editor = draft && (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      {!draft.profile?.builtin ? (
        <>
          <Text className="text-sm text-foreground-muted">{m(profileCopy.name)}</Text>
          <TextInput
            accessibilityLabel={m(profileCopy.name)}
            className="rounded-xl bg-screen p-3 text-base text-foreground"
            value={draft.name}
            editable={!promptDisabled}
            maxLength={COORDINATOR_PROFILE_NAME_LIMIT}
            onChangeText={(name) => setDraft({ ...draft, dirty: true, name })}
          />
        </>
      ) : null}
      <Text className="text-sm text-foreground-muted">{m(profileCopy.prompt)}</Text>
      <TextInput
        multiline
        accessibilityLabel={m(profileCopy.prompt)}
        className="min-h-28 rounded-xl bg-screen p-3 text-base text-foreground"
        value={draft.prompt}
        editable={!promptDisabled}
        maxLength={COORDINATOR_PROMPT_LIMIT}
        onChangeText={(prompt) => setDraft({ ...draft, dirty: true, prompt })}
      />
      {validation?.error || failure ? (
        <Text className="text-sm text-danger">{m(validation?.error ?? profileCopy.failed)}</Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {draft.profile?.builtin ? (
          <Button
            size="compact"
            label={m(profileCopy.reset)}
            disabled={promptDisabled || !list.library.overrides[draft.profile.builtin]}
            onPress={() => void save(true)}
          />
        ) : draft.profile ? (
          <Button
            size="compact"
            tone="danger"
            label={m(profileCopy.remove)}
            disabled={promptDisabled}
            onPress={() =>
              void Dialog.confirm({
                title: m(confirmProfileDeletion(draft.profile!.name)),
                confirmText: m(profileCopy.remove),
                destructive: true,
                onConfirm: () => void save(true),
              })
            }
          />
        ) : null}
        <Button
          size="compact"
          tone="text"
          label={m(profileCopy.cancel)}
          disabled={saving}
          onPress={() => open(null)}
        />
        <Button
          size="compact"
          tone="primary"
          label={m(profileCopy.save)}
          disabled={promptDisabled || !validation?.patch || validation.unchanged}
          onPress={() => void save(false)}
        />
      </View>
    </View>
  );

  return (
    <SettingsSection
      title={m(profileCopy.title)}
      footer={m(selectLocked && promptLocked ? profileCopy.unavailable : profileCopy.description)}
    >
      {list.profiles.map((profile, index) => {
        const selected = resolvedActiveId === profile.id;
        const expanded = profile.id === draft?.profile?.id;
        const description = profile.builtin
          ? m(BUILTIN_DESCRIPTIONS[profile.builtin])
          : profile.prompt;
        return (
          <View
            key={profile.id}
            className={index > 0 ? "border-t border-border-subtle" : undefined}
          >
            <View className="flex-row items-center gap-2 px-4 py-3">
              <Pressable
                accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: selectLocked || saving }}
                disabled={selectLocked || saving}
                className="min-w-0 flex-1 flex-row items-start gap-3 active:opacity-70"
                onPress={() => selectProfile(profile)}
              >
                <View className="pt-0.5">
                  <SymbolView
                    name={selected ? "checkmark.circle.fill" : "circle"}
                    size={20}
                    tintColorClassName={selected ? "accent-primary" : "accent-icon"}
                  />
                </View>
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="font-t3-medium text-foreground">
                    {profile.name}
                    {profile.id === DEFAULT_COORDINATOR_PROFILE_ID
                      ? ` (${m(profileCopy.recommended)})`
                      : !profile.builtin
                        ? ` (${m(profileCopy.custom)})`
                        : ""}
                  </Text>
                  {!expanded ? (
                    <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                      {description}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
              <Button
                size="compact"
                tone="text"
                label={m(profileCopy.editPrompt)}
                disabled={saving}
                onPress={() => open(expanded ? null : profileDraft(list.library, profile))}
              />
            </View>
            {expanded ? editor : null}
          </View>
        );
      })}

      <View className="border-t border-border-subtle px-2 py-1">
        <Button
          size="compact"
          tone="text"
          icon="plus"
          label={m(profileCopy.add)}
          disabled={promptDisabled}
          onPress={() => open(profileDraft(list.library))}
        />
      </View>
      {draft && !draft.profile ? editor : null}

      {isAutoSelected ? (
        <SettingsSelectRow
          borderTop
          icon="slider.horizontal.3"
          label={m(profileCopy.paceActionLabel)}
          value={
            mixedActionMode
              ? gt({ context: "values differ across targets" })`Mixed`
              : actionMode === "auto_downgrade"
                ? m(profileCopy.paceActionAutoDowngrade)
                : m(profileCopy.paceActionAdvisory)
          }
          disabled={actionModeLocked || saving}
          actions={[
            {
              id: "advisory",
              title: m(profileCopy.paceActionAdvisory),
              subtitle: m(profileCopy.paceActionAdvisoryDescription),
              state: !mixedActionMode && actionMode === "advisory" ? "on" : "off",
            },
            {
              id: "auto_downgrade",
              title: m(profileCopy.paceActionAutoDowngrade),
              subtitle: m(profileCopy.paceActionAutoDowngradeDescription),
              state: !mixedActionMode && actionMode === "auto_downgrade" ? "on" : "off",
            },
          ]}
          onSelect={(id) => {
            if (id === "advisory" || id === "auto_downgrade") {
              selectActionMode(id);
            }
          }}
        />
      ) : null}
    </SettingsSection>
  );
}
