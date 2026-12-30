import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATOR_PROFILE_NAME_LIMIT,
  COORDINATOR_PROMPT_LIMIT,
} from "@t3tools/contracts/coordinatorProfiles";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { environmentPresentations } from "../../state/environments.ts";
import { useAtomValue } from "@effect/atom-react";
import {
  confirmProfileDeletion,
  coordinatorProfileList,
  editProfile,
  profileCopy,
  profileDraft,
  type ProfileDraft,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Fragment, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { Note } from "./controls.tsx";

export function useProfileWriteAccess(environmentId: EnvironmentId) {
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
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
  const theme = useTheme();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useProfileWriteAccess(environmentId);
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(false);
  if (!config) return <Note>{m(profileCopy.unavailable)}</Note>;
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
      layout={{ gap: 10, paddingLeft: 16, paddingRight: 16, paddingBottom: 14 }}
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
                  disabled ||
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
            disabled ||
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
          disabled={disabled || !validation?.patch || validation.unchanged}
          onPress={() => void save(false)}
        />
      </View>
    </View>
  );
  return (
    <GroupedSection
      title={m(profileCopy.title)}
      footer={m(locked ? profileCopy.unavailable : profileCopy.description)}
    >
      <GroupedRow
        title={m(profileCopy.add)}
        icon="plus"
        disabled={disabled}
        onPress={() => open(profileDraft(list.library))}
      />
      {draft && !draft.profile ? editor : null}
      {list.profiles.map((profile) => {
        const expanded = profile.id === draft?.profile?.id;
        return (
          <Fragment key={profile.id}>
            <GroupedRow
              title={profile.name}
              {...(profile.id === list.current.id ? { detail: m(profileCopy.current) } : {})}
              {...(expanded ? {} : { subtitle: profile.prompt.slice(0, 80) })}
              chevron
              disabled={saving}
              onPress={() => open(expanded ? null : profileDraft(list.library, profile))}
            />
            {expanded ? editor : null}
          </Fragment>
        );
      })}
    </GroupedSection>
  );
}
