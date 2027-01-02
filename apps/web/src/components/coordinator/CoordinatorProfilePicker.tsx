import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_COORDINATOR_PROFILE_ID } from "@t3tools/contracts/coordinatorProfiles";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  coordinatorProfileList,
  profileCopy,
  profileLabel,
  selectProfile,
  profileSelectionLocked,
  type CoordinatorProfile,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import { useMessages } from "gt-react";
import {
  ChevronUpIcon,
  FlameIcon,
  GaugeIcon,
  LeafIcon,
  ScaleIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { readSidebarLayoutState } from "../../hooks/useSidebarLayoutSync";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { readProjects, useQuietThreadShell } from "../../state/entities";
import {
  readEnvironment,
  readPrimaryEnvironmentId,
  useEnvironmentConnected,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { composerFloatingLayerProps } from "../chat/composerEventScope";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";

const icons = {
  auto: [GaugeIcon, "text-sky-500"],
  economy: [LeafIcon, "text-emerald-600 dark:text-emerald-400"],
  balanced: [ScaleIcon, "text-muted-foreground"],
  turbo: [FlameIcon, "text-orange-500"],
  custom: [SlidersHorizontalIcon, "text-blue-500"],
} as const;

export function ProfileIcon({ profile, small }: { profile: CoordinatorProfile; small?: boolean }) {
  const [Icon, color] = icons[profile.builtin ?? "custom"];
  return (
    <Icon aria-hidden="true" className={`${small ? "size-3" : "size-3.5"} shrink-0 ${color}`} />
  );
}

export function useCoordinatorPicker(ref: ScopedThreadRef | null) {
  const m = useMessages();
  const environmentId = ref?.environmentId ?? null;
  const thread = useQuietThreadShell(ref);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const connected = useEnvironmentConnected(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState<{ ref: ScopedThreadRef; id: string } | null>(null);
  if (!ref || !config || !thread || !environmentId) return null;
  const { current, profiles } = coordinatorProfileList(config.settings, thread.projectId, m);
  const saving =
    pending?.ref.environmentId === environmentId && pending.ref.threadId === ref.threadId;
  const active = (saving && profiles.find((item) => item.id === pending.id)) || current;
  const locked = !writable || !connected || profileSelectionLocked(config, thread.projectId);
  const select = async (id: string) => {
    if (saving || locked || id === current.id) return;
    setPending({ ref, id });
    const result = await update({
      environmentId,
      input: { patch: selectProfile(thread.projectId, current.id, id) },
    });
    setPending(null);
    if (result._tag === "Failure")
      toastManager.add({ type: "error", title: m(profileCopy.failed) });
  };
  return {
    active,
    profiles,
    locked,
    saving,
    select,
    environmentId,
    projectId: thread.projectId,
    label: m(profileLabel(active.name)),
  };
}

export function resolveCoordinatorProfileManageSearch(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
  environmentId: EnvironmentId,
  projectId: ProjectId,
):
  | {
      readonly project: string;
      readonly machine: EnvironmentId;
      readonly checkout?: string;
    }
  | {
      readonly machine: EnvironmentId;
      readonly profileProject: ProjectId;
    } {
  const matchedGroup = groups.find((group) =>
    group.memberProjects.some(
      (member) => member.environmentId === environmentId && member.id === projectId,
    ),
  );
  const matchedMember = matchedGroup?.memberProjects.find(
    (member) => member.environmentId === environmentId && member.id === projectId,
  );
  const sharesEnvironment =
    matchedGroup !== undefined &&
    matchedMember !== undefined &&
    matchedGroup.memberProjects.some(
      (member) =>
        member.environmentId === environmentId &&
        member.physicalProjectKey !== matchedMember.physicalProjectKey,
    );
  return matchedGroup !== undefined
    ? {
        project: matchedGroup.projectKey,
        machine: environmentId,
        ...(sharesEnvironment && matchedMember
          ? { checkout: matchedMember.physicalProjectKey }
          : {}),
      }
    : { machine: environmentId, profileProject: projectId };
}

export function CoordinatorProfileMenu({
  picker,
  resolveManageSearch,
}: {
  picker: NonNullable<ReturnType<typeof useCoordinatorPicker>>;
  resolveManageSearch?: () => ReturnType<typeof resolveCoordinatorProfileManageSearch>;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Menu
      onOpenChangeComplete={(open) => {
        const node = trigger.current;
        const id = node?.getAttribute("aria-controls");
        if (open && node && id)
          node.ownerDocument
            .getElementById(id)
            ?.querySelector<HTMLElement>('[aria-checked="true"]')
            ?.focus({ preventScroll: true });
      }}
    >
      <MenuTrigger
        render={
          <button
            ref={trigger}
            type="button"
            aria-label={picker.label}
            className="flex h-7 max-w-[62%] min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none hover:bg-foreground/[0.09] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-foreground/[0.09] data-popup-open:text-foreground"
          />
        }
      >
        <ProfileIcon profile={picker.active} />
        <span dir="auto" className="truncate">
          {picker.active.name}
        </span>
        <ChevronUpIcon aria-hidden="true" className="size-3 shrink-0" />
      </MenuTrigger>
      <MenuPopup
        side="top"
        align="start"
        className="w-56"
        data-model-picker-option-menu
        {...composerFloatingLayerProps}
      >
        <MenuRadioGroup
          aria-label={picker.label}
          value={picker.active.id}
          onValueChange={(id: string) => void picker.select(id)}
        >
          {picker.profiles.map((profile, index) => (
            <Fragment key={profile.id}>
              {!profile.builtin && picker.profiles[index - 1]?.builtin ? <MenuSeparator /> : null}
              <MenuRadioItem
                value={profile.id}
                disabled={picker.locked || picker.saving}
                closeOnClick
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ProfileIcon profile={profile} />
                  <span dir="auto" className="min-w-0 flex-1 truncate">
                    {profile.name}
                  </span>
                  {profile.id === DEFAULT_COORDINATOR_PROFILE_ID || !profile.builtin ? (
                    <span className="text-xs text-muted-foreground">
                      {m(profile.builtin ? profileCopy.default : profileCopy.custom)}
                    </span>
                  ) : null}
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            </Fragment>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        {picker.locked ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">{m(profileCopy.unavailable)}</p>
        ) : null}
        <MenuItem
          variant="ghost"
          onClick={() => {
            const search = resolveManageSearch
              ? resolveManageSearch()
              : (() => {
                  const sidebarLayout = readSidebarLayoutState();
                  const groups = buildSidebarProjectSnapshots(
                    {
                      projects: readProjects(),
                      settings: {
                        sidebarProjectGroupingMode: sidebarLayout.projectGroupingMode,
                        sidebarProjectGroupingOverrides: sidebarLayout.projectGroupingOverrides,
                      },
                      primaryEnvironmentId: readPrimaryEnvironmentId(),
                      resolveEnvironmentLabel: (id) => readEnvironment(id)?.label ?? null,
                    },
                    m,
                  );
                  return resolveCoordinatorProfileManageSearch(
                    groups,
                    picker.environmentId,
                    picker.projectId,
                  );
                })();
            void navigate({
              to: "/settings/coordinator",
              search,
              hash: "coordinator-profiles",
              hashScrollIntoView: false,
              resetScroll: false,
              state: { settingsTargetHighlight: true },
            });
          }}
        >
          <span className="text-xs text-muted-foreground">{m(profileCopy.manage)}</span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
