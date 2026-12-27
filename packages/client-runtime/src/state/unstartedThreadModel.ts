import { isProviderAvailable, type ModelSelection, type ServerProvider } from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";

/**
 * An unstarted thread's model is only a seed, such as the Codex default of the thread the server
 * makes at startup. A seed whose provider instance is removed, disabled, or known not to be
 * installed (not one still being checked) gives way to the client's default for a new thread.
 */
export function resolveUnstartedThreadModelSelection(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "latestRun" | "itemCount" | "runtime">,
  providers: ReadonlyArray<ServerProvider>,
  resolveDefault: () => ModelSelection | null,
): ModelSelection {
  const selection = thread.modelSelection;
  if (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime) return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const unusable =
    provider === undefined
      ? providers.length > 0
      : !provider.enabled ||
        provider.status === "disabled" ||
        (!provider.installed &&
          // A provider's first status, before its check finishes, also reads as not installed.
          !(provider.status === "warning" && provider.auth.status === "unknown"));
  return (unusable ? resolveDefault() : null) ?? selection;
}

export function isCoordinatorInstance(entry: {
  readonly instanceId: string;
  readonly displayName?: string | null | undefined;
}) {
  return /coordinator/i.test(entry.instanceId) || /coordinator/i.test(entry.displayName ?? "");
}

/** Automatic picks can turn an ordinary draft into a read-only coordinator on the server. */
export function classicThreadModels(providers: readonly ServerProvider[]) {
  const preferOrdinary = providers.some(
    (provider) =>
      provider.enabled &&
      isProviderAvailable(provider) &&
      provider.installed &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      !isCoordinatorInstance(provider),
  );
  const allows = (instanceId: string) =>
    !preferOrdinary ||
    !isCoordinatorInstance(
      providers.find((provider) => provider.instanceId === instanceId) ?? { instanceId },
    );
  return {
    providers: preferOrdinary
      ? providers.filter((provider) => !isCoordinatorInstance(provider))
      : providers,
    allows,
    selection: (selection: ModelSelection | null | undefined) =>
      selection && allows(selection.instanceId) ? selection : null,
  };
}
