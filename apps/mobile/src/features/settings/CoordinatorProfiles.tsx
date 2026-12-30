import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATOR_PROFILE_NAME_LIMIT,
  COORDINATOR_PROMPT_LIMIT,
} from "@t3tools/contracts/coordinatorProfiles";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useAtomValue } from "@effect/atom-react";
import {
  confirmProfileDeletion,
  coordinatorProfileList,
  editProfile,
  profileCopy,
  profileDraft,
  type ProfileDraft,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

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
}: {
  environmentId: EnvironmentId;
  projectId?: ProjectId | null;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useProfileWriteAccess(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(false);
  if (!config) return <Text>{m(profileCopy.unavailable)}</Text>;
  const list = coordinatorProfileList(config.settings, projectId, m);
  const locked = !canWrite || isManagedSettingPath(config.managedPolicy, "coordinatorProfiles");
  const disabled = saving || locked;
  const open = (value: ProfileDraft | null) => {
    setFailure(false);
    setDraft(value);
  };
  const save = async (remove: boolean) => {
    if (!draft || disabled) return;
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
    <View className="gap-3 px-4 pb-3">
      {!draft.profile?.builtin ? (
        <>
          <Text className="text-sm text-foreground-muted">{m(profileCopy.name)}</Text>
          <TextInput
            accessibilityLabel={m(profileCopy.name)}
            className="rounded-xl bg-screen p-3 text-base text-foreground"
            value={draft.name}
            editable={!disabled}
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
        editable={!disabled}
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
            disabled={disabled || !list.library.overrides[draft.profile.builtin]}
            onPress={() => void save(true)}
          />
        ) : draft.profile ? (
          <Button
            size="compact"
            tone="danger"
            label={m(profileCopy.remove)}
            disabled={disabled}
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
          disabled={disabled || !validation?.patch || validation.unchanged}
          onPress={() => void save(false)}
        />
      </View>
    </View>
  );
  return (
    <SettingsSection
      title={m(profileCopy.title)}
      footer={m(locked ? profileCopy.unavailable : profileCopy.description)}
    >
      <Button
        size="compact"
        tone="text"
        icon="plus"
        label={m(profileCopy.add)}
        disabled={disabled}
        onPress={() => open(profileDraft(list.library))}
      />
      {draft && !draft.profile ? editor : null}
      {list.profiles.map((profile) => {
        const expanded = profile.id === draft?.profile?.id;
        return (
          <View key={profile.id}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              disabled={saving}
              className="gap-1 px-4 py-3"
              onPress={() => open(expanded ? null : profileDraft(list.library, profile))}
            >
              <Text className="font-t3-medium text-foreground">
                {profile.name}
                {profile.id === list.current.id ? " · " + m(profileCopy.current) : ""}
              </Text>
              {!expanded ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                  {profile.prompt}
                </Text>
              ) : null}
            </Pressable>
            {expanded ? editor : null}
          </View>
        );
      })}
    </SettingsSection>
  );
}
