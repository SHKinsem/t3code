import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2Subagent,
  isTopicCoordinator,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectLibraryItem } from "@t3tools/contracts/projectContext";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  bindAndOpenCoordinatorHub,
  workspaceDestinationFromState,
  openWorkspaceWorker,
  clearCoordinatorDrillInHistoryState,
  coordinatorDrillInFallbackMode,
  coordinatorFileBaseName,
  coordinatorRightPaneModeKey,
  hasCoordinatorDrillIn,
  isCoordinatorDrillInMode,
  isSameCoordinatorRightPaneMode,
  nextCoordinatorRightPaneHistoryState,
  parseCoordinatorRightPaneMode,
  serializeCoordinatorRightPaneMode,
  shouldPushCoordinatorRightPaneMode,
  validateCoordinatorHubSearch,
} from "./coordinatorNavigation";
import { CoordinatorHubScope } from "./CoordinatorHubContext";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Equal from "effect/Equal";
import {
  linkedPendingRequests,
  derivePendingThreadRequests,
  type PendingThreadRequests,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  linkedTopicTasks,
  topicTasks,
  type TopicTask,
} from "@t3tools/client-runtime/state/thread-subagents";
import { useCreateCoordinator, useCreatingCoordinator } from "./useCreateCoordinator";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Link, useLocation, useMatches, useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  BotIcon,
  ChartNoAxesColumnIcon,
  CheckIcon,
  ChevronDownIcon,
  FileDiffIcon,
  GitBranchIcon,
  PanelBottomIcon,
  PanelRightOpenIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TerminalSquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { useComposerDraftModelState } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useThreadActions } from "~/hooks/useThreadActions";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { draftModelSelectionApplies, threadHasStarted } from "~/lib/chatThreadActions";
import { observeResize } from "~/lib/observeResize";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  deriveProviderEntriesByEnvironment,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import {
  readThreadShell,
  useDescendantSubagentShells,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShells,
  useReopenedRemoteTasks,
  useServerConfigs,
} from "~/state/entities";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "~/state/peerLinks";
import { orchestrationEnvironment, useWakeCheckPermittedEnvironments } from "~/state/orchestration";
import { useProjectContextSnapshot } from "~/state/projectContext";
import { usePanelAnimationSettings } from "~/panelAnimations";
import { useDiffPanelStore, type ToolCallDiffTarget } from "~/diffPanelStore";
import { useEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import ChatView from "../ChatView";
import { preloadThreadTerminalDrawer } from "../PersistentThreadTerminals";
import { ProjectFavicon } from "../ProjectFavicon";
import { RelativeTime } from "../RelativeTime";
import { RightPanelSheet } from "../RightPanelSheet";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { ChatTerminalDrawers } from "../chat/ChatTerminalDrawers";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type { ChildPendingThreadSource } from "../chat/ChildThreadUserInputs";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { PopoverCreateHandle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle";
import {
  COORDINATOR_FAMILY_MOUNT_CONCURRENCY,
  MAX_MOUNTED_COORDINATOR_FAMILIES,
  createCoordinatorFamilyMountController,
  decodeProjectKeyParam,
  deriveProjectWorkerCards,
  groupWorkerCardsByColumn,
  isHardReadOnlyCoordinatorProvider,
  isThreadInProjectMembers,
  resolveCoordinatorLibraryFilePreviewTarget,
  resolveCoordinatorProviderCandidate,
  resolveDelegatedCoordinatorDestination,
  resolveProjectCoordinatorThread,
  selectCoordinatorFamilyMountTargets,
  selectProjectCoordinatorThreads,
  stripCoordinatorTitlePrefix,
  type CoordinatorFilePreviewTarget,
  type CoordinatorSubagentsSource,
  type CoordinatorWorkerCardModel,
  type RemoteCoordinatorDestination,
} from "./coordinatorHub.logic";
import { DeleteCoordinatorDialog } from "./DeleteCoordinatorDialog";
import { RenameCoordinatorDialog, type RenameCoordinatorTarget } from "./RenameCoordinatorDialog";
import {
  persistProjectCoordinatorBinding,
  useMemberCoordinatorSyncState,
  useResolvedCoordinatorBindings,
} from "./coordinatorBindingSync";
import {
  clampCoordinatorBoardWidth,
  DEFAULT_COORDINATOR_BOARD_WIDTH_PX,
  useCoordinatorHubStore,
} from "./coordinatorHubStore";
import { CoordinatorKanbanWall, type CoordinatorRightPaneMode } from "./CoordinatorKanbanWall";
import {
  resolveCoordinatorBoardVisibleMemberKeys,
  resolveQuickLaunchHostDelegateEnvironment,
  selectCoordinatorBoardProjectThreads,
} from "./coordinatorQuickLaunch.logic";
import { HubCloudEnvironment } from "../settings/ProjectCloudEnvSettings";
import { CoordinatorRolloverControls } from "./CoordinatorRolloverControls";
import { useCoordinatorTerminal } from "./useCoordinatorTerminal";

const EMPTY_QUICK_LAUNCHED_KEYS: ReadonlyArray<string> = [];

const topicTasksAtom = Atom.family(
  (
    sources: readonly {
      readonly ref: ScopedThreadRef;
      readonly via: EnvironmentId | null;
    }[],
  ) =>
    Atom.make((get) => {
      const result = new Map<string, readonly TopicTask[]>();
      for (const { ref, via } of sources) {
        const key = scopedThreadKey(ref);
        if (via === null) {
          result.set(key, topicTasks(ref, get(environmentThreadDetails.subagentsSourceAtom(ref))));
        } else {
          const target = { environmentId: via, input: ref };
          const live = get(peerLinkEnvironment.threadView(target));
          const view = AsyncResult.isSuccess(live)
            ? live.value
            : get(peerLinkEnvironment.lastThreadView(target));
          result.set(key, linkedTopicTasks(ref, view, !AsyncResult.isSuccess(live)));
        }
      }
      return result;
    }).pipe(Atom.withEquality(Equal.equals)),
);

function ProviderBadgeIcon(props: {
  readonly entry: ProviderInstanceEntry | undefined;
  readonly className?: string;
}) {
  if (!props.entry) {
    return (
      <BotIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 text-muted-foreground", props.className)}
      />
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={props.entry.driverKind}
      displayName={props.entry.displayName}
      accentColor={props.entry.accentColor}
      acpRegistryAgentId={props.entry.acpRegistryAgentId}
      acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
      size="compact"
      iconClassName={cn("size-3.5 shrink-0", props.className)}
      className="z-auto"
    />
  );
}

export function ProjectCoordinatorHubPage(props: {
  readonly projectKey: string;
  readonly background?: boolean;
}) {
  const background = props.background === true;
  const gt = useGT();
  const messages = useMessages();
  const [usageHandle] = useState(PopoverCreateHandle);
  const navigate = useNavigate();
  const router = useRouter();
  const decodedProjectKey = decodeProjectKeyParam(props.projectKey);
  const projectGroups = useSidebarProjectGroups();
  const projectGroup =
    projectGroups.find(
      (candidate) =>
        candidate.projectKey === decodedProjectKey || candidate.projectKey === props.projectKey,
    ) ?? null;

  const allThreads = useQuietThreadShells();
  const allProjects = useProjects();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();

  const coordinatorBindings = useResolvedCoordinatorBindings(projectGroups);
  const storedBinding = projectGroup
    ? (coordinatorBindings[projectGroup.projectKey] ?? null)
    : null;
  const { liveServerBinding, memberServerConfigsLoaded } = useMemberCoordinatorSyncState(
    projectGroup?.memberProjectRefs ?? [],
  );
  const preferredProviderInstanceId = useCoordinatorHubStore(
    (state) => state.preferredProviderInstanceId,
  );
  const mediaMd = useMediaQuery("md");
  const { durationMs: panelAnimationDurationMs } = usePanelAnimationSettings();
  const [insetElement, setInsetElement] = useState<HTMLElement | null>(null);
  const [insetWidth, setInsetWidth] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks SidebarInset width to dock or sheet-collapse the worker board without crushing the chat pane
  useEffect(() => {
    if (!insetElement) return;
    return observeResize(insetElement, () => {
      const nextWidth = Math.round(insetElement.getBoundingClientRect().width);
      if (nextWidth > 0) setInsetWidth(nextWidth);
    });
  }, [insetElement]);

  const boardFits = insetWidth !== null ? insetWidth >= 700 : mediaMd;
  const boardOpen = useCoordinatorHubStore((state) =>
    projectGroup ? (state.boardOpenByProjectKey[projectGroup.projectKey] ?? true) : true,
  );
  const currentProjectKey = projectGroup?.projectKey ?? null;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetProjectKey, setSheetProjectKey] = useState<string | null>(currentProjectKey);
  if (sheetProjectKey !== currentProjectKey) {
    setSheetProjectKey(currentProjectKey);
    if (sheetOpen) setSheetOpen(false);
  }
  if (boardFits && sheetOpen) {
    setSheetOpen(false);
  }
  const boardDocked = boardOpen && boardFits;
  const storedBoardScope = useCoordinatorHubStore((state) =>
    projectGroup ? (state.boardScopeByProjectKey[projectGroup.projectKey] ?? null) : null,
  );
  const quickLaunchedThreadKeysList = useCoordinatorHubStore((state) =>
    currentProjectKey
      ? (state.quickLaunchedThreadKeysByProjectKey[currentProjectKey] ?? EMPTY_QUICK_LAUNCHED_KEYS)
      : EMPTY_QUICK_LAUNCHED_KEYS,
  );
  const boardWidthPx = useCoordinatorHubStore((state) => state.boardWidthPx);

  const routeSearch = useMatches({
    select: (matches) => {
      const match = matches.find(
        (candidate) => candidate.routeId === "/_chat/coordinator/$projectKey",
      );
      return match ? validateCoordinatorHubSearch(match.search as Record<string, unknown>) : null;
    },
  });
  const routeRightPaneMode = routeSearch ? parseCoordinatorRightPaneMode(routeSearch) : null;
  const [retainedRightPaneMode, setRetainedRightPaneMode] = useState<CoordinatorRightPaneMode>(
    () => routeRightPaneMode ?? { kind: "board" },
  );
  if (
    !background &&
    routeRightPaneMode !== null &&
    !isSameCoordinatorRightPaneMode(retainedRightPaneMode, routeRightPaneMode)
  ) {
    setRetainedRightPaneMode(routeRightPaneMode);
  }
  const rightPaneMode =
    background || routeRightPaneMode === null ? retainedRightPaneMode : routeRightPaneMode;

  const workerKey =
    rightPaneMode.kind === "thread" ? scopedThreadKey(rightPaneMode.workerRef) : null;
  const locationKey = useLocation({ select: (location) => location.state.__TSR_key });
  const sheetEntry = workerKey && !boardFits && !background ? locationKey : null;
  const [shownEntry, setShownEntry] = useState<string | null | undefined>(null);
  if (sheetEntry !== shownEntry) {
    setShownEntry(sheetEntry);
    if (sheetEntry) setSheetOpen(true);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal a worker deep link even if this project's board was collapsed on the previous visit
  useEffect(() => {
    if (!workerKey || !currentProjectKey || background || !boardFits) return;
    const store = useCoordinatorHubStore.getState();
    if (store.boardOpenByProjectKey[currentProjectKey] === false)
      store.setBoardOpen(currentProjectKey, true);
  }, [workerKey, currentProjectKey, boardFits, background]);
  const setRightPaneMode = (nextMode: CoordinatorRightPaneMode) => {
    if (background) return;
    setRetainedRightPaneMode(nextMode);
    const shouldPush = shouldPushCoordinatorRightPaneMode(rightPaneMode, nextMode);
    void navigate({
      to: "/coordinator/$projectKey",
      params: { projectKey: props.projectKey },
      search: serializeCoordinatorRightPaneMode(nextMode),
      state: shouldPush
        ? {
            coordinatorDrillIn: {
              projectKey: props.projectKey,
              modeKey: coordinatorRightPaneModeKey(nextMode),
            },
          }
        : (previousState) =>
            nextCoordinatorRightPaneHistoryState(previousState, {
              projectKey: props.projectKey,
              currentMode: rightPaneMode,
              nextMode,
            }),
      replace: !shouldPush,
    });
  };

  const handleBackFromDrillIn = () => {
    if (background || !isCoordinatorDrillInMode(rightPaneMode)) return;
    if (hasCoordinatorDrillIn(router.state.location.state, props.projectKey, rightPaneMode)) {
      router.history.back();
      return;
    }
    const fallbackMode = coordinatorDrillInFallbackMode(rightPaneMode);
    setRetainedRightPaneMode(fallbackMode);
    void navigate({
      to: "/coordinator/$projectKey",
      params: { projectKey: props.projectKey },
      search: serializeCoordinatorRightPaneMode(fallbackMode),
      state: clearCoordinatorDrillInHistoryState,
      replace: true,
    });
  };
  const creatingCoordinator = useCreatingCoordinator(projectGroup?.projectKey);
  const [stoppingCardId, setStoppingCardId] = useState<string | null>(null);
  const [wakingCardIds, setWakingCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [setupChoice, setSetupChoice] = useState<{ projectKey: string; instanceId: string } | null>(
    null,
  );
  const [softBannerDismissedKey, setSoftBannerDismissedKey] = useState<string | null>(null);
  const [coordinatorMenuOpen, setCoordinatorMenuOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RenameCoordinatorTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EnvironmentThreadShell | null>(null);
  const [deletingCoordinator, setDeletingCoordinator] = useState(false);
  const [cachedSubagentsState, setCachedSubagentsState] = useState<{
    readonly projectKey: string | null;
    readonly byKey: ReadonlyMap<string, CoordinatorSubagentsSource>;
  }>(() => ({ projectKey: currentProjectKey, byKey: new Map() }));

  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...providersByEnvironment.entries()].map(([environmentId, providers]) => {
      const settings = serverConfigs.get(environmentId)?.settings;
      return settings === undefined
        ? ([environmentId, providers] as const)
        : ([environmentId, providers, settings] as const);
    }),
  );

  const memberKeys = new Set(
    (projectGroup?.memberProjects ?? []).map((member) => `${member.environmentId}:${member.id}`),
  );
  const projectThreads = allThreads.filter((thread) =>
    isThreadInProjectMembers(thread, memberKeys),
  );
  const allThreadShellByKey = new Map(
    allThreads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );

  const coordinatorThread = resolveProjectCoordinatorThread({
    projectThreads,
    storedBinding,
    providerEntriesByEnvironment,
  });
  const projectCoordinatorThreads = selectProjectCoordinatorThreads({
    projectThreads,
    storedBinding,
    providerEntriesByEnvironment,
  });
  const coordinatorRef = coordinatorThread
    ? scopeThreadRef(coordinatorThread.environmentId, coordinatorThread.id)
    : null;
  const familyMountTargetsKey = background
    ? ""
    : selectCoordinatorFamilyMountTargets({
        activeCoordinatorRef: coordinatorRef,
        projectCoordinators: projectCoordinatorThreads,
        maxCount: MAX_MOUNTED_COORDINATOR_FAMILIES,
      })
        .map(scopedThreadKey)
        .join("\n");
  const familyMountControllerRef = useRef<ReturnType<
    typeof createCoordinatorFamilyMountController
  > | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds bounded threadFamilies.mount handles in appAtomRegistry for active project Coordinators until unmount
  useEffect(() => {
    const controller = createCoordinatorFamilyMountController({
      mount: (ref) => threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId),
      readState: (ref) =>
        threadFamilyRead(
          appAtomRegistry.get(threadFamilies.familyAtom(ref.environmentId, ref.threadId)),
        ),
      subscribeState: (ref, listener) =>
        appAtomRegistry.subscribe(
          threadFamilies.familyAtom(ref.environmentId, ref.threadId),
          (result) => listener(threadFamilyRead(result)),
        ),
      maxCount: MAX_MOUNTED_COORDINATOR_FAMILIES,
      maxConcurrency: COORDINATOR_FAMILY_MOUNT_CONCURRENCY,
    });
    familyMountControllerRef.current = controller;
    return () => {
      controller.dispose();
      if (familyMountControllerRef.current === controller) {
        familyMountControllerRef.current = null;
      }
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs the bounded threadFamilies.mount target list into appAtomRegistry when project Coordinators change
  useEffect(() => {
    const targets =
      familyMountTargetsKey === ""
        ? []
        : familyMountTargetsKey.split("\n").flatMap((key) => {
            const ref = parseScopedThreadKey(key);
            return ref === null ? [] : [ref];
          });
    familyMountControllerRef.current?.sync(targets);
  }, [familyMountTargetsKey]);
  const serverBackfillAttemptedRef = useRef<string | null>(null);
  const [removedCoordinatorKeys, setRemovedCoordinatorKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep local cache aligned with live server binding and backfill pre-upgrade or initial bindings once member configs and sessions are ready
  useEffect(() => {
    if (background || !currentProjectKey || !projectGroup || creatingCoordinator) return;
    const store = useCoordinatorHubStore.getState();
    if (liveServerBinding !== null) {
      serverBackfillAttemptedRef.current = null;
      if (Object.hasOwn(store.pendingCoordinatorByProjectKey, currentProjectKey)) return;
      const liveServerKey = scopedThreadKey(
        scopeThreadRef(liveServerBinding.environmentId, liveServerBinding.threadId),
      );
      if (removedCoordinatorKeys.has(liveServerKey)) return;
      const liveServerShell = allThreadShellByKey.get(liveServerKey);
      if (
        liveServerShell !== undefined &&
        (liveServerShell.deletedAt !== null || liveServerShell.archivedAt !== null)
      ) {
        return;
      }
      const local = store.coordinatorByProjectKey[currentProjectKey];
      if (
        local?.environmentId !== liveServerBinding.environmentId ||
        local.threadId !== liveServerBinding.threadId
      ) {
        store.setProjectCoordinator(currentProjectKey, liveServerBinding);
      }
      return;
    }
    if (!coordinatorRef) return;
    const coordinatorRefKey = scopedThreadKey(coordinatorRef);
    if (removedCoordinatorKeys.has(coordinatorRefKey)) return;
    if (memberServerConfigsLoaded) {
      if (Object.hasOwn(store.pendingCoordinatorByProjectKey, currentProjectKey)) return;
      const attemptKey = `${currentProjectKey}:${coordinatorRef.environmentId}:${coordinatorRef.threadId}`;
      if (serverBackfillAttemptedRef.current === attemptKey) return;
      serverBackfillAttemptedRef.current = attemptKey;
      void persistProjectCoordinatorBinding({
        projectKey: currentProjectKey,
        memberProjectRefs: projectGroup.memberProjectRefs,
        threadRef: coordinatorRef,
      });
      return;
    }
    if (!store.coordinatorByProjectKey[currentProjectKey]) {
      store.setProjectCoordinator(currentProjectKey, coordinatorRef);
    }
  }, [
    background,
    currentProjectKey,
    projectGroup,
    liveServerBinding,
    memberServerConfigsLoaded,
    coordinatorRef,
    creatingCoordinator,
    allThreadShellByKey,
    removedCoordinatorKeys,
  ]);
  const openRightBoard = () => {
    if (boardFits) {
      if (projectGroup) {
        useCoordinatorHubStore.getState().setBoardOpen(projectGroup.projectKey, true);
      }
    } else {
      setSheetOpen(true);
    }
  };
  const coordinatorKey = coordinatorRef ? scopedThreadKey(coordinatorRef) : null;
  const coordinatorProjection = useQuietThreadProjection(coordinatorRef)?.projection ?? null;
  const descendantSubagents = useDescendantSubagentShells(coordinatorRef);
  const reopenedRemoteTaskIds = useReopenedRemoteTasks(coordinatorRef);
  const activeCoordinatorSubagents = coordinatorProjection?.subagents ?? null;
  if (cachedSubagentsState.projectKey !== currentProjectKey) {
    setCachedSubagentsState({ projectKey: currentProjectKey, byKey: new Map() });
  } else if (
    coordinatorRef !== null &&
    coordinatorKey !== null &&
    activeCoordinatorSubagents !== null &&
    cachedSubagentsState.byKey.get(coordinatorKey)?.subagents !== activeCoordinatorSubagents
  ) {
    const nextByKey = new Map(cachedSubagentsState.byKey);
    nextByKey.set(coordinatorKey, {
      coordinatorRef,
      subagents: activeCoordinatorSubagents,
    });
    setCachedSubagentsState({ projectKey: currentProjectKey, byKey: nextByKey });
  }
  const additionalCoordinatorSubagents =
    cachedSubagentsState.projectKey === currentProjectKey
      ? [...cachedSubagentsState.byKey.values()]
      : [];

  const primaryProject = projectGroup?.memberProjects[0] ?? null;
  const targetEnvironmentId =
    coordinatorThread?.environmentId ?? primaryProject?.environmentId ?? null;
  const targetProjectId = coordinatorThread?.projectId ?? primaryProject?.id ?? null;
  const cloudMember = projectGroup?.memberProjects.find(
    (member) => member.id === targetProjectId && member.environmentId === targetEnvironmentId,
  );
  const projectContextQuery = useProjectContextSnapshot(
    targetEnvironmentId !== null && targetProjectId !== null
      ? { environmentId: targetEnvironmentId, projectId: targetProjectId }
      : null,
  );
  const canOperate = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope);
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const wakeCheckEnvironmentIds = useWakeCheckPermittedEnvironments(environments);
  const ownEnvironmentsById = new Map(
    environments.map((env) => [
      env.environmentId,
      { label: env.label, connected: env.connection.phase === "connected" },
    ]),
  );
  const linkedEnvironmentLabels = useLinkedEnvironments(targetEnvironmentId);

  const creationEnvironmentId = primaryProject?.environmentId;
  const canCreate = useEnvironmentScope(
    creationEnvironmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const environmentProviders = creationEnvironmentId
    ? (providersByEnvironment.get(creationEnvironmentId) ?? [])
    : [];
  const environmentSettings =
    (creationEnvironmentId ? serverConfigs.get(creationEnvironmentId)?.settings : undefined) ??
    DEFAULT_SERVER_SETTINGS;
  const explicitInstanceId =
    setupChoice?.projectKey === props.projectKey ? setupChoice.instanceId : null;
  const providerCandidate = resolveCoordinatorProviderCandidate({
    providers: environmentProviders,
    settings: environmentSettings,
    projectId: primaryProject?.id ?? null,
    explicitInstanceId,
    preferredInstanceId: preferredProviderInstanceId,
  });

  const coordinatorDraftModel = useComposerDraftModelState(coordinatorRef);
  const effectiveCoordinatorInstanceId =
    coordinatorThread !== null
      ? draftModelSelectionApplies(coordinatorDraftModel, threadHasStarted(coordinatorThread)) &&
        coordinatorDraftModel.activeProvider !== null
        ? coordinatorDraftModel.activeProvider
        : coordinatorThread.modelSelection.instanceId
      : null;
  const activeCoordinatorProviderEntry =
    coordinatorThread !== null && effectiveCoordinatorInstanceId !== null
      ? providerEntriesByEnvironment
          .get(coordinatorThread.environmentId)
          ?.get(effectiveCoordinatorInstanceId)
      : undefined;
  const activeCoordinatorIsHardReadOnly = isHardReadOnlyCoordinatorProvider(
    activeCoordinatorProviderEntry,
  );

  // A callback only identifies the child. Read the live requests to discard resolved or replayed notices.
  const canReadLinked = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationReadScope);
  const topicRefs = new Map<string, ScopedThreadRef>();
  if (canReadLinked) {
    if (coordinatorRef) {
      for (const task of coordinatorProjection?.subagents ?? []) {
        if (!task.assignment?.topic || task.assignment.depth !== 1) continue;
        const ref = task.remoteChild
          ? scopeThreadRef(task.remoteChild.environmentId, task.remoteChild.threadId)
          : task.childThreadId && scopeThreadRef(coordinatorRef.environmentId, task.childThreadId);
        if (ref) topicRefs.set(scopedThreadKey(ref), ref);
      }
    }
    for (const source of additionalCoordinatorSubagents) {
      for (const task of source.subagents) {
        if (!task.assignment?.topic || task.assignment.depth !== 1) continue;
        const ref = task.remoteChild
          ? scopeThreadRef(task.remoteChild.environmentId, task.remoteChild.threadId)
          : task.childThreadId &&
            scopeThreadRef(source.coordinatorRef.environmentId, task.childThreadId);
        if (ref) topicRefs.set(scopedThreadKey(ref), ref);
      }
    }
    for (const thread of projectThreads) {
      if (thread.deletedAt || thread.archivedAt || !isTopicCoordinator(thread)) continue;
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      topicRefs.set(scopedThreadKey(ref), ref);
    }
  }
  const topicSources = [...topicRefs.keys()].sort().flatMap((key) => {
    const ref = topicRefs.get(key)!;
    if (!targetEnvironmentId) return [];
    const mode = resolveLinkedThreadOpen({
      environmentId: ref.environmentId,
      viaEnvironmentId: targetEnvironmentId,
      own: ownEnvironmentsById.get(ref.environmentId),
      linked: linkedEnvironmentLabels.has(ref.environmentId),
    });
    return mode === "unavailable"
      ? []
      : [{ ref, via: mode === "direct" ? null : targetEnvironmentId }];
  });
  const topics = useAtomValue(topicTasksAtom(topicSources));
  const linkedTargets = new Map<string, ScopedThreadRef>();
  const nestedTargets = new Map<string, OrchestrationV2Subagent>();
  for (const tasks of topics.values()) {
    for (const task of tasks) {
      const parent = task.assignment?.parent;
      if (!parent) continue;
      const ref = task.remoteChild
        ? scopeThreadRef(task.remoteChild.environmentId, task.remoteChild.threadId)
        : task.childThreadId && scopeThreadRef(parent.environmentId, task.childThreadId);
      if (
        !ref ||
        task.result !== null ||
        ownEnvironmentsById.has(ref.environmentId) ||
        !linkedEnvironmentLabels.has(ref.environmentId)
      )
        continue;
      const key = scopedThreadKey(ref);
      nestedTargets.set(key, task);
      linkedTargets.set(key, ref);
    }
  }
  if (canReadLinked && coordinatorProjection && linkedEnvironmentLabels.size) {
    const notified = new Set(
      coordinatorProjection.messages.flatMap(({ id, notification }) =>
        (id.startsWith("message:remote-approval:") || id.startsWith("message:remote-question:")) &&
        notification?.source.kind === "delegated_task"
          ? notification.source.taskIds
          : [],
      ),
    );
    for (const task of coordinatorProjection.subagents) {
      const remote = task.remoteChild;
      if (
        !remote ||
        task.result !== null ||
        (!notified.has(task.id) && !task.pendingQuestions?.length) ||
        ownEnvironmentsById.has(remote.environmentId) ||
        !linkedEnvironmentLabels.has(remote.environmentId)
      )
        continue;
      const ref = scopeThreadRef(remote.environmentId, remote.threadId);
      linkedTargets.set(scopedThreadKey(ref), ref);
    }
  }
  const linkedPending = useAtomValue(
    Atom.make((get) => {
      const requests = new Map<string, PendingThreadRequests>();
      if (!targetEnvironmentId) return requests;
      for (const [key, input] of linkedTargets) {
        const synced =
          nestedTargets.get(key)?.pendingQuestions ??
          coordinatorProjection?.subagents.find(
            (task) =>
              task.remoteChild?.environmentId === input.environmentId &&
              task.remoteChild.threadId === input.threadId &&
              task.result === null,
          )?.pendingQuestions;
        const result = get(
          peerLinkEnvironment.threadView({ environmentId: targetEnvironmentId, input }),
        );
        const projection =
          AsyncResult.isSuccess(result) && !result.value.error
            ? result.value.thread.projection
            : undefined;
        const pending = linkedPendingRequests(
          synced,
          projection ? derivePendingThreadRequests(projection) : undefined,
        );
        if (pending.approvals.length || pending.userInputs.length) requests.set(key, pending);
      }
      return requests;
    }).pipe(Atom.withEquality(Equal.equals)),
  );

  const dispatchedCards = deriveProjectWorkerCards({
    scope: "coordinator",
    coordinatorThread,
    coordinatorProjection,
    projectCoordinators: projectCoordinatorThreads,
    additionalCoordinatorSubagents,
    descendantSubagents,
    topics,
    projectThreads,
    allThreadShellByKey,
    hostEnvironmentId: targetEnvironmentId,
    ownEnvironmentsById,
    linkedEnvironmentLabels,
    linkedPending,
    reopenedRemoteTaskIds,
  });
  const workerModels = new Map<string, string | null>();
  for (const card of dispatchedCards) {
    if (
      card.providerInstanceId &&
      (!card.threadRef || card.threadRef.environmentId === targetEnvironmentId) &&
      (!workerModels.has(card.providerInstanceId) || card.active)
    ) {
      workerModels.set(card.providerInstanceId, card.modelSlug);
    }
  }
  const hostDefaultDelegateEnvironment = projectGroup
    ? resolveQuickLaunchHostDelegateEnvironment({
        memberProjects: projectGroup.memberProjects,
        hostEnvironmentId: targetEnvironmentId,
        hostProjectId: targetProjectId,
        serverConfigs,
      })
    : null;
  const boardMemberKeys = resolveCoordinatorBoardVisibleMemberKeys({
    memberProjects: projectGroup?.memberProjects ?? [],
    defaultDelegateEnvironment: hostDefaultDelegateEnvironment,
  });
  const quickLaunchedThreadKeys =
    quickLaunchedThreadKeysList.length > 0 ? new Set(quickLaunchedThreadKeysList) : undefined;
  const allProjectBoardThreads = selectCoordinatorBoardProjectThreads({
    allThreads,
    boardMemberKeys,
    quickLaunchedThreadKeys,
  });
  const allProjectCards = deriveProjectWorkerCards({
    scope: "project",
    coordinatorThread,
    coordinatorProjection,
    projectCoordinators: projectCoordinatorThreads,
    additionalCoordinatorSubagents,
    descendantSubagents,
    topics,
    projectThreads: allProjectBoardThreads,
    allThreadShellByKey,
    hostEnvironmentId: targetEnvironmentId,
    ownEnvironmentsById,
    linkedEnvironmentLabels,
    linkedPending,
    reopenedRemoteTaskIds,
  });

  const effectiveBoardScope =
    storedBoardScope ?? (dispatchedCards.length > 0 ? "coordinator" : "project");
  const visibleCards = effectiveBoardScope === "coordinator" ? dispatchedCards : allProjectCards;
  const visibleGroups = groupWorkerCardsByColumn(visibleCards);

  const createCoordinator = useCreateCoordinator();
  const { archiveThread, deleteThread } = useThreadActions();
  const interruptTurnCommand = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const wakeCheckCommand = useAtomCommand(orchestrationEnvironment.wakeCheckThread, {
    reportFailure: false,
  });

  const resolveRemoteCoordinator = (input: {
    readonly workerRef: ScopedThreadRef;
    readonly delegatedFrom: OrchestrationV2DelegatedFrom | null;
    readonly fallbackLabel?: string | null;
  }): RemoteCoordinatorDestination | null => {
    const delegatedFrom = input.delegatedFrom;
    if (!delegatedFrom) return null;
    const parentShell =
      allThreadShellByKey.get(
        scopedThreadKey(scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId)),
      ) ?? null;
    return resolveDelegatedCoordinatorDestination({
      delegatedFrom,
      currentEnvironmentId: input.workerRef.environmentId,
      fallbackEnvironmentLabel: input.fallbackLabel,
      parentShell,
      ownEnvironmentsById,
      linkedEnvironmentLabels,
      projectGroups,
      bindings: coordinatorBindings,
    });
  };

  const handleJumpToRemoteCoordinator = (
    destination: RemoteCoordinatorDestination,
    viaEnvironmentId: EnvironmentId,
  ) => {
    const own = ownEnvironmentsById.get(destination.environmentId);
    const openMode = resolveLinkedThreadOpen({
      environmentId: destination.environmentId,
      viaEnvironmentId,
      own,
      linked: linkedEnvironmentLabels.has(destination.environmentId),
    });
    const destRef = scopeThreadRef(destination.environmentId, destination.threadId);
    if (destination.hubProjectKey !== null && destination.isCoordinator) {
      bindAndOpenCoordinatorHub(navigate, {
        projectKey: destination.hubProjectKey,
        threadRef: destRef,
      });
      return;
    }
    if (openMode === "direct" || openMode === "linked") {
      handleInspectBubbledThread(destRef);
      return;
    }
    toastManager.add({
      type: "info",
      title: gt`Connect to ${{ label: destination.environmentLabel }} to open its Coordinator`,
    });
  };

  const handleInspectBubbledThread = (
    threadRef: ScopedThreadRef,
    delegatedFrom?: OrchestrationV2DelegatedFrom | null,
  ) => {
    const threadShell =
      allThreadShellByKey.get(scopedThreadKey(threadRef)) ?? readThreadShell(threadRef);
    const destination = workspaceDestinationFromState({ threadRef, threadShell, delegatedFrom });
    if (destination.kind === "coordinator") {
      bindAndOpenCoordinatorHub(navigate, destination);
      if (!boardFits) setSheetOpen(false);
      return;
    }
    if (destination.kind === "worker" && destination.projectKey !== currentProjectKey) {
      openWorkspaceWorker(navigate, destination);
      return;
    }
    openRightBoard();
    setRightPaneMode({ kind: "thread", workerRef: threadRef });
  };

  const openWorker = useStableCallback(handleInspectBubbledThread);
  const [fileRevealRequestId, setFileRevealRequestId] = useState(0);
  const openFile = useStableCallback(
    (ref: ScopedThreadRef, filePath: string, line?: number | null) => {
      openRightBoard();
      if (line != null) setFileRevealRequestId((id) => id + 1);
      setRightPaneMode({
        kind: "file",
        environmentId: ref.environmentId,
        threadId: ref.threadId,
        filePath,
        fileLine: line ?? undefined,
        title: coordinatorFileBaseName(filePath),
        returnPane: "board",
      });
    },
  );

  const libraryEnvironments = environments.map((env) => ({
    id: env.environmentId,
    label: env.label,
  }));

  const resolveFilePreviewTarget = (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | null;
    readonly threadShell: EnvironmentThreadShell | null;
  }): CoordinatorFilePreviewTarget | null =>
    resolveCoordinatorLibraryFilePreviewTarget({
      environmentId: input.environmentId,
      threadId: input.threadId,
      threadShell: input.threadShell,
      connected: ownEnvironmentsById.get(input.environmentId)?.connected === true,
      projectGroup,
      allProjects,
      allThreadShellByKey,
      projectThreads,
      coordinatorRef,
    });

  const handleOpenLibraryThread = (item: ProjectLibraryItem) => {
    const envId = item.environmentId ?? targetEnvironmentId;
    if (envId === null || item.threadId === null) return;
    const ref = scopeThreadRef(envId, item.threadId);
    handleInspectBubbledThread(ref);
  };

  const handleOpenLibraryFile = (item: ProjectLibraryItem) => {
    if (item.filePath === null) return;
    const itemEnvId = item.environmentId ?? targetEnvironmentId;
    const itemThreadRef =
      itemEnvId !== null && item.threadId !== null
        ? scopeThreadRef(itemEnvId, item.threadId)
        : null;
    const itemThreadShell =
      itemThreadRef !== null
        ? (allThreadShellByKey.get(scopedThreadKey(itemThreadRef)) ??
          readThreadShell(itemThreadRef))
        : null;
    if (
      itemEnvId !== null &&
      resolveFilePreviewTarget({
        environmentId: itemEnvId,
        threadId: item.threadId,
        threadShell: itemThreadShell,
      }) !== null
    ) {
      openRightBoard();
      setRightPaneMode({
        kind: "file",
        environmentId: itemEnvId,
        ...(item.threadId !== null ? { threadId: item.threadId } : {}),
        filePath: item.filePath,
        title: item.title.trim() || coordinatorFileBaseName(item.filePath),
        returnPane: rightPaneMode.kind === "library" ? "library" : "board",
      });
      return;
    }
    void navigator.clipboard?.writeText(item.filePath);
    toastManager.add({
      type: "info",
      title: gt`Copied remote file path`,
      description: item.filePath,
    });
  };

  const projectCoordinatorKeys = new Set(
    projectCoordinatorThreads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ),
  );
  const extraBubbledThreads: ReadonlyArray<ChildPendingThreadSource> = (() => {
    const byKey = new Map<string, ChildPendingThreadSource>();
    const consider = (thread: (typeof projectThreads)[number]) => {
      if (thread.deletedAt !== null || thread.archivedAt !== null) return;
      if (!thread.hasPendingApprovals && !thread.hasPendingUserInput) return;
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const key = scopedThreadKey(ref);
      if ((coordinatorKey !== null && key === coordinatorKey) || projectCoordinatorKeys.has(key)) {
        return;
      }
      if (byKey.has(key)) return;
      byKey.set(key, {
        thread: ref,
        title: thread.title,
        hasPendingApprovals: thread.hasPendingApprovals,
        hasPendingUserInput: thread.hasPendingUserInput,
      });
    };
    for (const thread of projectThreads) consider(thread);
    for (const [key, task] of nestedTargets) {
      const pending = linkedPending.get(key);
      const thread = linkedTargets.get(key);
      if (!pending || !thread || !targetEnvironmentId) continue;
      byKey.set(key, {
        thread,
        title: task.title ?? task.prompt,
        hasPendingApprovals: pending.approvals.length > 0,
        hasPendingUserInput: pending.userInputs.length > 0,
        linked: {
          via: targetEnvironmentId,
          label: linkedEnvironmentLabels.get(thread.environmentId) ?? thread.environmentId,
          pending,
        },
      });
    }
    for (const card of dispatchedCards) {
      if (card.childShell !== null) consider(card.childShell);
      if (!card.threadRef || !targetEnvironmentId) continue;
      const key = scopedThreadKey(card.threadRef);
      const pending = linkedPending.get(key);
      if (pending) {
        byKey.set(key, {
          thread: card.threadRef,
          title: card.title,
          hasPendingApprovals: pending.approvals.length > 0,
          hasPendingUserInput: pending.userInputs.length > 0,
          linked: {
            via: targetEnvironmentId,
            label: card.remoteEnvironmentLabel ?? card.threadRef.environmentId,
            pending,
          },
        });
      }
    }
    return [...byKey.values()];
  })();

  const handleCreateCoordinatorThread = async () => {
    if (!projectGroup || !primaryProject || creatingCoordinator || !canCreate) return;
    const modelSelection = providerCandidate.defaultModelSelection;

    if (!modelSelection) {
      toastManager.add({
        type: "error",
        title: gt`No enabled provider available`,
        description: gt`Enable Antigravity or another provider in Settings → Providers first.`,
      });
      return;
    }

    if (await createCoordinator(projectGroup, modelSelection)) {
      if (explicitInstanceId === modelSelection.instanceId) {
        useCoordinatorHubStore.getState().setPreferredProviderInstanceId(modelSelection.instanceId);
      }
      setSetupChoice((current) => (current === setupChoice ? null : current));
    }
  };

  const handleStopWorker = async (card: CoordinatorWorkerCardModel) => {
    if (
      !card.threadRef ||
      stoppingCardId !== null ||
      !operableEnvironmentIds.has(card.threadRef.environmentId)
    )
      return;
    setStoppingCardId(card.id);
    const result = await interruptTurnCommand({
      environmentId: card.threadRef.environmentId,
      input: { threadId: card.threadRef.threadId },
    });
    setStoppingCardId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop worker`,
      });
    }
  };

  const stopWorker = useStableCallback(handleStopWorker);

  const handleWakeCheckWorker = async (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef || wakingCardIds.has(card.id)) return;
    if (card.isRemote && card.remoteConnectionState !== "connected") {
      toastManager.add({
        type: "error",
        title: gt`Environment is offline`,
      });
      return;
    }
    if (!wakeCheckEnvironmentIds.has(card.threadRef.environmentId)) {
      toastManager.add({
        type: "error",
        title: gt`No permission to wake check`,
      });
      return;
    }
    setWakingCardIds((previous) => {
      const next = new Set(previous);
      next.add(card.id);
      return next;
    });
    const result = await wakeCheckCommand({
      environmentId: card.threadRef.environmentId,
      input: { threadId: card.threadRef.threadId },
    });
    setWakingCardIds((previous) => {
      if (!previous.has(card.id)) return previous;
      const next = new Set(previous);
      next.delete(card.id);
      return next;
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not send wake check`,
          ...(error instanceof Error ? { description: error.message } : {}),
        });
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Sent wake check to ${{ title: card.title }}`,
    });
  };

  const handleBindExistingThread = (matched: EnvironmentThreadShell) => {
    if (!projectGroup) return;
    const threadRef = scopeThreadRef(matched.environmentId, matched.id);
    const threadKey = scopedThreadKey(threadRef);
    setRemovedCoordinatorKeys((previous) => {
      if (!previous.has(threadKey)) return previous;
      const next = new Set(previous);
      next.delete(threadKey);
      return next;
    });
    setSetupChoice(null);
    void persistProjectCoordinatorBinding({
      projectKey: projectGroup.projectKey,
      memberProjectRefs: projectGroup.memberProjectRefs,
      threadRef,
    });
  };

  const handleQuickLaunched = (launchedRef: ScopedThreadRef, launchProjectKey: string) => {
    const store = useCoordinatorHubStore.getState();
    store.recordQuickLaunchedThread(launchProjectKey, launchedRef);
    store.setBoardScope(launchProjectKey, "project");
  };

  const rebindAfterCoordinatorRemoval = (removed: EnvironmentThreadShell) => {
    if (!projectGroup) return;
    const removedKey = scopedThreadKey(scopeThreadRef(removed.environmentId, removed.id));
    setRemovedCoordinatorKeys((previous) => {
      if (previous.has(removedKey)) return previous;
      const next = new Set(previous);
      next.add(removedKey);
      return next;
    });
    if (removedKey !== coordinatorKey) return;
    const nextCoordinator = projectCoordinatorThreads.find((candidate) => {
      const candidateKey = scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id));
      return candidateKey !== removedKey && !removedCoordinatorKeys.has(candidateKey);
    });
    if (nextCoordinator) {
      void persistProjectCoordinatorBinding({
        projectKey: projectGroup.projectKey,
        memberProjectRefs: projectGroup.memberProjectRefs,
        threadRef: scopeThreadRef(nextCoordinator.environmentId, nextCoordinator.id),
      });
    } else {
      void persistProjectCoordinatorBinding({
        projectKey: projectGroup.projectKey,
        memberProjectRefs: projectGroup.memberProjectRefs,
        threadRef: null,
      });
    }
  };

  const handleArchiveCoordinatorThread = async (thread: EnvironmentThreadShell) => {
    if (!operableEnvironmentIds.has(thread.environmentId)) return;
    if (!threadRuntimeCanArchive(thread.runtime)) {
      toastManager.add({
        type: "warning",
        title: gt`Stop the running turn before archiving`,
      });
      return;
    }
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    const result = await archiveThread(threadRef, {
      onArchived: () => rebindAfterCoordinatorRemoval(thread),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to archive Coordinator`,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      });
    }
  };

  const handleConfirmDeleteCoordinator = async () => {
    if (deleteTarget === null || deletingCoordinator) return;
    const target = deleteTarget;
    if (!operableEnvironmentIds.has(target.environmentId)) return;
    setDeletingCoordinator(true);
    const result = await deleteThread(scopeThreadRef(target.environmentId, target.id));
    setDeletingCoordinator(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Failed to delete Coordinator`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        });
      }
      return;
    }
    setDeleteTarget(null);
    rebindAfterCoordinatorRemoval(target);
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const maxWidth =
      insetWidth !== null ? Math.max(300, insetWidth - 360) : Number.POSITIVE_INFINITY;
    const renderedWidth = event.currentTarget.parentElement?.getBoundingClientRect().width;
    const startWidth =
      renderedWidth !== undefined && Number.isFinite(renderedWidth) && renderedWidth > 0
        ? Math.min(Math.round(renderedWidth), maxWidth)
        : Math.min(boardWidthPx, maxWidth);
    const ownerWindow = event.currentTarget.ownerDocument.defaultView ?? window;
    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      useCoordinatorHubStore
        .getState()
        .setBoardWidthPx(Math.min(clampCoordinatorBoardWidth(startWidth + delta), maxWidth));
    };
    const onUp = () => {
      ownerWindow.removeEventListener("pointermove", onMove);
      ownerWindow.removeEventListener("pointerup", onUp);
      ownerWindow.removeEventListener("pointercancel", onUp);
    };
    ownerWindow.addEventListener("pointermove", onMove);
    ownerWindow.addEventListener("pointerup", onUp);
    ownerWindow.addEventListener("pointercancel", onUp);
  };

  const coordinatorTerminal = useCoordinatorTerminal({
    projectKey: currentProjectKey,
    background,
    coordinatorRef,
    coordinatorShell: coordinatorThread,
    rightPaneMode,
    allThreadShellByKey,
    allProjects,
    ownEnvironmentsById,
    onBeforeOpenFromWorker: () => {
      if (!boardFits && sheetOpen) setSheetOpen(false);
    },
  });

  const hubParentPanel: SideChatParentPanel | null =
    coordinatorRef !== null
      ? {
          hostRef: coordinatorRef,
          openToolDiff: (target: ToolCallDiffTarget) => {
            useDiffPanelStore.getState().selectToolCall(coordinatorRef, target);
            openRightBoard();
            setRightPaneMode({ kind: "diff", workerRef: coordinatorRef });
          },
          runShellCommand: (command: string) =>
            coordinatorTerminal.onRunShellCommand(coordinatorRef, command),
        }
      : null;

  const contentArea = workspaceAreaProps(
    "coordinator",
    1,
    projectGroup ? gt`${{ project: projectGroup.displayName }} Coordinator` : gt`Coordinator`,
  );

  if (projectGroup === null) {
    return (
      <SidebarInset
        {...contentArea}
        role="main"
        inert={background || undefined}
        aria-hidden={background || undefined}
        className="flex h-svh min-h-0 flex-col overflow-hidden overscroll-y-none md:h-dvh"
      >
        <WorkspacePageHeader electron={isElectron} />
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Project not found</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>This project is unavailable or archived on the connected environments.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/" />} size="sm">
              <T>Back home</T>
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  const selectableProviders = providerCandidate.entries.filter(
    (entry) => entry.enabled && entry.isAvailable,
  );
  const displayNameCounts = new Map<string, number>();
  for (const entry of selectableProviders) {
    displayNameCounts.set(entry.displayName, (displayNameCounts.get(entry.displayName) ?? 0) + 1);
  }
  const formatProviderOptionLabel = (entry: ProviderInstanceEntry): string =>
    (displayNameCounts.get(entry.displayName) ?? 0) > 1
      ? `${entry.displayName} (${entry.instanceId})`
      : entry.displayName;

  const setupInstanceId = providerCandidate.selectedEntry?.instanceId ?? "";
  const selectedSetupEntry = providerCandidate.selectedEntry ?? undefined;
  const setupIsHardReadOnly = providerCandidate.isHardReadOnly;

  const activeThreadLabel = coordinatorThread
    ? (() => {
        const stripped = stripCoordinatorTitlePrefix(coordinatorThread.title);
        return stripped.toLowerCase() === projectGroup.displayName.trim().toLowerCase()
          ? gt`Coordinator`
          : stripped;
      })()
    : gt`Coordinator`;

  const showSoftModeStrip =
    coordinatorThread !== null &&
    !activeCoordinatorIsHardReadOnly &&
    softBannerDismissedKey !== coordinatorKey;

  const hasCoordinatorBreadcrumb =
    coordinatorThread !== null || projectCoordinatorThreads.length > 0;

  return (
    <CoordinatorHubScope
      openWorker={openWorker}
      openFile={openFile}
      background={background}
      coordinatorRef={coordinatorRef}
      activeTopic={workerKey ? visibleCards.find((card) => card.id === workerKey) : undefined}
      readOnly={activeCoordinatorIsHardReadOnly}
      workers={{ cards: allProjectCards, operable: operableEnvironmentIds, stop: stopWorker }}
    >
      <SidebarInset
        ref={setInsetElement}
        {...contentArea}
        role="main"
        inert={background || undefined}
        aria-hidden={background || undefined}
        data-testid="project-coordinator-hub"
        className="flex h-svh min-h-0 flex-row overflow-hidden overscroll-y-none md:h-dvh"
      >
        <div
          data-chat-column
          className="@container/hub-main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
        >
          <WorkspacePageHeader
            data-chat-header
            electron={isElectron}
            reserveNativeControls={isElectron && !boardDocked}
            className="gap-2 bg-background"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
              <WorkspaceBreadcrumb
                ariaLabel={gt`Project Coordinator`}
                className="min-w-0 flex-1 overflow-hidden"
              >
                <WorkspaceBreadcrumbItem
                  current={coordinatorThread === null}
                  className={cn(
                    "min-w-0",
                    hasCoordinatorBreadcrumb ? "shrink-0 @min-[28rem]/hub-main:shrink" : "shrink",
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <SharedTooltipTrigger
                      render={
                        <span className="inline-flex shrink-0 items-center">
                          <ProjectFavicon
                            project={projectGroup}
                            fallbackProjects={groupIconFallbacks(
                              projectGroup.memberProjects,
                              projectGroup,
                            )}
                            className="size-4 shrink-0"
                          />
                        </span>
                      }
                      label={projectGroup.displayName}
                      side="bottom"
                    />
                    <WorkspaceBreadcrumbText
                      className={cn(
                        "max-w-28 @min-[36rem]/hub-main:max-w-48 @min-[48rem]/hub-main:max-w-60",
                        hasCoordinatorBreadcrumb && "hidden @min-[28rem]/hub-main:block",
                      )}
                      dir={textDirection(projectGroup.displayName)}
                    >
                      {projectGroup.displayName}
                    </WorkspaceBreadcrumbText>
                  </span>
                </WorkspaceBreadcrumbItem>

                {hasCoordinatorBreadcrumb ? (
                  <>
                    <WorkspaceBreadcrumbSeparator className="hidden @min-[28rem]/hub-main:flex" />
                    <WorkspaceBreadcrumbItem current>
                      <Menu
                        modal={false}
                        open={coordinatorMenuOpen}
                        onOpenChange={setCoordinatorMenuOpen}
                      >
                        <MenuTrigger
                          render={
                            <button
                              type="button"
                              className="inline-flex h-7 min-w-0 max-w-44 cursor-pointer items-center gap-1 rounded-md px-1.5 text-sm font-medium text-foreground outline-none transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[36rem]/hub-main:max-w-52 @min-[48rem]/hub-main:max-w-72"
                            />
                          }
                        >
                          <span className="min-w-0 truncate" dir={textDirection(activeThreadLabel)}>
                            {activeThreadLabel}
                          </span>
                          <ChevronDownIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        </MenuTrigger>
                        <MenuPopup align="start" className="w-84">
                          {projectCoordinatorThreads.length > 0 ? (
                            <MenuGroup>
                              <MenuGroupLabel>
                                <T>Coordinator threads</T>
                              </MenuGroupLabel>
                              {projectCoordinatorThreads.map((thread) => {
                                const key = scopedThreadKey(
                                  scopeThreadRef(thread.environmentId, thread.id),
                                );
                                const isCurrent = key === coordinatorKey;
                                const displayTitle = stripCoordinatorTitlePrefix(thread.title);
                                const rowCanOperate = operableEnvironmentIds.has(
                                  thread.environmentId,
                                );
                                const rowCanArchive =
                                  rowCanOperate && threadRuntimeCanArchive(thread.runtime);
                                const entry = providerEntriesByEnvironment
                                  .get(thread.environmentId)
                                  ?.get(thread.modelSelection.instanceId);
                                return (
                                  <div
                                    key={key}
                                    data-testid={`coordinator-thread-row:${thread.id}`}
                                    className="flex items-center gap-0.5"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <MenuItem onClick={() => handleBindExistingThread(thread)}>
                                        <ProviderBadgeIcon entry={entry} />
                                        <span
                                          className="min-w-0 flex-1 truncate"
                                          dir={textDirection(thread.title)}
                                        >
                                          {displayTitle}
                                        </span>
                                        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                                          <RelativeTime timestamp={thread.updatedAt} />
                                        </span>
                                        {isCurrent ? (
                                          <CheckIcon
                                            aria-hidden
                                            className="size-3.5 shrink-0 text-foreground"
                                          />
                                        ) : null}
                                      </MenuItem>
                                    </div>
                                    {rowCanOperate ? (
                                      <div className="flex shrink-0 items-center gap-0.5 pe-1">
                                        <SharedTooltipTrigger
                                          render={
                                            <Button
                                              size="icon-micro"
                                              variant="ghost-muted"
                                              aria-label={gt`Rename ${{ title: displayTitle }}`}
                                              onPointerDown={(event) => event.stopPropagation()}
                                              onClick={(event) => {
                                                event.stopPropagation();
                                                setCoordinatorMenuOpen(false);
                                                setRenameTarget({
                                                  environmentId: thread.environmentId,
                                                  threadId: thread.id,
                                                  title: thread.title,
                                                });
                                              }}
                                            >
                                              <PencilIcon aria-hidden />
                                            </Button>
                                          }
                                          label={gt`Rename`}
                                          side="top"
                                        />
                                        <SharedTooltipTrigger
                                          render={
                                            <span
                                              className="inline-flex shrink-0"
                                              onPointerDown={(event) => event.stopPropagation()}
                                            />
                                          }
                                          label={
                                            rowCanArchive
                                              ? gt`Archive`
                                              : gt`Stop the running turn before archiving`
                                          }
                                          side="top"
                                        >
                                          <Button
                                            size="icon-micro"
                                            variant="ghost-muted"
                                            disabled={!rowCanArchive}
                                            aria-label={gt`Archive ${{ title: displayTitle }}`}
                                            onPointerDown={(event) => event.stopPropagation()}
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              setCoordinatorMenuOpen(false);
                                              void handleArchiveCoordinatorThread(thread);
                                            }}
                                          >
                                            <ArchiveIcon aria-hidden />
                                          </Button>
                                        </SharedTooltipTrigger>
                                        <SharedTooltipTrigger
                                          render={
                                            <Button
                                              size="icon-micro"
                                              variant="ghost-destructive"
                                              aria-label={gt`Delete ${{ title: displayTitle }}`}
                                              onPointerDown={(event) => event.stopPropagation()}
                                              onClick={(event) => {
                                                event.stopPropagation();
                                                setCoordinatorMenuOpen(false);
                                                setDeleteTarget(thread);
                                              }}
                                            >
                                              <Trash2Icon aria-hidden />
                                            </Button>
                                          }
                                          label={gt`Delete`}
                                          side="top"
                                        />
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </MenuGroup>
                          ) : null}
                          {projectCoordinatorThreads.length > 0 ? <MenuSeparator /> : null}
                          <MenuItem
                            disabled={creatingCoordinator || !canCreate}
                            onClick={() => void handleCreateCoordinatorThread()}
                          >
                            <PlusIcon aria-hidden />
                            <T>New Coordinator</T>
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    </WorkspaceBreadcrumbItem>
                  </>
                ) : null}
              </WorkspaceBreadcrumb>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
              {cloudMember && (
                <HubCloudEnvironment key={cloudMember.physicalProjectKey} member={cloudMember} />
              )}
              {coordinatorRef !== null ? (
                <CoordinatorRolloverControls
                  coordinatorRef={coordinatorRef}
                  canOperate={canOperate}
                />
              ) : null}
              {coordinatorThread !== null ? (
                <PopoverTrigger
                  handle={usageHandle}
                  openOnHover
                  render={
                    <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Usage limits`} />
                  }
                >
                  <ChartNoAxesColumnIcon aria-hidden />
                </PopoverTrigger>
              ) : null}
              {coordinatorThread !== null ? (
                activeCoordinatorIsHardReadOnly ? (
                  <SharedTooltipTrigger
                    render={
                      <span className="inline-flex h-6 items-center gap-1 rounded-full bg-success/10 px-1.5 text-2xs font-medium text-success-foreground @min-[46rem]/hub-main:px-2 dark:bg-success/16">
                        <ShieldCheckIcon aria-hidden className="size-3 shrink-0" />
                        <span className="hidden @min-[46rem]/hub-main:inline">
                          <T>Read-only lock</T>
                        </span>
                      </span>
                    }
                    label={gt`Thread-level read-only tool lock is active for this Coordinator; regular threads and Workers keep full permissions.`}
                    side="bottom"
                  />
                ) : (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        render={<Link to="/settings/providers" />}
                        size="xs-pill"
                        variant="warning-outline"
                        aria-label={gt`Soft mode`}
                      >
                        <ShieldAlertIcon aria-hidden className="size-3" />
                        <span className="hidden @min-[42rem]/hub-main:inline">
                          <T>Soft mode</T>
                        </span>
                      </Button>
                    }
                    label={gt`Switch this Coordinator to Antigravity, Claude, or Codex for T3 Code's built-in thread-level read-only lock.`}
                    side="bottom"
                  />
                )
              ) : null}

              <SharedTooltipTrigger
                render={<span className="flex shrink-0" />}
                label={coordinatorTerminal.toggleTooltipLabel}
                side="bottom"
              >
                <Toggle
                  pressed={coordinatorTerminal.terminalOpen}
                  onPointerEnter={
                    coordinatorTerminal.drawerAvailable ? preloadThreadTerminalDrawer : undefined
                  }
                  onFocus={
                    coordinatorTerminal.drawerAvailable ? preloadThreadTerminalDrawer : undefined
                  }
                  onPressedChange={coordinatorTerminal.onToggleTerminal}
                  aria-label={gt`Toggle terminal drawer`}
                  variant="ghost"
                  size="xs"
                  disabled={coordinatorTerminal.toggleDisabled}
                >
                  <PanelBottomIcon aria-hidden className="size-3.5" />
                </Toggle>
              </SharedTooltipTrigger>

              <SharedTooltipTrigger
                render={
                  <Button
                    render={
                      <Link
                        to="/settings/projects"
                        search={{ project: projectGroup.projectKey, machine: undefined }}
                      />
                    }
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Project settings`}
                  >
                    <SettingsIcon aria-hidden />
                  </Button>
                }
                label={gt`Project settings`}
                side="bottom"
              />
              {!boardDocked ? (
                <SharedTooltipTrigger
                  render={
                    <Button size="xs-pill" variant="outline" onClick={openRightBoard}>
                      {visibleGroups.needs_attention.length > 0 ? (
                        <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                      ) : visibleGroups.running.length > 0 ? (
                        <span
                          aria-hidden
                          className="size-1.5 rounded-full bg-info animate-status-pulse"
                        />
                      ) : (
                        <PanelRightOpenIcon aria-hidden className="size-3.5" />
                      )}
                      <T>Desks</T>
                      {visibleCards.length > 0 ? (
                        <span className="tabular-nums text-muted-foreground">
                          {visibleCards.length}
                        </span>
                      ) : null}
                    </Button>
                  }
                  label={gt`Show worker board`}
                  side="bottom"
                />
              ) : null}
            </div>
          </WorkspacePageHeader>

          {coordinatorThread !== null && coordinatorRef !== null && hubParentPanel !== null ? (
            <>
              {showSoftModeStrip ? (
                <div className="mx-3 mb-1.5 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-warning/25 bg-warning/6 px-3 py-1.5 text-xs text-warning-foreground sm:mx-5">
                  <div className="flex min-w-[14rem] flex-1 items-start gap-2">
                    <ShieldAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 text-2xs leading-relaxed">
                      <T>
                        Soft mode: switch this Coordinator to Antigravity, Claude, or Codex for
                        built-in thread-level hard read-only isolation (no extra provider instance
                        or hook script required).
                      </T>
                    </span>
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <Button
                      render={<Link to="/settings/providers" />}
                      size="micro"
                      variant="warning-outline"
                    >
                      <SettingsIcon aria-hidden />
                      <T>Provider settings</T>
                    </Button>
                    <Button
                      size="icon-micro"
                      variant="ghost-warning"
                      aria-label={gt`Dismiss notice`}
                      onClick={() => setSoftBannerDismissedKey(coordinatorKey)}
                    >
                      <XIcon aria-hidden />
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <BackgroundThreadContext value={background}>
                  <ChatView
                    key={scopedThreadKey(coordinatorRef)}
                    environmentId={coordinatorRef.environmentId}
                    threadId={coordinatorRef.threadId}
                    routeKind="server"
                    embedded={hubParentPanel}
                    extraBubbledThreads={extraBubbledThreads}
                    embeddedUsage={{ handle: usageHandle, workers: workerModels }}
                  />
                </BackgroundThreadContext>
              </div>
            </>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-10 scrollbar-gutter-both">
              <div className="my-auto flex w-full max-w-lg flex-col gap-6">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-card shadow-xs">
                      <ProjectFavicon
                        project={projectGroup}
                        fallbackProjects={groupIconFallbacks(
                          projectGroup.memberProjects,
                          projectGroup,
                        )}
                        className="size-5"
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
                        <T>Project Coordinator</T>
                      </p>
                      <h1
                        className="truncate text-2xl font-medium tracking-tight text-foreground"
                        dir={textDirection(projectGroup.displayName)}
                      >
                        {projectGroup.displayName}
                      </h1>
                    </div>
                  </div>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    <T>
                      One read-only coordinator, many parallel desks. Plan goals and review results
                      here while isolated workers execute in worktrees.
                    </T>
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/60 px-2.5 py-1">
                      <ShieldCheckIcon aria-hidden className="size-3 text-success-foreground" />
                      <T>Read-only planning</T>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/60 px-2.5 py-1">
                      <GitBranchIcon aria-hidden className="size-3 text-info-foreground" />
                      <T>Parallel worktrees</T>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/60 px-2.5 py-1">
                      <FileDiffIcon aria-hidden className="size-3 text-muted-foreground" />
                      <T>Side-by-side Diff</T>
                    </span>
                  </div>
                </div>

                <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-card/75 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      <T>Coordinator provider instance</T>
                    </span>
                    <Badge size="sm" variant={setupIsHardReadOnly ? "success" : "warning"}>
                      {setupIsHardReadOnly ? (
                        <>
                          <ShieldCheckIcon aria-hidden />
                          <T>Hard read-only ready</T>
                        </>
                      ) : (
                        <>
                          <ShieldAlertIcon aria-hidden />
                          <T>Soft mode</T>
                        </>
                      )}
                    </Badge>
                  </div>

                  {selectableProviders.length > 0 ? (
                    <Select
                      value={setupInstanceId || null}
                      onValueChange={(value) => {
                        if (value)
                          setSetupChoice({ projectKey: props.projectKey, instanceId: value });
                      }}
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          <span className="inline-flex min-w-0 items-center gap-2">
                            <ProviderBadgeIcon entry={selectedSetupEntry} />
                            <span className="truncate">
                              {selectedSetupEntry
                                ? formatProviderOptionLabel(selectedSetupEntry)
                                : gt`Select provider`}
                            </span>
                          </span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {selectableProviders.map((entry) => (
                          <SelectItem key={entry.instanceId} value={entry.instanceId}>
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <ProviderBadgeIcon entry={entry} />
                              <span className="truncate">{formatProviderOptionLabel(entry)}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>No enabled providers found on this environment.</T>
                    </p>
                  )}

                  {!setupIsHardReadOnly ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/70 p-3 text-2xs text-muted-foreground">
                      <span className="min-w-0 flex-1">
                        <T>
                          Built-in thread-level hard read-only lock is supported on Antigravity,
                          Claude, and Codex using your existing provider instance (no duplicate
                          instance or hook script needed).
                        </T>
                      </span>
                      <Button
                        render={<Link to="/settings/providers" />}
                        size="micro"
                        variant="outline"
                      >
                        <SettingsIcon aria-hidden />
                        <T>Open Providers</T>
                      </Button>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="default"
                      className="flex-1"
                      disabled={
                        creatingCoordinator || !canCreate || selectableProviders.length === 0
                      }
                      onClick={() => void handleCreateCoordinatorThread()}
                    >
                      {creatingCoordinator ? <Spinner size="xs" /> : <PlusIcon aria-hidden />}
                      <T>Start Project Coordinator</T>
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {coordinatorTerminal.workerContextBanner !== null ? (
            <div
              data-testid="coordinator-terminal-context-bar"
              className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-3 py-1 text-2xs text-muted-foreground"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <TerminalSquareIcon aria-hidden className="size-3 shrink-0 text-foreground/80" />
                <span className="truncate font-medium text-foreground">
                  {coordinatorTerminal.workerContextBanner.title}
                </span>
                {coordinatorTerminal.workerContextBanner.environmentLabel ? (
                  <span className="shrink-0 rounded-full bg-info/12 px-1.5 py-0.5 text-3xs font-medium text-info-foreground">
                    {coordinatorTerminal.workerContextBanner.environmentLabel}
                  </span>
                ) : null}
                {coordinatorTerminal.workerContextBanner.worktreeLabel ? (
                  <span className="hidden min-w-0 max-w-40 truncate font-mono text-3xs text-muted-foreground sm:inline">
                    {coordinatorTerminal.workerContextBanner.worktreeLabel}
                  </span>
                ) : null}
              </span>
              {coordinatorTerminal.workerContextBanner.canSwitchToCoordinator ? (
                <Button
                  size="micro"
                  variant="ghost"
                  onClick={coordinatorTerminal.onSwitchToCoordinatorTerminal}
                >
                  <T>Coordinator terminal</T>
                </Button>
              ) : null}
            </div>
          ) : null}
          <ChatTerminalDrawers
            activeThreadKey={coordinatorTerminal.activeTerminalKey}
            activeTerminalOpen={coordinatorTerminal.terminalOpen}
            composerHeight={coordinatorThread !== null ? 140 : 0}
            launchContext={coordinatorTerminal.launchContext}
            onTerminalOpenChange={coordinatorTerminal.onTerminalOpenChange}
            toggleShortcutLabel={coordinatorTerminal.toggleShortcutLabel}
            splitShortcutLabel={coordinatorTerminal.splitShortcutLabel}
            splitVerticalShortcutLabel={coordinatorTerminal.splitVerticalShortcutLabel}
            newShortcutLabel={coordinatorTerminal.newShortcutLabel}
            closeShortcutLabel={coordinatorTerminal.closeShortcutLabel}
            keybindings={coordinatorTerminal.keybindings}
            onAddTerminalContext={coordinatorTerminal.onAddTerminalContext}
          />
        </div>

        {boardDocked ? (
          <div
            data-testid="coordinator-right-column"
            className="relative flex h-full min-h-0 shrink-0"
            style={{ width: `min(${boardWidthPx}px, max(300px, calc(100% - 360px)))` }}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={gt`Resize worker board`}
              onPointerDown={handleResizePointerDown}
              onDoubleClick={() =>
                useCoordinatorHubStore
                  .getState()
                  .setBoardWidthPx(DEFAULT_COORDINATOR_BOARD_WIDTH_PX)
              }
              className="group absolute inset-y-0 left-0 z-40 w-1.5 -translate-x-1/2 cursor-col-resize touch-none select-none"
            >
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-primary/50 group-active:bg-primary/70"
              />
            </div>
            <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
              {boardOpen ? (
                <div
                  data-testid="coordinator-board-layer"
                  className="flex h-full min-h-0 w-full flex-col"
                >
                  <CoordinatorKanbanWall
                    electron={isElectron}
                    visible={!background}
                    mode={rightPaneMode}
                    fileRevealRequestId={fileRevealRequestId}
                    scope={effectiveBoardScope}
                    coordinatorRef={coordinatorRef}
                    cards={visibleCards}
                    dispatchedCount={dispatchedCards.length}
                    projectTotalCount={allProjectCards.length}
                    providerEntriesByEnvironment={providerEntriesByEnvironment}
                    ownEnvironmentsById={ownEnvironmentsById}
                    linkedEnvironmentLabels={linkedEnvironmentLabels}
                    operableEnvironmentIds={operableEnvironmentIds}
                    wakeCheckEnvironmentIds={wakeCheckEnvironmentIds}
                    stoppingCardId={stoppingCardId}
                    wakingCardIds={wakingCardIds}
                    canOperate={canOperate}
                    parentPanel={hubParentPanel}
                    onRunShellCommand={coordinatorTerminal.onRunShellCommand}
                    contextEnvironmentId={targetEnvironmentId}
                    contextProjectId={targetProjectId}
                    projectGroup={projectGroup}
                    environments={libraryEnvironments}
                    projectContextSnapshot={projectContextQuery.data}
                    projectContextPending={projectContextQuery.isPending}
                    projectContextError={projectContextQuery.error}
                    onRefreshProjectContext={projectContextQuery.refresh}
                    onOpenLibraryFile={handleOpenLibraryFile}
                    onOpenLibraryThread={handleOpenLibraryThread}
                    onScopeChange={(scope) =>
                      useCoordinatorHubStore
                        .getState()
                        .setBoardScope(projectGroup.projectKey, scope)
                    }
                    onQuickLaunched={handleQuickLaunched}
                    onModeChange={setRightPaneMode}
                    onBackFromDrillIn={handleBackFromDrillIn}
                    onCollapse={() =>
                      useCoordinatorHubStore.getState().setBoardOpen(projectGroup.projectKey, false)
                    }
                    onStopWorker={(card) => void handleStopWorker(card)}
                    onWakeCheckWorker={(card) => void handleWakeCheckWorker(card)}
                    resolveFilePreviewTarget={resolveFilePreviewTarget}
                    resolveRemoteCoordinator={resolveRemoteCoordinator}
                    onJumpToRemoteCoordinator={handleJumpToRemoteCoordinator}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {!boardFits ? (
          <RightPanelSheet
            open={sheetOpen && !background}
            animationDurationMs={panelAnimationDurationMs}
            onClose={() => setSheetOpen(false)}
          >
            <CoordinatorKanbanWall
              electron={isElectron}
              inSheet
              visible={sheetOpen && !background}
              mode={rightPaneMode}
              fileRevealRequestId={fileRevealRequestId}
              scope={effectiveBoardScope}
              coordinatorRef={coordinatorRef}
              cards={visibleCards}
              dispatchedCount={dispatchedCards.length}
              projectTotalCount={allProjectCards.length}
              providerEntriesByEnvironment={providerEntriesByEnvironment}
              ownEnvironmentsById={ownEnvironmentsById}
              linkedEnvironmentLabels={linkedEnvironmentLabels}
              operableEnvironmentIds={operableEnvironmentIds}
              wakeCheckEnvironmentIds={wakeCheckEnvironmentIds}
              stoppingCardId={stoppingCardId}
              wakingCardIds={wakingCardIds}
              canOperate={canOperate}
              parentPanel={hubParentPanel}
              onRunShellCommand={coordinatorTerminal.onRunShellCommand}
              contextEnvironmentId={targetEnvironmentId}
              contextProjectId={targetProjectId}
              projectGroup={projectGroup}
              environments={libraryEnvironments}
              projectContextSnapshot={projectContextQuery.data}
              projectContextPending={projectContextQuery.isPending}
              projectContextError={projectContextQuery.error}
              onRefreshProjectContext={projectContextQuery.refresh}
              onOpenLibraryFile={handleOpenLibraryFile}
              onOpenLibraryThread={handleOpenLibraryThread}
              onScopeChange={(scope) =>
                useCoordinatorHubStore.getState().setBoardScope(projectGroup.projectKey, scope)
              }
              onQuickLaunched={handleQuickLaunched}
              onModeChange={setRightPaneMode}
              onBackFromDrillIn={handleBackFromDrillIn}
              onCollapse={() => setSheetOpen(false)}
              onStopWorker={(card) => void handleStopWorker(card)}
              onWakeCheckWorker={(card) => void handleWakeCheckWorker(card)}
              resolveFilePreviewTarget={resolveFilePreviewTarget}
              resolveRemoteCoordinator={resolveRemoteCoordinator}
              onJumpToRemoteCoordinator={handleJumpToRemoteCoordinator}
            />
          </RightPanelSheet>
        ) : null}
      </SidebarInset>
      <RenameCoordinatorDialog
        open={renameTarget !== null}
        target={renameTarget}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
      />
      <DeleteCoordinatorDialog
        open={deleteTarget !== null}
        title={deleteTarget ? stripCoordinatorTitlePrefix(deleteTarget.title) : ""}
        deleting={deletingCoordinator}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onConfirm={() => void handleConfirmDeleteCoordinator()}
      />
    </CoordinatorHubScope>
  );
}
