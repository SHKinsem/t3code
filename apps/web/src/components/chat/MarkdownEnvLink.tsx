import { useAtomValue } from "@effect/atom-react";
import {
  formatEnvChipDisplayLabel,
  formatEnvChipTooltip,
  formatEnvOsLabel,
  formatEnvRoleLabel,
  formatEnvStatusLabel,
  type EnvCodeResolution,
  type ResolvedEnvOnlineStatus,
} from "@t3tools/client-runtime/state/env-links";
import { AuthAccessReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MarkdownEnvLink as ParsedMarkdownEnvLink } from "@t3tools/shared/envLinks";
import { shortEnvLink } from "@t3tools/shared/envShortId";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { CircleDashedIcon, ServerOffIcon, Settings2Icon } from "lucide-react";
import { use, useState } from "react";

import { SideThreadsOpenContext } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { shortEnvLinks } from "~/state/orchestration";
import { useEnvironmentScope } from "~/state/session";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

interface MarkdownEnvLinkProps {
  readonly environmentId: EnvironmentId;
  readonly link: ParsedMarkdownEnvLink;
  readonly label: string | null;
  readonly includeMachineNameOnLocal?: boolean | undefined;
}

function envStatusDotClass(status: ResolvedEnvOnlineStatus): string {
  switch (status) {
    case "online":
      return "bg-success";
    case "wake":
      return "bg-warning";
    case "offline":
    case "unlinked":
      return "bg-muted-foreground/60";
  }
}

export function MarkdownEnvLink(props: MarkdownEnvLinkProps) {
  const { link } = props;
  const resolution = useAtomValue(
    "kind" in link
      ? link.kind === "environment"
        ? shortEnvLinks.byEnvironmentId(props.environmentId, link.environmentId)
        : shortEnvLinks.target(props.environmentId, { code: link.code })
      : shortEnvLinks.target(props.environmentId, link),
  );
  return (
    <EnvLinkPill
      sourceEnvironmentId={props.environmentId}
      resolution={resolution}
      label={props.label}
      includeMachineNameOnLocal={props.includeMachineNameOnLocal}
    />
  );
}

function EnvLinkPill({
  sourceEnvironmentId,
  resolution,
  label,
  includeMachineNameOnLocal,
}: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly resolution: EnvCodeResolution;
  readonly label: string | null;
  readonly includeMachineNameOnLocal?: boolean | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const canOpenAppRoutes = use(SideThreadsOpenContext);
  const targetEnvId =
    resolution.status === "resolved" && resolution.savedInCatalog ? resolution.environmentId : null;
  const canReadSourceAccess = useEnvironmentScope(sourceEnvironmentId, AuthAccessReadScope);
  const canWriteSourceSettings = useEnvironmentScope(sourceEnvironmentId, AuthSettingsWriteScope);
  const canReadTargetAccess = useEnvironmentScope(targetEnvId, AuthAccessReadScope);
  const canWriteTargetSettings = useEnvironmentScope(targetEnvId, AuthSettingsWriteScope);
  const canOpenSettings =
    canOpenAppRoutes &&
    (canReadSourceAccess ||
      canWriteSourceSettings ||
      canReadTargetAccess ||
      canWriteTargetSettings);

  const displayLabel = formatEnvChipDisplayLabel(
    resolution,
    { includeMachineNameOnLocal, writtenLabel: label },
    messages,
  );

  // Unknown, ambiguous, loading, or historical unlinked environments degrade gracefully to a static gray pill.
  if (resolution.status !== "resolved" || !resolution.active) {
    const isUnlinkedSnapshot = resolution.status === "resolved" && !resolution.active;
    const tooltip = formatEnvChipTooltip(resolution, messages);
    const shortHref = resolution.shortHref || shortEnvLink(resolution.code);
    return (
      <SharedTooltipTrigger
        className="whitespace-pre-wrap"
        label={tooltip}
        render={
          <ContextChip
            kind="environment"
            state="unresolved"
            tabIndex={0}
            aria-label={gt`Environment, ${{ label: displayLabel }}`}
            data-markdown-copy={shortHref}
            data-env-status={isUnlinkedSnapshot ? "unlinked" : resolution.status}
            className="min-w-0 max-w-[min(100%,16rem)] gap-1.5 rounded-md border border-border/50 bg-muted/40 px-1.5 py-0.5 align-middle text-xs whitespace-nowrap text-muted-foreground"
          >
            {isUnlinkedSnapshot ? (
              <ServerOffIcon aria-hidden className="size-3.5 shrink-0 opacity-80" />
            ) : (
              <CircleDashedIcon aria-hidden className="size-3.5 shrink-0 opacity-80" />
            )}
            <ContextChipLabel className="truncate" dir={textDirection(displayLabel)}>
              {displayLabel}
            </ContextChipLabel>
            {isUnlinkedSnapshot ? (
              <span
                aria-hidden
                data-env-dot="unlinked"
                className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
              />
            ) : null}
          </ContextChip>
        }
      />
    );
  }

  const dotClass = envStatusDotClass(resolution.onlineStatus);
  const statusLabel = formatEnvStatusLabel(resolution.onlineStatus, messages);
  const roleLabel = formatEnvRoleLabel(resolution.role, messages);
  const osLabel = formatEnvOsLabel(resolution.os, resolution.machine);

  const openSettings = () => {
    setOpen(false);
    if (canOpenSettings) {
      void navigate({ to: "/settings/connections" });
      return;
    }
    toastManager.add({
      type: "info",
      title: resolution.realLabel,
      description: `${roleLabel} · ${statusLabel} · ${resolution.shortHref}`,
    });
  };

  return (
    <PreviewCard open={open} onOpenChange={setOpen}>
      <PreviewCardTrigger
        delay={260}
        closeDelay={220}
        render={
          <ContextChip
            kind="environment"
            render={<button type="button" onClick={openSettings} />}
            aria-label={gt`Environment, ${{ label: displayLabel }}`}
            aria-description={`${resolution.realLabel} · ${statusLabel}`}
            data-markdown-copy={resolution.shortHref}
            data-env-status={resolution.onlineStatus}
            className="min-w-0 max-w-[min(100%,16rem)] gap-1.5 rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 align-middle text-xs whitespace-nowrap text-foreground hover:bg-muted"
          >
            <EnvironmentMachineIcon
              aria-hidden
              kind={resolution.machine}
              className="size-3.5 shrink-0"
            />
            <ContextChipLabel className="truncate" dir={textDirection(displayLabel)}>
              {displayLabel}
            </ContextChipLabel>
            <span
              aria-hidden
              data-env-dot={resolution.onlineStatus}
              className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
            />
          </ContextChip>
        }
      />
      {open && (
        <PreviewCardPopup variant="glass" align="center">
          <div className="flex w-72 max-w-(--available-width) flex-col gap-2 p-3 text-xs wrap-anywhere">
            <div className="flex items-center gap-2 font-medium">
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolution.machine}
                className="size-3.5 shrink-0"
              />
              <span dir={textDirection(resolution.realLabel)}>{resolution.realLabel}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
              <span>{statusLabel}</span>
              <span className="text-muted-foreground">·</span>
              <span className="text-muted-foreground">{roleLabel}</span>
            </div>
            <div className="text-muted-foreground">{osLabel}</div>
            <div className="font-mono text-2xs text-muted-foreground">{resolution.shortHref}</div>
            {canOpenSettings ? (
              <div className="flex items-center justify-between border-t border-border/60 pt-2">
                <Button size="micro" variant="outline" onClick={openSettings}>
                  <Settings2Icon aria-hidden />
                  <T>Connections settings</T>
                </Button>
              </div>
            ) : null}
          </div>
        </PreviewCardPopup>
      )}
    </PreviewCard>
  );
}
