import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_MODEL_TIERS_CONFIG,
  type ModelTierCost,
  type ModelTierDefinition,
  type ModelTierExhaustedPolicy,
  type ModelTierId,
  type ModelTiersConfig,
  type ProjectModelTierOverrides,
} from "@t3tools/contracts/modelTiers";
import type { ServerSettings, UnifiedSettings } from "@t3tools/contracts/settings";
import {
  addModelTierCandidate,
  addModelTierDefinition,
  addProjectTierCandidate,
  clearProjectTierOverride,
  formatSelectionOptionsSummary,
  isProjectTierOverrideActive,
  listEditableModelTiers,
  MODEL_TIER_COST_OPTIONS,
  modelTierCopy,
  modelTierReservePercentChoices,
  moveModelTierCandidate,
  moveProjectTierCandidate,
  nextAvailableModelTierId,
  removeModelTierCandidate,
  removeModelTierDefinition,
  removeProjectTierAddition,
  resolveProjectTierCandidates,
  setModelTiersEnabled,
  toggleProjectTierCandidateDisabled,
  updateModelTierCandidate,
  updateModelTierDefinition,
} from "@t3tools/client-runtime/state/model-tiers";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EyeIcon,
  EyeOffIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function resolveCandidateDisplayLabel(
  selection: ModelSelection,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): { readonly primary: string; readonly secondary: string | null } {
  const entry = entries.find((item) => item.instanceId === selection.instanceId);
  const model = entry?.models.find((item) => item.slug === selection.model);
  const providerLabel = entry?.displayName ?? selection.instanceId;
  const modelLabel = model?.name || selection.model;
  const optionsSummary = formatSelectionOptionsSummary(selection);
  return {
    primary: `${providerLabel} · ${modelLabel}`,
    secondary: optionsSummary,
  };
}

function CandidateAdder({
  environmentId,
  entries,
  providers,
  settings,
  disabled,
  onAdd,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: typeof EMPTY_SERVER_PROVIDERS;
  readonly settings: UnifiedSettings;
  readonly disabled: boolean;
  readonly onAdd: (selection: ModelSelection, cost: ModelTierCost) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [draftSelection, setDraftSelection] = useState<ModelSelection | null>(null);
  const [cost, setCost] = useState<ModelTierCost>("medium");

  const firstSelectable =
    entries.find((entry) => entry.enabled && entry.isAvailable && entry.models.length > 0) ??
    entries.find((entry) => entry.models.length > 0);
  const fallbackSelection: ModelSelection | null =
    firstSelectable && firstSelectable.models[0]
      ? { instanceId: firstSelectable.instanceId, model: firstSelectable.models[0].slug }
      : null;
  const activeSelection = draftSelection ?? fallbackSelection;
  const activeEntry = entries.find((entry) => entry.instanceId === activeSelection?.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    activeSelection?.instanceId,
    activeSelection?.model,
  );

  if (!open) {
    return (
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={disabled || activeSelection === null}
        onClick={() => {
          setDraftSelection(fallbackSelection);
          setCost("medium");
          setOpen(true);
        }}
      >
        <PlusIcon className="size-3" aria-hidden="true" />
        {m(modelTierCopy.addCandidate)}
      </Button>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {activeSelection ? (
        <>
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={activeSelection.instanceId}
            model={activeSelection.model}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={modelOptions}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            settingLabel={m(modelTierCopy.addCandidate)}
            onInstanceModelChange={(instanceId, model) =>
              setDraftSelection(pickModelSelection(activeSelection, instanceId, model))
            }
          />
          {activeEntry ? (
            <TraitsPicker
              provider={activeEntry.driverKind}
              models={activeEntry.models}
              model={activeSelection.model}
              modelOptions={activeSelection.options ?? []}
              allowPromptInjectedEffort={false}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onModelOptionsChange={(options) =>
                setDraftSelection(
                  createModelSelection(activeSelection.instanceId, activeSelection.model, options),
                )
              }
            />
          ) : null}
          <Select
            value={cost}
            onValueChange={(value) => {
              if (value === "low" || value === "medium" || value === "high") setCost(value);
            }}
          >
            <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={gt`Candidate cost`}>
              <SelectValue>{m(modelTierCopy.costLabel(cost))}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {MODEL_TIER_COST_OPTIONS.map((option) => (
                <SelectItem key={option} value={option}>
                  {m(modelTierCopy.costLabel(option))}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            type="button"
            size="xs"
            disabled={disabled}
            onClick={() => {
              onAdd(activeSelection, cost);
              setOpen(false);
            }}
          >
            {gt`Add`}
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>
            {gt`Cancel`}
          </Button>
        </>
      ) : null}
    </div>
  );
}

export function GlobalTierRow({
  tierId,
  tier,
  environmentId,
  entries,
  providers,
  settings,
  disabled,
  canRemoveTier,
  onUpdateTier,
  onRemoveTier,
  onAddCandidate,
  onMoveCandidate,
  onUpdateCandidate,
  onRemoveCandidate,
}: {
  readonly tierId: ModelTierId;
  readonly tier: ModelTierDefinition;
  readonly environmentId: EnvironmentId | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: typeof EMPTY_SERVER_PROVIDERS;
  readonly settings: UnifiedSettings;
  readonly disabled: boolean;
  readonly canRemoveTier: boolean;
  readonly onUpdateTier: (
    patch: Partial<
      Pick<ModelTierDefinition, "name" | "scenario" | "minRemainingPercent" | "onExhausted">
    >,
  ) => void;
  readonly onRemoveTier: () => void;
  readonly onAddCandidate: (selection: ModelSelection, cost: ModelTierCost) => void;
  readonly onMoveCandidate: (candidateId: string, direction: "up" | "down") => void;
  readonly onUpdateCandidate: (
    candidateId: string,
    patch: { readonly cost?: ModelTierCost; readonly enabled?: boolean },
  ) => void;
  readonly onRemoveCandidate: (candidateId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [editingMeta, setEditingMeta] = useState(false);
  const [nameDraft, setNameDraft] = useState(tier.name);
  const [scenarioDraft, setScenarioDraft] = useState(tier.scenario);

  return (
    <div className="space-y-3 px-3 py-3 sm:px-4" data-testid={`model-tier-${tierId}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-medium text-muted-foreground">{tierId}</span>
            <h3 className="text-sm font-medium text-foreground" dir="auto">
              {tier.name}
            </h3>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => {
                setNameDraft(tier.name);
                setScenarioDraft(tier.scenario);
                setEditingMeta(!editingMeta);
              }}
            >
              {editingMeta ? gt`Cancel` : gt`Rename`}
            </Button>
          </div>
          {tier.scenario ? (
            <p className="text-xs text-muted-foreground" dir="auto">
              {tier.scenario}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Select
            value={tier.onExhausted}
            disabled={disabled}
            onValueChange={(value) => {
              if (value === "ask" || value === "downgrade") {
                onUpdateTier({ onExhausted: value as ModelTierExhaustedPolicy });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label={gt`${{ id: tierId }} exhaustion policy`}
            >
              <SelectValue>{m(modelTierCopy.exhaustedPolicyLabel(tier.onExhausted))}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              <SelectItem value="ask">{m(modelTierCopy.onExhaustedAsk)}</SelectItem>
              <SelectItem value="downgrade">{m(modelTierCopy.onExhaustedDowngrade)}</SelectItem>
            </SelectPopup>
          </Select>

          <Select
            value={String(tier.minRemainingPercent)}
            disabled={disabled}
            onValueChange={(value) => {
              const parsed = Number(value);
              if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
                onUpdateTier({ minRemainingPercent: parsed });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label={gt`${{ id: tierId }} minimum quota reserve`}
            >
              <SelectValue>{gt`Reserve ${{ percent: tier.minRemainingPercent }}%`}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {modelTierReservePercentChoices(tier.minRemainingPercent).map((percent) => (
                <SelectItem key={percent} value={String(percent)}>
                  {gt`Reserve ${{ percent }}%`}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          {canRemoveTier ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={disabled}
              aria-label={gt`Remove tier ${{ id: tierId }}`}
              onClick={onRemoveTier}
            >
              <Trash2Icon className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>

      {editingMeta ? (
        <form
          className="flex flex-wrap items-end gap-2 pt-1"
          onSubmit={(event) => {
            event.preventDefault();
            onUpdateTier({ name: nameDraft, scenario: scenarioDraft.trim() });
            setEditingMeta(false);
          }}
        >
          <label className="min-w-36 flex-1 space-y-1 text-xs text-muted-foreground">
            <span>{m(modelTierCopy.tierNameLabel)}</span>
            <Input
              size="sm"
              value={nameDraft}
              disabled={disabled}
              placeholder={m(modelTierCopy.tierNamePlaceholder)}
              onChange={(event) => setNameDraft(event.target.value)}
            />
          </label>
          <label className="min-w-56 flex-[2] space-y-1 text-xs text-muted-foreground">
            <span>{m(modelTierCopy.tierScenarioLabel)}</span>
            <Input
              size="sm"
              value={scenarioDraft}
              disabled={disabled}
              placeholder={m(modelTierCopy.tierScenarioPlaceholder)}
              onChange={(event) => setScenarioDraft(event.target.value)}
            />
          </label>
          <Button type="submit" size="sm" disabled={disabled || nameDraft.trim().length === 0}>
            {gt`Save`}
          </Button>
        </form>
      ) : null}

      {tier.candidates.length === 0 ? (
        <p className="text-xs text-muted-foreground">{m(modelTierCopy.noCandidates)}</p>
      ) : (
        <ol role="list" className="divide-y divide-border/50 rounded-lg border border-border/60">
          {tier.candidates.map((candidate, index) => {
            const label = resolveCandidateDisplayLabel(candidate.selection, entries);
            const isDisabled = candidate.enabled === false;
            return (
              <li
                key={candidate.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="w-5 shrink-0 font-mono text-muted-foreground tabular-nums">
                    {index + 1}.
                  </span>
                  <span
                    className={
                      isDisabled
                        ? "min-w-0 truncate text-muted-foreground line-through"
                        : "min-w-0 truncate font-medium text-foreground"
                    }
                    dir="auto"
                  >
                    {label.primary}
                  </span>
                  {label.secondary ? (
                    <span className="shrink-0 text-muted-foreground">{label.secondary}</span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Select
                    value={candidate.cost}
                    disabled={disabled}
                    onValueChange={(value) => {
                      if (value === "low" || value === "medium" || value === "high") {
                        onUpdateCandidate(candidate.id, { cost: value });
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-auto min-w-0"
                      aria-label={gt`Cost for ${{ model: label.primary }}`}
                    >
                      <SelectValue>{m(modelTierCopy.costLabel(candidate.cost))}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end">
                      {MODEL_TIER_COST_OPTIONS.map((option) => (
                        <SelectItem key={option} value={option}>
                          {m(modelTierCopy.costLabel(option))}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>

                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || index === 0}
                    aria-label={gt`Move ${{ model: label.primary }} up`}
                    onClick={() => onMoveCandidate(candidate.id, "up")}
                  >
                    <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || index === tier.candidates.length - 1}
                    aria-label={gt`Move ${{ model: label.primary }} down`}
                    onClick={() => onMoveCandidate(candidate.id, "down")}
                  >
                    <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled}
                    aria-label={
                      isDisabled
                        ? gt`Enable ${{ model: label.primary }}`
                        : gt`Disable ${{ model: label.primary }}`
                    }
                    onClick={() => onUpdateCandidate(candidate.id, { enabled: isDisabled })}
                  >
                    {isDisabled ? (
                      <EyeOffIcon className="size-3.5" aria-hidden="true" />
                    ) : (
                      <EyeIcon className="size-3.5" aria-hidden="true" />
                    )}
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled}
                    aria-label={gt`Remove ${{ model: label.primary }}`}
                    onClick={() => onRemoveCandidate(candidate.id)}
                  >
                    <Trash2Icon className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <CandidateAdder
        environmentId={environmentId}
        entries={entries}
        providers={providers}
        settings={settings}
        disabled={disabled}
        onAdd={onAddCandidate}
      />
    </div>
  );
}

export function ProjectTierRow({
  tierId,
  tier,
  overrides,
  environmentId,
  entries,
  providers,
  settings,
  disabled,
  onSaveOverrides,
}: {
  readonly tierId: ModelTierId;
  readonly tier: ModelTierDefinition;
  readonly overrides: ProjectModelTierOverrides | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: typeof EMPTY_SERVER_PROVIDERS;
  readonly settings: UnifiedSettings;
  readonly disabled: boolean;
  readonly onSaveOverrides: (next: ProjectModelTierOverrides) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const tierOverride = overrides?.[tierId];
  const isOverridden = isProjectTierOverrideActive(tierOverride);
  const resolved = resolveProjectTierCandidates(tier, tierOverride);

  return (
    <div className="space-y-2.5 px-3 py-3 sm:px-4" data-testid={`project-model-tier-${tierId}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-xs font-medium text-muted-foreground">{tierId}</span>
          <h3 className="text-sm font-medium text-foreground" dir="auto">
            {tier.name}
          </h3>
          <span className="text-xs text-muted-foreground">
            {m(isOverridden ? modelTierCopy.overriddenBadge : modelTierCopy.inheritedBadge)}
          </span>
        </div>
        {isOverridden ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            onClick={() => onSaveOverrides(clearProjectTierOverride(overrides, tierId))}
          >
            <RotateCcwIcon className="size-3" aria-hidden="true" />
            {m(modelTierCopy.restoreInherited)}
          </Button>
        ) : null}
      </div>

      {resolved.length === 0 ? (
        <p className="text-xs text-muted-foreground">{m(modelTierCopy.noCandidates)}</p>
      ) : (
        <ol role="list" className="divide-y divide-border/50 rounded-lg border border-border/60">
          {resolved.map((entry, index) => {
            const label = resolveCandidateDisplayLabel(entry.candidate.selection, entries);
            return (
              <li
                key={entry.candidate.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="w-5 shrink-0 font-mono text-muted-foreground tabular-nums">
                    {index + 1}.
                  </span>
                  <span
                    className={
                      !entry.effectiveEnabled
                        ? "min-w-0 truncate text-muted-foreground line-through"
                        : "min-w-0 truncate font-medium text-foreground"
                    }
                    dir="auto"
                  >
                    {label.primary}
                  </span>
                  {label.secondary ? (
                    <span className="shrink-0 text-muted-foreground">{label.secondary}</span>
                  ) : null}
                  {entry.isAddition ? (
                    <span className="shrink-0 text-muted-foreground">
                      · {m(modelTierCopy.projectAdditionBadge)}
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || index === 0}
                    aria-label={gt`Move ${{ model: label.primary }} up`}
                    onClick={() =>
                      onSaveOverrides(
                        moveProjectTierCandidate(tier, overrides, tierId, entry.candidate.id, "up"),
                      )
                    }
                  >
                    <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || index === resolved.length - 1}
                    aria-label={gt`Move ${{ model: label.primary }} down`}
                    onClick={() =>
                      onSaveOverrides(
                        moveProjectTierCandidate(
                          tier,
                          overrides,
                          tierId,
                          entry.candidate.id,
                          "down",
                        ),
                      )
                    }
                  >
                    <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  {!entry.globallyDisabled ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={disabled}
                      aria-label={
                        entry.projectDisabled
                          ? gt`Enable ${{ model: label.primary }}`
                          : gt`Disable ${{ model: label.primary }}`
                      }
                      onClick={() =>
                        onSaveOverrides(
                          toggleProjectTierCandidateDisabled(
                            tier,
                            overrides,
                            tierId,
                            entry.candidate.id,
                          ),
                        )
                      }
                    >
                      {entry.projectDisabled ? (
                        <EyeOffIcon className="size-3.5" aria-hidden="true" />
                      ) : (
                        <EyeIcon className="size-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  ) : null}
                  {entry.isAddition ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={disabled}
                      aria-label={gt`Remove ${{ model: label.primary }}`}
                      onClick={() =>
                        onSaveOverrides(
                          removeProjectTierAddition(tier, overrides, tierId, entry.candidate.id),
                        )
                      }
                    >
                      <Trash2Icon className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <CandidateAdder
        environmentId={environmentId}
        entries={entries}
        providers={providers}
        settings={settings}
        disabled={disabled}
        onAdd={(selection, cost) =>
          onSaveOverrides(addProjectTierCandidate(tier, overrides, tierId, selection, cost))
        }
      />
    </div>
  );
}

export interface CoordinatorModelTiersSectionViewProps {
  readonly isProjectScope: boolean;
  readonly requiresSingleEnvironment: boolean;
  readonly modelTiers: ModelTiersConfig;
  readonly activeProjectOverrides: ProjectModelTierOverrides | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: typeof EMPTY_SERVER_PROVIDERS;
  readonly settings: UnifiedSettings;
  readonly globalWritable: boolean;
  readonly projectOverridesWritable: boolean;
  readonly modelTiersManagedBy?: string | undefined;
  readonly serverScoped?: boolean;
  readonly onSaveGlobalTiers: (next: ModelTiersConfig) => void;
  readonly onSaveProjectOverrides: (next: ProjectModelTierOverrides) => void;
}

export function CoordinatorModelTiersSectionView({
  isProjectScope,
  requiresSingleEnvironment,
  modelTiers,
  activeProjectOverrides,
  environmentId,
  entries,
  providers,
  settings,
  globalWritable,
  projectOverridesWritable,
  modelTiersManagedBy,
  serverScoped = true,
  onSaveGlobalTiers,
  onSaveProjectOverrides,
}: CoordinatorModelTiersSectionViewProps) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const editableTiers = listEditableModelTiers(modelTiers);
  const nextTierId = nextAvailableModelTierId(modelTiers);

  return (
    <SettingsSection
      id="model-tiers-section"
      title={m(modelTierCopy.sectionTitle)}
      description={
        isProjectScope
          ? modelTiersManagedBy !== undefined
            ? gt`Managed by ${{ organization: modelTiersManagedBy }}.`
            : m(modelTierCopy.projectScopeHint)
          : undefined
      }
      headerAction={
        !isProjectScope &&
        !requiresSingleEnvironment &&
        modelTiers.enabled &&
        nextTierId !== null ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!globalWritable}
            onClick={() => onSaveGlobalTiers(addModelTierDefinition(modelTiers, nextTierId, m))}
          >
            <PlusIcon className="size-3" aria-hidden="true" />
            {m(modelTierCopy.addTier)} ({nextTierId})
          </Button>
        ) : null
      }
    >
      {requiresSingleEnvironment ? (
        <SettingsRow
          title={m(modelTierCopy.enableTitle)}
          description={m(modelTierCopy.globalOnlyNotice)}
        />
      ) : !isProjectScope ? (
        <SettingsRow
          {...(serverScoped ? { serverScoped: true, settingKeys: ["modelTiers"] as const } : {})}
          {...setting("model-tiers")}
          title={m(modelTierCopy.enableTitle)}
          description={m(modelTierCopy.enableDescription)}
          control={
            <Switch
              checked={modelTiers.enabled}
              disabled={!globalWritable}
              aria-label={m(modelTierCopy.enableTitle)}
              onCheckedChange={(checked) =>
                onSaveGlobalTiers(setModelTiersEnabled(modelTiers, Boolean(checked), m))
              }
            />
          }
        />
      ) : null}

      {requiresSingleEnvironment ? null : modelTiers.enabled ? (
        editableTiers.length === 0 ? (
          <SettingsRow title={m(modelTierCopy.noConfiguredTiers)} />
        ) : isProjectScope ? (
          editableTiers.map(({ id, tier }) => (
            <ProjectTierRow
              key={id}
              tierId={id}
              tier={tier}
              overrides={activeProjectOverrides}
              environmentId={environmentId}
              entries={entries}
              providers={providers}
              settings={settings}
              disabled={!projectOverridesWritable}
              onSaveOverrides={onSaveProjectOverrides}
            />
          ))
        ) : (
          editableTiers.map(({ id, tier }) => (
            <GlobalTierRow
              key={id}
              tierId={id}
              tier={tier}
              environmentId={environmentId}
              entries={entries}
              providers={providers}
              settings={settings}
              disabled={!globalWritable}
              canRemoveTier={editableTiers.length > 1}
              onUpdateTier={(patch) =>
                onSaveGlobalTiers(updateModelTierDefinition(modelTiers, id, patch))
              }
              onRemoveTier={() => onSaveGlobalTiers(removeModelTierDefinition(modelTiers, id))}
              onAddCandidate={(selection, cost) =>
                onSaveGlobalTiers(addModelTierCandidate(modelTiers, id, selection, cost))
              }
              onMoveCandidate={(candidateId, direction) =>
                onSaveGlobalTiers(moveModelTierCandidate(modelTiers, id, candidateId, direction))
              }
              onUpdateCandidate={(candidateId, patch) =>
                onSaveGlobalTiers(updateModelTierCandidate(modelTiers, id, candidateId, patch))
              }
              onRemoveCandidate={(candidateId) =>
                onSaveGlobalTiers(removeModelTierCandidate(modelTiers, id, candidateId))
              }
            />
          ))
        )
      ) : isProjectScope ? (
        <SettingsRow title={m(modelTierCopy.noConfiguredTiers)} />
      ) : null}
    </SettingsSection>
  );
}

export function CoordinatorModelTiersSettings() {
  const gt = useGT();
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateScopedSettings = useUpdateScopedSettings();
  const updateEnvironmentSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);

  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const requiresSingleEnvironment = !isProjectScope && targets.length > 1;
  const globalLock = useSettingsControlLock({ serverScoped: true, settingKeys: ["modelTiers"] });
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);

  const modelTiers: ModelTiersConfig = settings.modelTiers ?? DEFAULT_MODEL_TIERS_CONFIG;
  const modelTiersManagedBy = connectedEnvironments
    .map((env) => env.serverConfig?.managedPolicy)
    .find((policy) => isManagedSettingPath(policy, "modelTiers"))?.organization;
  const canWriteProjectOverrides =
    isProjectScope &&
    modelTiersManagedBy === undefined &&
    targets.length > 0 &&
    targets.every((entry) => entry.projectId !== null && writableIds.has(entry.environmentId));
  const [savingOverrides, setSavingOverrides] = useState(false);

  const saveGlobalTiers = (next: ModelTiersConfig) => {
    if (isProjectScope || requiresSingleEnvironment || targets.length !== 1 || !globalLock.writable)
      return;
    updateScopedSettings({ modelTiers: next });
  };

  const saveProjectOverrides = async (nextOverrides: ProjectModelTierOverrides) => {
    if (!canWriteProjectOverrides || savingOverrides) return;
    setSavingOverrides(true);
    const byEnv = new Map<
      EnvironmentId,
      Record<ProjectId, ServerSettings["projectSettingsOverrides"][ProjectId]>
    >();
    for (const candidate of targets) {
      if (candidate.projectId === null) continue;
      const envConfig = connectedEnvironments.find(
        (env) => env.environmentId === candidate.environmentId,
      )?.serverConfig;
      if (!envConfig) continue;
      const currentEntry = envConfig.settings.projectSettingsOverrides[candidate.projectId] ?? {};
      const nextEntry = {
        ...currentEntry,
        modelTierOverrides: nextOverrides,
      };
      const existing = byEnv.get(candidate.environmentId) ?? {};
      existing[candidate.projectId] = nextEntry;
      byEnv.set(candidate.environmentId, existing);
    }
    const results = await Promise.all(
      [...byEnv.entries()].map(([environmentId, projectSettingsOverrides]) =>
        updateEnvironmentSettings({
          environmentId,
          input: { patch: { projectSettingsOverrides } },
        }),
      ),
    );
    setSavingOverrides(false);
    if (results.some((result) => result._tag === "Failure")) {
      toastManager.add({
        type: "error",
        title: gt`Could not save project model tier overrides`,
      });
    }
  };

  const activeProjectOverrides =
    isProjectScope && target?.projectId != null
      ? connectedEnvironments.find((env) => env.environmentId === target.environmentId)
          ?.serverConfig?.settings.projectSettingsOverrides[target.projectId]?.modelTierOverrides
      : undefined;

  return (
    <CoordinatorModelTiersSectionView
      isProjectScope={isProjectScope}
      requiresSingleEnvironment={requiresSingleEnvironment}
      modelTiers={modelTiers}
      activeProjectOverrides={activeProjectOverrides}
      environmentId={representative?.environmentId ?? null}
      entries={entries}
      providers={providers}
      settings={settings}
      globalWritable={globalLock.writable}
      projectOverridesWritable={canWriteProjectOverrides && !savingOverrides}
      modelTiersManagedBy={modelTiersManagedBy}
      onSaveGlobalTiers={saveGlobalTiers}
      onSaveProjectOverrides={(next) => void saveProjectOverrides(next)}
    />
  );
}
