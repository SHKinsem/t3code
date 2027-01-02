import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATOR_PROFILE_NAME_LIMIT,
  COORDINATOR_PROMPT_LIMIT,
  DEFAULT_COORDINATOR_PROFILE_ID,
} from "@t3tools/contracts/coordinatorProfiles";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { useSearch } from "@tanstack/react-router";
import {
  confirmProfileDeletion,
  coordinatorProfileList,
  editProfile,
  profileCopy,
  profileDraft,
  type ProfileDraft,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import { useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProfileIcon } from "../coordinator/CoordinatorProfilePicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection, useSettingsControlLock } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

export function CoordinatorProfileSettings() {
  const m = useMessages();
  const setting = useSearchableSetting();
  const { target, environments } = useSettingsScope();
  const project = useSearch({ strict: false, select: (search) => search.profileProject });
  const environment = environments.length === 1 ? environments[0] : undefined;
  if (!environment?.serverConfig) {
    return (
      <SettingsSection
        {...setting("coordinator-profiles")}
        data-whats-new-target="coordinator-profile-selector"
      >
        <SettingsRow
          title={m(environment ? profileCopy.unavailable : profileCopy.chooseEnvironment)}
        />
      </SettingsSection>
    );
  }
  return (
    <ProfileLibrary
      key={environment.environmentId}
      environmentId={environment.environmentId}
      settings={environment.serverConfig.settings}
      projectId={target?.projectId ?? project ?? null}
    />
  );
}

function ProfileLibrary({
  settings,
  environmentId,
  projectId,
}: {
  settings: ServerSettings;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
}) {
  const m = useMessages();
  const setting = useSearchableSetting();
  const lock = useSettingsControlLock({ serverScoped: true, settingKeys: ["coordinatorProfiles"] });
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [failure, setFailure] = useState(false);
  const [saving, setSaving] = useState(false);
  const list = coordinatorProfileList(settings, projectId, m);
  const disabled = !lock.writable || saving;
  const open = (value: ProfileDraft | null) => {
    setFailure(false);
    setDraft(value);
  };
  const save = async (resetOrDelete: boolean) => {
    if (!draft || disabled) return;
    const edit = editProfile(list, draft, resetOrDelete);
    if (!edit.patch || edit.unchanged) return;
    if (
      resetOrDelete &&
      draft.profile &&
      !draft.profile.builtin &&
      !(await ensureLocalApi().dialogs.confirm(m(confirmProfileDeletion(draft.profile.name)), {
        variant: "destructive",
      }))
    )
      return;
    setSaving(true);
    const result = await update({ environmentId, input: { patch: edit.patch } });
    setSaving(false);
    if (result._tag === "Success") open(null);
    else setFailure(true);
  };
  const validation = draft?.dirty ? editProfile(list, draft) : null;
  const editor = draft && (
    <form
      className="space-y-3 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!draft.dirty) setDraft({ ...draft, dirty: true });
        void save(false);
      }}
    >
      {!draft.profile?.builtin ? (
        <label className="block space-y-1 text-xs text-muted-foreground">
          <span>{m(profileCopy.name)}</span>
          <Input
            autoFocus
            value={draft.name}
            maxLength={COORDINATOR_PROFILE_NAME_LIMIT}
            disabled={disabled}
            onChange={(event) => setDraft({ ...draft, dirty: true, name: event.target.value })}
          />
        </label>
      ) : null}
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>{m(profileCopy.prompt)}</span>
        <Textarea
          autoFocus={!!draft.profile?.builtin}
          rows={4}
          value={draft.prompt}
          maxLength={COORDINATOR_PROMPT_LIMIT}
          disabled={disabled}
          onChange={(event) => setDraft({ ...draft, dirty: true, prompt: event.target.value })}
        />
      </label>
      {validation?.error || failure ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {m(validation?.error ?? profileCopy.failed)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {draft.profile ? (
          <div className="me-auto">
            <Button
              type="button"
              variant={draft.profile.builtin ? "ghost" : "destructive"}
              size="sm"
              disabled={
                disabled ||
                (draft.profile.builtin !== undefined &&
                  !list.library.overrides[draft.profile.builtin])
              }
              onClick={() => void save(true)}
            >
              {m(draft.profile.builtin ? profileCopy.reset : profileCopy.remove)}
            </Button>
          </div>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving}
          onClick={() => open(null)}
        >
          {m(profileCopy.cancel)}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={disabled || !validation?.patch || validation.unchanged}
        >
          {m(profileCopy.save)}
        </Button>
      </div>
    </form>
  );
  return (
    <SettingsSection
      {...setting("coordinator-profiles")}
      data-whats-new-target="coordinator-profile-selector"
      description={lock.reason ?? m(profileCopy.description)}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={() => open(profileDraft(list.library))}
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          {m(profileCopy.add)}
        </Button>
      }
    >
      {draft && !draft.profile ? <div className="px-4">{editor}</div> : null}
      {list.profiles.map((profile) => {
        const expanded = profile.id === draft?.profile?.id;
        return (
          <SettingsRow
            key={profile.id}
            className="relative"
            title={
              <button
                type="button"
                className="flex max-w-full cursor-pointer items-center gap-2 text-start after:absolute after:inset-0 after:rounded-xl hover:text-primary"
                disabled={saving}
                aria-expanded={expanded}
                onClick={() => open(expanded ? null : profileDraft(list.library, profile))}
              >
                <ProfileIcon profile={profile} />
                <span className="truncate" dir="auto">
                  {profile.name}
                </span>
                {profile.id === DEFAULT_COORDINATOR_PROFILE_ID || !profile.builtin ? (
                  <span className="text-xs font-normal text-muted-foreground">
                    {m(profile.builtin ? profileCopy.default : profileCopy.custom)}
                  </span>
                ) : null}
              </button>
            }
            description={
              !expanded && (
                <span dir="auto" className="block truncate">
                  {profile.prompt}
                </span>
              )
            }
            control={
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                {list.current.id === profile.id ? (
                  <>
                    <CheckIcon className="size-3.5" />
                    {m(profileCopy.current)}
                  </>
                ) : null}
                {expanded ? (
                  <ChevronDownIcon className="size-4" />
                ) : (
                  <ChevronRightIcon className="size-4" />
                )}
              </span>
            }
          >
            {expanded ? <div className="relative">{editor}</div> : null}
          </SettingsRow>
        );
      })}
    </SettingsSection>
  );
}
