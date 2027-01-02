import { useAtomValue } from "@effect/atom-react";
import { linkedEnvironmentNames } from "@t3tools/client-runtime/link-request";
import {
  coordinatorSettingsCopy,
  selectDelegateEnvironment,
} from "@t3tools/client-runtime/state/coordinator-settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";

import { useMergedSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import {
  isDefaultDelegateInheritSelected,
  resolveDefaultCoordinatorModelSettingsPresentation,
  resolveDefaultDelegateEnvironmentPresentation,
  resolveDefaultDelegateModelSettingsPresentation,
  resolveDefaultModelSettingsPresentation,
} from "./ProjectDefaultsSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const LOCAL_EXECUTION_ENVIRONMENT_VALUE = "__local__";
const AUTO_EXECUTION_PROJECT_VALUE = "__auto__";
const OFFERS_NO_LINKS_ATOM = Atom.make(false).pipe(
  Atom.withLabel("coordinator-defaults:offers-no-links"),
);

export function CoordinatorDefaultsRows() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { scope, target } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const baseDefaultSelection = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers,
      settings,
      projectId: target?.projectId ?? null,
    },
    m,
  ).selection;

  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const mixedCoordinatorModel = useScopedSettingsMixed(["defaultCoordinatorModelSelection"]);
  const mixedThreadModel = useScopedSettingsMixed(["defaultDelegateModelSelection"]);
  const mixedExecutionEnvironment = useScopedSettingsMixed(["defaultDelegateEnvironment"]);

  const modelDisabledReason = useScopedModelDisabledReason(
    "defaultModelSelection",
    settings,
    entries,
  );

  // 1. Default Coordinator model
  const coordinatorModelPresentation = resolveDefaultCoordinatorModelSettingsPresentation(
    { entries, providers, settings },
    m,
  );
  const coordinatorSelection = coordinatorModelPresentation.selection ?? baseDefaultSelection;
  const coordinatorEntry = entries.find(
    (entry) => entry.instanceId === coordinatorSelection?.instanceId,
  );
  const coordinatorModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    coordinatorSelection?.instanceId,
    coordinatorSelection?.model,
  );
  const coordinatorDisabledReason =
    settings.defaultCoordinatorModelSelection !== null
      ? modelDisabledReason(
          settings.defaultCoordinatorModelSelection.instanceId,
          settings.defaultCoordinatorModelSelection.model,
        )
      : null;

  // 2. Default execution environment (remote target lookup)
  const allProjects = useProjects();
  const environmentIdentities = useEnvironmentIdentities();
  const representativeEnvId = representative?.environmentId ?? null;
  const offersLinks = useAtomValue(
    representativeEnvId === null
      ? OFFERS_NO_LINKS_ATOM
      : offersLinkedEnvironmentsAtom(representativeEnvId),
  );
  const linkedNamesQuery = useEnvironmentQuery(
    offersLinks && representativeEnvId !== null
      ? peerLinkEnvironment.names({ environmentId: representativeEnvId, input: {} })
      : null,
  );
  const linkedEnvironments = linkedEnvironmentNames({
    links: offersLinks ? (linkedNamesQuery.data?.links ?? []) : [],
    environments: environmentIdentities,
  });
  const knownEnvironmentLabels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const executionEnvPresentation = resolveDefaultDelegateEnvironmentPresentation(
    {
      settings,
      linkedEnvironments,
      knownEnvironmentLabels,
      linksLoaded: !offersLinks || linkedNamesQuery.data !== undefined,
    },
    m,
  );
  const remoteTargetEnv =
    !mixedExecutionEnvironment && settings.defaultDelegateEnvironment !== null
      ? environments.find(
          (environment) =>
            environment.environmentId === settings.defaultDelegateEnvironment?.environmentId,
        )
      : undefined;
  const remoteServerConfig = remoteTargetEnv?.serverConfig ?? null;
  const remoteMergedSettings = useMergedSettings(
    remoteServerConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const remoteProviders =
    remoteServerConfig !== null && remoteTargetEnv !== undefined
      ? providersByEnvironment.get(remoteTargetEnv.environmentId)
      : undefined;
  const usesRemoteProviders =
    remoteServerConfig !== null &&
    remoteTargetEnv !== undefined &&
    remoteProviders !== undefined &&
    remoteProviders.length > 0;
  const threadPickerEnvId = usesRemoteProviders
    ? remoteTargetEnv.environmentId
    : (representative?.environmentId ?? null);
  const threadPickerProviders = usesRemoteProviders ? remoteProviders : providers;
  const threadPickerSettings = usesRemoteProviders ? remoteMergedSettings : settings;
  const threadPickerEntries = providerInstanceEntriesFor(
    threadPickerProviders,
    threadPickerSettings,
    usesRemoteProviders ? null : (target?.projectId ?? null),
  );

  // 3. Default thread model
  const threadModelPresentation = resolveDefaultDelegateModelSettingsPresentation(
    {
      entries: threadPickerEntries,
      providers: threadPickerProviders,
      settings,
      targetEnvironmentProvidersLoaded:
        settings.defaultDelegateEnvironment === null || usesRemoteProviders,
    },
    m,
  );
  const threadFallbackSelection = usesRemoteProviders
    ? resolveDefaultModelSettingsPresentation(
        {
          entries: threadPickerEntries,
          providers: threadPickerProviders,
          settings: threadPickerSettings,
          projectId: null,
        },
        m,
      ).selection
    : (coordinatorSelection ?? baseDefaultSelection);
  const threadSelection = threadModelPresentation.selection ?? threadFallbackSelection;
  const threadEntry = threadPickerEntries.find(
    (entry) => entry.instanceId === threadSelection?.instanceId,
  );
  const threadModelOptions = getCustomModelOptionsByInstance(
    threadPickerSettings,
    threadPickerProviders,
    threadSelection?.instanceId,
    threadSelection?.model,
  );
  const threadDisabledReason =
    settings.defaultDelegateModelSelection !== null && settings.defaultDelegateEnvironment === null
      ? modelDisabledReason(
          settings.defaultDelegateModelSelection.instanceId,
          settings.defaultDelegateModelSelection.model,
        )
      : null;

  const remoteProjects =
    !mixedExecutionEnvironment && settings.defaultDelegateEnvironment !== null
      ? allProjects
          .filter(
            (project) =>
              project.environmentId === settings.defaultDelegateEnvironment?.environmentId &&
              !project.archivedAt &&
              !project.isScratch,
          )
          .toSorted((left, right) => left.title.localeCompare(right.title))
      : [];

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["defaultCoordinatorModelSelection"]}
        mixed={mixedCoordinatorModel}
        {...searchableSetting("default-coordinator-model")}
        description={m(
          isProjectScope
            ? coordinatorSettingsCopy.defaultCoordinatorModelProjectDescription
            : coordinatorSettingsCopy.defaultCoordinatorModelDescription,
        )}
        status={
          mixedCoordinatorModel
            ? gt`Defaults differ. Select one environment or choose a shared model to edit options.`
            : (coordinatorModelPresentation.providerNote ?? coordinatorDisabledReason)
        }
        resetAction={
          mixedCoordinatorModel || settings.defaultCoordinatorModelSelection !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset default Coordinator model to default`}
              onClick={() => updateSettings({ defaultCoordinatorModelSelection: null })}
            />
          ) : null
        }
        control={
          coordinatorSelection ? (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={representative?.environmentId ?? null}
                activeInstanceId={coordinatorSelection.instanceId}
                model={coordinatorSelection.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={coordinatorModelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerDetail={m(coordinatorSettingsCopy.defaultCoordinatorModelTitle)}
                {...(mixedCoordinatorModel
                  ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                  : settings.defaultCoordinatorModelSelection === null
                    ? { triggerLabel: gt`Automatic` }
                    : {})}
                getModelDisabledReason={modelDisabledReason}
                headerAction={{
                  label: gt`Automatic`,
                  selected:
                    !mixedCoordinatorModel && settings.defaultCoordinatorModelSelection === null,
                  onSelect: () => updateSettings({ defaultCoordinatorModelSelection: null }),
                }}
                onOpenProviderSetup={(instanceId) => {
                  if (representative)
                    void navigate({
                      to: "/settings/providers",
                      search: { environmentId: representative.environmentId, instanceId },
                    });
                }}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = modelDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt`Default Coordinator model not saved`,
                      description: reason,
                    });
                    return;
                  }
                  updateSettings({
                    defaultCoordinatorModelSelection: pickModelSelection(
                      mixedCoordinatorModel ? null : settings.defaultCoordinatorModelSelection,
                      instanceId,
                      model,
                    ),
                  });
                }}
              />
              {settings.defaultCoordinatorModelSelection !== null &&
              coordinatorEntry &&
              !mixedCoordinatorModel &&
              !coordinatorModelPresentation.providerNote &&
              !coordinatorDisabledReason ? (
                <TraitsPicker
                  provider={coordinatorEntry.driverKind}
                  models={coordinatorEntry.models}
                  model={coordinatorSelection.model}
                  modelOptions={coordinatorSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    updateSettings({
                      defaultCoordinatorModelSelection: createModelSelection(
                        coordinatorSelection.instanceId,
                        coordinatorSelection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              <T>No providers available</T>
            </span>
          )
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["defaultDelegateModelSelection"]}
        mixed={mixedThreadModel}
        {...searchableSetting("default-delegate-model")}
        description={m(
          isProjectScope
            ? coordinatorSettingsCopy.defaultThreadModelProjectDescription
            : coordinatorSettingsCopy.defaultThreadModelDescription,
        )}
        status={
          mixedThreadModel
            ? gt`Defaults differ. Select one environment or choose a shared model to edit options.`
            : (threadModelPresentation.providerNote ?? threadDisabledReason)
        }
        resetAction={
          mixedThreadModel || settings.defaultDelegateModelSelection !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset default thread model to default`}
              onClick={() => updateSettings({ defaultDelegateModelSelection: null })}
            />
          ) : null
        }
        control={
          threadSelection ? (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={threadPickerEnvId}
                activeInstanceId={threadSelection.instanceId}
                model={threadSelection.model}
                lockedProvider={null}
                instanceEntries={threadPickerEntries}
                modelOptionsByInstance={threadModelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerDetail={m(coordinatorSettingsCopy.defaultThreadModelTitle)}
                {...(mixedThreadModel
                  ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                  : settings.defaultDelegateModelSelection === null
                    ? {
                        triggerLabel: gt({
                          context: "no default thread model",
                        })`Inherit Coordinator model`,
                      }
                    : {})}
                {...(settings.defaultDelegateEnvironment === null
                  ? { getModelDisabledReason: modelDisabledReason }
                  : {})}
                headerAction={{
                  label: gt({ context: "no default thread model" })`Inherit Coordinator model`,
                  selected: isDefaultDelegateInheritSelected({
                    mixed: mixedThreadModel,
                    defaultDelegateModelSelection: settings.defaultDelegateModelSelection,
                  }),
                  onSelect: () => updateSettings({ defaultDelegateModelSelection: null }),
                }}
                onOpenProviderSetup={(instanceId) => {
                  if (threadPickerEnvId)
                    void navigate({
                      to: "/settings/providers",
                      search: { environmentId: threadPickerEnvId, instanceId },
                    });
                }}
                onInstanceModelChange={(instanceId, model) => {
                  const reason =
                    settings.defaultDelegateEnvironment === null
                      ? modelDisabledReason(instanceId, model)
                      : null;
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt`Default thread model not saved`,
                      description: reason,
                    });
                    return;
                  }
                  updateSettings({
                    defaultDelegateModelSelection: pickModelSelection(
                      mixedThreadModel ? null : settings.defaultDelegateModelSelection,
                      instanceId,
                      model,
                    ),
                  });
                }}
              />
              {settings.defaultDelegateModelSelection !== null &&
              threadEntry &&
              !mixedThreadModel &&
              !threadModelPresentation.providerNote &&
              !threadDisabledReason ? (
                <TraitsPicker
                  provider={threadEntry.driverKind}
                  models={threadEntry.models}
                  model={threadSelection.model}
                  modelOptions={threadSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    updateSettings({
                      defaultDelegateModelSelection: createModelSelection(
                        threadSelection.instanceId,
                        threadSelection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              <T>No providers available</T>
            </span>
          )
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["defaultDelegateEnvironment"]}
        mixed={mixedExecutionEnvironment}
        {...searchableSetting("default-delegate-environment")}
        description={m(
          isProjectScope
            ? coordinatorSettingsCopy.defaultExecutionEnvironmentProjectDescription
            : coordinatorSettingsCopy.defaultExecutionEnvironmentDescription,
        )}
        status={
          mixedExecutionEnvironment
            ? gt`Defaults differ. Select one environment or choose a shared target.`
            : executionEnvPresentation.note
        }
        resetAction={
          mixedExecutionEnvironment || settings.defaultDelegateEnvironment !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset default execution environment to default`}
              onClick={() => updateSettings({ defaultDelegateEnvironment: null })}
            />
          ) : null
        }
        control={
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <Select
              value={
                mixedExecutionEnvironment
                  ? null
                  : (settings.defaultDelegateEnvironment?.environmentId ??
                    LOCAL_EXECUTION_ENVIRONMENT_VALUE)
              }
              onValueChange={(value) => {
                if (!value) return;
                updateSettings({
                  defaultDelegateEnvironment: selectDelegateEnvironment(
                    settings.defaultDelegateEnvironment,
                    value === LOCAL_EXECUTION_ENVIRONMENT_VALUE ? null : (value as EnvironmentId),
                    { mixed: mixedExecutionEnvironment },
                  ),
                });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={m(coordinatorSettingsCopy.defaultExecutionEnvironmentTitle)}
              >
                <SelectValue>
                  {mixedExecutionEnvironment
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : (executionEnvPresentation.environmentLabel ?? gt`This environment`)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value={LOCAL_EXECUTION_ENVIRONMENT_VALUE}>
                  <T>This environment</T>
                </SelectItem>
                {[...linkedEnvironments.entries()].map(([envId, label]) => (
                  <SelectItem key={envId} value={envId}>
                    {label}
                  </SelectItem>
                ))}
                {executionEnvPresentation.environmentId !== null &&
                !linkedEnvironments.has(executionEnvPresentation.environmentId) ? (
                  <SelectItem value={executionEnvPresentation.environmentId}>
                    {executionEnvPresentation.environmentLabel}
                  </SelectItem>
                ) : null}
              </SelectPopup>
            </Select>
            {!mixedExecutionEnvironment && settings.defaultDelegateEnvironment !== null ? (
              <Select
                value={
                  settings.defaultDelegateEnvironment.projectId ?? AUTO_EXECUTION_PROJECT_VALUE
                }
                onValueChange={(value) => {
                  if (!value || settings.defaultDelegateEnvironment === null) return;
                  const environmentId = settings.defaultDelegateEnvironment.environmentId;
                  updateSettings({
                    defaultDelegateEnvironment:
                      value === AUTO_EXECUTION_PROJECT_VALUE
                        ? { environmentId }
                        : { environmentId, projectId: value as ProjectId },
                  });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Default execution project`}>
                  <SelectValue>
                    {executionEnvPresentation.projectId === null
                      ? gt`Auto project`
                      : (remoteProjects.find(
                          (project) => project.id === executionEnvPresentation.projectId,
                        )?.title ?? executionEnvPresentation.projectId)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end">
                  <SelectItem value={AUTO_EXECUTION_PROJECT_VALUE}>
                    <T>Auto (match repo or sole project)</T>
                  </SelectItem>
                  {remoteProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                  {executionEnvPresentation.projectId !== null &&
                  !remoteProjects.some(
                    (project) => project.id === executionEnvPresentation.projectId,
                  ) ? (
                    <SelectItem value={executionEnvPresentation.projectId}>
                      {executionEnvPresentation.projectId}
                    </SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
            ) : null}
          </div>
        }
      />
    </>
  );
}

export function CoordinatorDefaultsSettings() {
  const subsection = useSettingsSubsection();
  return (
    <SettingsSection {...subsection("coordinator-defaults")}>
      <CoordinatorDefaultsRows />
    </SettingsSection>
  );
}
