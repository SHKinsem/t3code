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
import { environmentPresentations } from "../../state/environments.ts";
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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg, type Msg } from "gt-i18n";
import { Fragment, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button, RowButton } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { ChoiceMenuRow, Note } from "./controls.tsx";

const BUILTIN_DESCRIPTIONS: Readonly<Record<CoordinatorBuiltinId, string | Msg>> = {
  auto: profileCopy.autoDescription,
  economy: profileCopy.economyDescription,
  balanced: profileCopy.balancedDescription,
  turbo: profileCopy.turboDescription,
};

export function useProfileWriteAccess(environmentId: EnvironmentId) {
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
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
  const m = useMessages();
  const theme = useTheme();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useProfileWriteAccess(environmentId);
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(false);
  if (!config) return <Note>{m(profileCopy.unavailable)}</Note>;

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
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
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
      },
      { reportFailure: false },
    );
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
    if (
      remove &&
      draft.profile &&
      !draft.profile.builtin &&
      !(await confirmAlert({
        title: m(profileCopy.remove),
        message: m(confirmProfileDeletion(draft.profile.name)),
        confirmTitle: m(profileCopy.remove),
        destructive: true,
      }))
    )
      return;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: edit.patch } },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Success") open(null);
    else setFailure(true);
  };
  const validation = draft?.dirty ? editProfile(list, draft) : null;
  const editor = draft && (
    <View
      key={draft.profile?.id ?? "new"}
      layout={{ gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 14 }}
    >
      {(["name", "prompt"] as const).map((field) => {
        if (field === "name" && draft.profile?.builtin) return null;
        const multiline = field === "prompt";
        return (
          <View key={field} layout={{ gap: 6 }}>
            <Text fontSize={14} color={theme.secondary}>
              {m(profileCopy[field])}
            </Text>
            <View
              layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
              style={{ background: theme.inputBackground, cornerRadius: 12 }}
            >
              <TextInput
                defaultValue={draft[field]}
                multiline={multiline}
                placeholder={m(profileCopy[field])}
                onBeforeTextChange={(event) =>
                  promptDisabled ||
                  event.proposedText.length >
                    (multiline ? COORDINATOR_PROMPT_LIMIT : COORDINATOR_PROFILE_NAME_LIMIT)
                    ? event.text
                    : event.proposedText
                }
                onTextChanged={(event) => setDraft({ ...draft, dirty: true, [field]: event.text })}
                layout={{ minHeight: multiline ? 96 : 36 }}
              />
            </View>
          </View>
        );
      })}
      {validation?.error || failure ? (
        <Note tone="danger">{m(validation?.error ?? profileCopy.failed)}</Note>
      ) : null}
      {draft.profile ? (
        <Button
          compact
          tone={draft.profile.builtin ? "secondary" : "danger"}
          label={m(draft.profile.builtin ? profileCopy.reset : profileCopy.remove)}
          disabled={
            promptDisabled ||
            (draft.profile.builtin !== undefined && !list.library.overrides[draft.profile.builtin])
          }
          onPress={() => void save(true)}
        />
      ) : null}
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <Button
          compact
          tone="text"
          label={m(profileCopy.cancel)}
          disabled={saving}
          onPress={() => open(null)}
        />
        <Button
          compact
          tone="primary"
          label={m(profileCopy.save)}
          disabled={promptDisabled || !validation?.patch || validation.unchanged}
          onPress={() => void save(false)}
        />
      </View>
    </View>
  );

  return (
    <GroupedSection
      separated
      title={m(profileCopy.title)}
      footer={m(selectLocked && promptLocked ? profileCopy.unavailable : profileCopy.description)}
    >
      {list.profiles.map((profile) => {
        const selected = resolvedActiveId === profile.id;
        const expanded = profile.id === draft?.profile?.id;
        const description = profile.builtin
          ? m(BUILTIN_DESCRIPTIONS[profile.builtin])
          : profile.prompt;
        const badge =
          profile.id === DEFAULT_COORDINATOR_PROFILE_ID
            ? ` (${m(profileCopy.recommended)})`
            : !profile.builtin
              ? ` (${m(profileCopy.custom)})`
              : "";
        return (
          <Fragment key={profile.id}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            >
              <Pressable
                disabled={selectLocked || saving}
                onPress={() => selectProfile(profile)}
                layout={{ flex: 1, flexDirection: "row", alignItems: "flex-start", gap: 12 }}
                style={{ opacity: selectLocked || saving ? 0.5 : 1 }}
              >
                <View layout={{ paddingTop: 2 }}>
                  <Icon
                    name={selected ? "checkmark.circle.fill" : "circle"}
                    size={20}
                    color={selected ? theme.primaryText : theme.iconMuted}
                  />
                </View>
                <View layout={{ flex: 1, gap: 3 }}>
                  <Text
                    fontSize={16}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                  >
                    {`${profile.name}${badge}`}
                  </Text>
                  {!expanded ? (
                    <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                      {description}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
              <RowButton
                label={m(profileCopy.editPrompt)}
                disabled={saving}
                onPress={() => open(expanded ? null : profileDraft(list.library, profile))}
              />
            </View>
            {expanded ? editor : null}
          </Fragment>
        );
      })}

      <GroupedRow
        title={m(profileCopy.add)}
        icon="plus"
        disabled={promptDisabled}
        onPress={() => open(profileDraft(list.library))}
      />
      {draft && !draft.profile ? editor : null}

      {isAutoSelected ? (
        <ChoiceMenuRow
          icon="slider.horizontal.3"
          label={m(profileCopy.paceActionLabel)}
          selected={mixedActionMode ? null : actionMode}
          unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
          disabled={actionModeLocked || saving}
          options={[
            {
              id: "advisory" as const,
              title: profileCopy.paceActionAdvisory,
              description: profileCopy.paceActionAdvisoryDescription,
            },
            {
              id: "auto_downgrade" as const,
              title: profileCopy.paceActionAutoDowngrade,
              description: profileCopy.paceActionAutoDowngradeDescription,
            },
          ]}
          onSelect={(mode) => selectActionMode(mode)}
        />
      ) : null}
    </GroupedSection>
  );
}
