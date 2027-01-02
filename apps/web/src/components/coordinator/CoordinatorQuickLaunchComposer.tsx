import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveEnvironmentMachineKind, type ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { createModelSelection, normalizeSelectionOptions } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon } from "lucide-react";
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { ComposerHandleContext } from "~/composerHandleContext";
import { useClientSettings, useMergedSettings } from "~/hooks/useSettings";
import { cn, isMacPlatform, newMessageId, newThreadId } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useProjects, useQuietThreadShells, useServerConfigs } from "~/state/entities";
import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { startComposerTurn } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "~/state/vcs";
import { ensureWorktreeLayoutApproved } from "~/worktreeLayoutApproval";
import type { EnvMode } from "../BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "../BranchToolbarEnvironmentSelector";
import { BranchToolbarEnvModeSelector } from "../BranchToolbarEnvModeSelector";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { resolveRuntimeModeOptions } from "../chat/runtimeModeConfig";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "../files/projectFilesQueryState";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useCoordinatorHubStore } from "./coordinatorHubStore";
import {
  buildQuickLaunchThreadInput,
  deriveQuickLaunchTitle,
  resolveQuickLaunchHostDelegateEnvironment,
  resolveQuickLaunchModelSelection,
  resolveQuickLaunchTarget,
  resolveQuickLaunchWorkspaceAndPermissions,
  type QuickLaunchEnvironmentInfo,
} from "./coordinatorQuickLaunch.logic";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const NO_PROJECT_FILE_ATOM: ReturnType<typeof getProjectFileQueryAtom> = Atom.make(
  AsyncResult.initial(),
);

export interface CoordinatorQuickLaunchComposerProps {
  readonly projectGroup: SidebarProjectSnapshot;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly hostProjectId: ProjectId | null;
  readonly inSheet?: boolean;
  readonly onLaunched: (launchedRef: ScopedThreadRef, launchProjectKey: string) => void;
}

export function CoordinatorQuickLaunchComposer(props: CoordinatorQuickLaunchComposerProps) {
  const { projectGroup, hostEnvironmentId, hostProjectId, onLaunched } = props;
  const projectKey = projectGroup.projectKey;
  const gt = useGT();
  const messages = useMessages();
  const effortDisplay = useClientSettings((settings) => settings.effortDisplay);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const allProjects = useProjects();
  const allThreads = useQuietThreadShells();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const startThreadTurn = useOrchestrationCommand(startComposerTurn, {
    reportFailure: false,
  });

  const prompt = useCoordinatorHubStore(
    (state) => state.quickLaunchDraftByProjectKey[projectKey] ?? "",
  );
  const submittingProjectKeysRef = useRef<Set<string> | null>(null);
  const [submittingProjectKeys, setSubmittingProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const submitting = submittingProjectKeys.has(projectKey);
  const [overrideState, setOverrideState] = useState<{
    readonly projectKey: string;
    readonly environmentId: EnvironmentId | null;
    readonly modelByEnvId: Readonly<Record<string, ModelSelection>>;
    readonly envMode: EnvMode | null;
    readonly runtimeMode: RuntimeMode | null;
  }>(() => ({
    projectKey,
    environmentId: null,
    modelByEnvId: {},
    envMode: null,
    runtimeMode: null,
  }));
  const activeOverrides =
    overrideState.projectKey === projectKey
      ? overrideState
      : {
          projectKey,
          environmentId: null,
          modelByEnvId: {},
          envMode: null,
          runtimeMode: null,
        };

  const hostDefaultDelegateEnvironment = resolveQuickLaunchHostDelegateEnvironment({
    memberProjects: projectGroup.memberProjects,
    hostEnvironmentId,
    hostProjectId,
    serverConfigs,
  });
  const hostServerSettings =
    (hostEnvironmentId !== null ? serverConfigs.get(hostEnvironmentId)?.settings : undefined) ??
    DEFAULT_SERVER_SETTINGS;
  const hostProject =
    hostEnvironmentId !== null && hostProjectId !== null
      ? (projectGroup.memberProjects.find(
          (member) => member.environmentId === hostEnvironmentId && member.id === hostProjectId,
        ) ?? null)
      : (projectGroup.memberProjects[0] ?? null);
  const hostResolvedSettings = resolveProjectSettings(
    hostServerSettings,
    hostProject?.id ?? null,
    hostProject,
  ).settings;

  const environmentsById = new Map<EnvironmentId, QuickLaunchEnvironmentInfo>(
    environments.map((environment) => [
      environment.environmentId,
      {
        environmentId: environment.environmentId,
        label: environment.label,
        connected: environment.connection.phase === "connected",
        operable: operableEnvironmentIds.has(environment.environmentId),
        isPrimary: environment.environmentId === primaryEnvironmentId,
        pinned: environment.pinned === true,
        machine: resolveEnvironmentMachineKind(environment.serverConfig ?? null),
      },
    ]),
  );

  const targetResolution = resolveQuickLaunchTarget({
    memberProjects: projectGroup.memberProjects,
    allProjects,
    environmentsById,
    hostEnvironmentId,
    defaultDelegateEnvironment: hostDefaultDelegateEnvironment,
    explicitEnvironmentId: activeOverrides.environmentId,
  });
  const targetProject = targetResolution.project;
  const targetEnvironmentId = targetProject?.environmentId ?? null;
  const targetEnvInfo =
    targetEnvironmentId !== null ? environmentsById.get(targetEnvironmentId) : undefined;
  const canOperateTarget = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope);
  const targetConnected = targetEnvInfo?.connected === true;

  const targetServerConfig =
    targetEnvironmentId !== null ? (serverConfigs.get(targetEnvironmentId) ?? null) : null;
  const targetServerSettings = targetServerConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const targetMergedSettings = useMergedSettings(targetServerSettings);
  const targetProviders =
    targetEnvironmentId !== null
      ? (providersByEnvironment.get(targetEnvironmentId) ?? EMPTY_PROVIDERS)
      : EMPTY_PROVIDERS;
  const targetResolvedProjectSettings = resolveProjectSettings(
    targetServerSettings,
    targetProject?.id ?? null,
    targetProject,
  ).settings;

  const explicitModelSelection =
    targetEnvironmentId !== null
      ? (activeOverrides.modelByEnvId[targetEnvironmentId] ?? null)
      : null;
  const modelResolution = resolveQuickLaunchModelSelection({
    providers: targetProviders,
    targetSettings: targetMergedSettings,
    targetProjectId: targetProject?.id ?? null,
    hostDefaultDelegateModelSelection: hostResolvedSettings.defaultDelegateModelSelection,
    targetDefaultDelegateModelSelection:
      targetResolvedProjectSettings.defaultDelegateModelSelection,
    targetDefaultModelSelection: targetResolvedProjectSettings.defaultModelSelection,
    explicitSelection: explicitModelSelection,
  });
  const selectedModelSelection = modelResolution.selection;
  const selectedEntry = modelResolution.selectedEntry;

  const gitStatusAtom =
    targetEnvironmentId !== null && targetProject !== null && targetConnected
      ? chatGitStatusAtom(
          vcsEnvironment.status({
            environmentId: targetEnvironmentId,
            input: { cwd: targetProject.workspaceRoot },
          }),
        )
      : NO_CHAT_GIT_STATUS_ATOM;
  const gitStatus = useAtomValue(gitStatusAtom);
  const projectHasThreads =
    targetProject !== null &&
    allThreads.some(
      (thread) =>
        thread.environmentId === targetProject.environmentId &&
        thread.projectId === targetProject.id &&
        thread.deletedAt === null,
    );
  const consultProjectFile =
    targetEnvironmentId !== null &&
    targetProject !== null &&
    targetConnected &&
    targetResolvedProjectSettings.defaultThreadEnvMode === null;
  const projectFileResult = useAtomValue(
    consultProjectFile
      ? getProjectFileQueryAtom(
          targetEnvironmentId,
          targetProject.workspaceRoot,
          T3_PROJECT_FILE_NAME,
        )
      : NO_PROJECT_FILE_ATOM,
  );
  const projectFileData =
    consultProjectFile && AsyncResult.isSuccess(projectFileResult)
      ? resolveProjectFileQueryData(
          targetEnvironmentId,
          targetProject.workspaceRoot,
          T3_PROJECT_FILE_NAME,
          projectFileResult.value,
        )
      : null;
  const cachedProjectFile =
    projectFileData !== null && projectFileData.exists !== false && !projectFileData.truncated
      ? parseT3ProjectFile(projectFileData.contents)
      : null;
  const workspaceAndPermissions = resolveQuickLaunchWorkspaceAndPermissions({
    serverSettings: targetServerSettings,
    serverConfig: targetServerConfig,
    project: targetProject,
    projectFile: cachedProjectFile,
    projectHasThreads,
    isGitRepo: gitStatus?.isRepo ?? true,
    supportedProviderRuntimeModes: selectedEntry?.snapshot.supportedRuntimeModes,
    explicitEnvMode: activeOverrides.envMode,
    explicitRuntimeMode: activeOverrides.runtimeMode,
  });
  const runtimeModeOptions = resolveRuntimeModeOptions(
    workspaceAndPermissions.supportedRuntimeModes,
    targetServerConfig?.managedPolicy,
    messages,
  );

  const handleModelChange = (instanceId: ProviderInstanceId, model: string) => {
    if (targetEnvironmentId === null) return;
    const entry = modelResolution.instanceEntries.find((item) => item.instanceId === instanceId);
    const modelCaps = entry?.models.find((item) => item.slug === model)?.capabilities;
    const nextSelection = normalizeSelectionOptions(
      createModelSelection(instanceId, model),
      entry?.driverKind,
      modelCaps,
    );
    setOverrideState({
      ...activeOverrides,
      projectKey,
      modelByEnvId: {
        ...activeOverrides.modelByEnvId,
        [targetEnvironmentId]: nextSelection,
      },
    });
  };

  const handleModelOptionsChange = (
    nextOptions: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => {
    if (targetEnvironmentId === null || selectedModelSelection === null) return;
    const nextSelection = createModelSelection(
      selectedModelSelection.instanceId,
      selectedModelSelection.model,
      nextOptions,
    );
    setOverrideState({
      ...activeOverrides,
      projectKey,
      modelByEnvId: {
        ...activeOverrides.modelByEnvId,
        [targetEnvironmentId]: nextSelection,
      },
    });
  };

  const traitsInput: TraitsSelectionInput | null =
    selectedEntry !== null && selectedModelSelection !== null
      ? {
          provider: selectedEntry.driverKind,
          instanceId: selectedEntry.instanceId,
          models: selectedEntry.models,
          model: selectedModelSelection.model,
          modelOptions: selectedModelSelection.options,
          onModelOptionsChange: handleModelOptionsChange,
        }
      : null;
  const effortTrigger = describeComposerEffort(traitsInput, effortDisplay, "xs", messages);

  const trimmedPrompt = prompt.trim();
  const canSubmit =
    !submitting &&
    trimmedPrompt.length > 0 &&
    targetProject !== null &&
    targetEnvironmentId !== null &&
    targetConnected &&
    canOperateTarget &&
    selectedModelSelection !== null;

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    const launchProjectKey = projectKey;
    const activeLocks = (submittingProjectKeysRef.current ??= new Set());
    if (
      activeLocks.has(launchProjectKey) ||
      !canSubmit ||
      targetProject === null ||
      targetEnvironmentId === null ||
      selectedModelSelection === null
    ) {
      return;
    }

    const previousDraft = prompt;
    const promptToSend = trimmedPrompt;
    activeLocks.add(launchProjectKey);
    setSubmittingProjectKeys((current) => {
      if (current.has(launchProjectKey)) return current;
      const next = new Set(current);
      next.add(launchProjectKey);
      return next;
    });

    const clearSubmitting = () => {
      submittingProjectKeysRef.current?.delete(launchProjectKey);
      setSubmittingProjectKeys((current) => {
        if (!current.has(launchProjectKey)) return current;
        const next = new Set(current);
        next.delete(launchProjectKey);
        return next;
      });
    };

    try {
      if (workspaceAndPermissions.envMode === "worktree") {
        const approval = await ensureWorktreeLayoutApproved({
          environmentId: targetEnvironmentId,
          projectId: targetProject.id,
          projectTitle: targetProject.title,
        });
        if (approval.status === "cancelled") {
          return;
        }
        if (approval.status === "blocked") {
          toastManager.add({
            type: "error",
            title: gt`Could not launch thread`,
            description: approval.message,
          });
          return;
        }
      }

      useCoordinatorHubStore.getState().setQuickLaunchDraft(launchProjectKey, "");
      const threadId = newThreadId();
      const title = deriveQuickLaunchTitle(promptToSend, gt`New thread`);
      const launchInput = buildQuickLaunchThreadInput({
        threadId,
        messageId: newMessageId(),
        projectId: targetProject.id,
        workspaceRoot: targetProject.workspaceRoot,
        prompt: promptToSend,
        title,
        modelSelection: selectedModelSelection,
        runtimeMode: workspaceAndPermissions.runtimeMode,
        envMode: workspaceAndPermissions.envMode,
        baseBranch: gitStatus?.refName ?? null,
        startFromOrigin: workspaceAndPermissions.startFromOrigin,
        createdAt: new Date().toISOString(),
      });

      const result = await startThreadTurn({
        environmentId: targetEnvironmentId,
        input: launchInput,
      });

      if (result._tag === "Failure") {
        const liveDraft =
          useCoordinatorHubStore.getState().quickLaunchDraftByProjectKey[launchProjectKey] ?? "";
        if (liveDraft.length === 0) {
          useCoordinatorHubStore.getState().setQuickLaunchDraft(launchProjectKey, previousDraft);
        }
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not launch thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          });
        }
        return;
      }

      onLaunched(scopeThreadRef(targetEnvironmentId, threadId), launchProjectKey);
    } finally {
      clearSubmitting();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.blur();
      return;
    }
    if (
      event.repeat ||
      event.key !== "Enter" ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }
    const isMod = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    const isPlainEnter = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
    const isModEnter = isMod && !event.shiftKey && !event.altKey;
    if (!isPlainEnter && !isModEnter) return;
    event.preventDefault();
    event.stopPropagation();
    void handleSubmit();
  };

  const disabledInput =
    submitting || targetProject === null || !targetConnected || !canOperateTarget;

  return (
    <ComposerHandleContext value={null}>
      <div
        data-side-chat-pane="coordinator-quick-launch"
        data-testid="coordinator-quick-launch"
        className={cn(
          "shrink-0 border-t border-border/60 bg-background/95",
          props.inSheet && "pb-safe",
        )}
      >
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-1.5 px-3 py-2.5"
        >
          <div className="flex items-end gap-1.5">
            <div className="min-w-0 flex-1 [&_[data-slot=textarea]]:max-h-24">
              <Textarea
                size="sm"
                rows={1}
                value={prompt}
                disabled={disabledInput}
                aria-label={gt`Quick launch new thread`}
                placeholder={
                  !targetConnected
                    ? gt`Connect environment to launch a thread…`
                    : !canOperateTarget
                      ? gt`Read-only connection`
                      : gt`Launch a new thread in background…`
                }
                onChange={(event) =>
                  useCoordinatorHubStore
                    .getState()
                    .setQuickLaunchDraft(projectKey, event.target.value)
                }
                onKeyDown={handleKeyDown}
                onFocus={(event) => {
                  if (props.inSheet) {
                    event.currentTarget.scrollIntoView({ block: "nearest" });
                  }
                }}
              />
            </div>
            <Button
              type="submit"
              size="icon-sm"
              variant="default"
              disabled={!canSubmit}
              aria-label={gt`Launch thread`}
            >
              {submitting ? <Spinner size="xs" /> : <ArrowUpIcon aria-hidden />}
            </Button>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {selectedModelSelection !== null && modelResolution.instanceEntries.length > 0 ? (
              <div className="min-w-0 max-w-full">
                <ProviderModelPicker
                  environmentId={targetEnvironmentId}
                  workspaceCwd={targetProject?.workspaceRoot ?? null}
                  activeInstanceId={selectedModelSelection.instanceId}
                  model={selectedModelSelection.model}
                  lockedProvider={null}
                  instanceEntries={modelResolution.instanceEntries}
                  modelOptionsByInstance={modelResolution.modelOptionsByInstance}
                  size="xs"
                  compact
                  isComposerOwned
                  disabled={disabledInput}
                  popupAlign="start"
                  triggerSuffix={effortTrigger.suffix}
                  triggerDetail={effortTrigger.detail}
                  onInstanceModelChange={handleModelChange}
                  effortColumn={<ComposerEffortColumn traits={traitsInput} />}
                  footer={
                    <ComposerPickerFooter
                      traits={traitsInput}
                      runtimeMode={workspaceAndPermissions.runtimeMode}
                      runtimeModeOptions={runtimeModeOptions}
                      onRuntimeModeChange={(mode) =>
                        setOverrideState({
                          ...activeOverrides,
                          projectKey,
                          runtimeMode: mode,
                        })
                      }
                    />
                  }
                />
              </div>
            ) : null}

            {targetEnvironmentId !== null && targetResolution.availableEnvironments.length > 0 ? (
              <div className="min-w-0 max-w-full">
                <BranchToolbarEnvironmentSelector
                  envLocked={disabledInput || targetResolution.availableEnvironments.length <= 1}
                  environmentId={targetEnvironmentId}
                  availableEnvironments={targetResolution.availableEnvironments}
                  onEnvironmentChange={(nextEnvironmentId) =>
                    setOverrideState({
                      ...activeOverrides,
                      projectKey,
                      environmentId: nextEnvironmentId,
                    })
                  }
                />
              </div>
            ) : null}

            {workspaceAndPermissions.workspaceModesOffered ? (
              <div className="min-w-0 max-w-full">
                <BranchToolbarEnvModeSelector
                  envLocked={disabledInput}
                  effectiveEnvMode={workspaceAndPermissions.envMode}
                  activeWorktreePath={null}
                  onEnvModeChange={(nextMode) =>
                    setOverrideState({
                      ...activeOverrides,
                      projectKey,
                      envMode: nextMode,
                    })
                  }
                />
              </div>
            ) : null}
          </div>
        </form>
      </div>
    </ComposerHandleContext>
  );
}
