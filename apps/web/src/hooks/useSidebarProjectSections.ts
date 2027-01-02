import { useAtomValue } from "@effect/atom-react";
import { createSidebarSectionsOptimisticController } from "@t3tools/client-runtime/state/sidebar-layout-sync";
import { normalizeSidebarProjectSections } from "@t3tools/client-runtime/state/sidebar-project-sections";
import type { SidebarProjectSectionsConfig } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";

import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { useUpdateEnvironmentSettings } from "./useSettings";
import { sidebarSyncAnchorAtom, sidebarSyncAnchorSectionsAtom } from "./useSidebarLayoutSync";

export function createSidebarProjectSectionsOptimisticController(deps: {
  readonly readServerConfig: () => SidebarProjectSectionsConfig;
  readonly subscribeServerConfig: (
    listener: (next: SidebarProjectSectionsConfig) => void,
  ) => () => void;
  readonly timeoutMs?: number;
}) {
  const controller = createSidebarSectionsOptimisticController(deps);
  return {
    ...controller,
    // Keep Zustand-like `store.getState()` shim for existing controller unit tests.
    store: {
      getState: controller.getSnapshot,
    },
  };
}

const defaultOptimisticController = createSidebarSectionsOptimisticController({
  readServerConfig: () => appAtomRegistry.get(sidebarSyncAnchorSectionsAtom),
  subscribeServerConfig: (listener) =>
    subscribeAtomChanges(sidebarSyncAnchorSectionsAtom, listener),
});

export function useSidebarProjectSections(): {
  readonly config: SidebarProjectSectionsConfig;
  readonly saveConfig: (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => void;
} {
  const anchor = useAtomValue(sidebarSyncAnchorAtom);
  const serverConfig = useAtomValue(sidebarSyncAnchorSectionsAtom);
  const pendingConfig = useSyncExternalStore(
    defaultOptimisticController.subscribe,
    () => defaultOptimisticController.getSnapshot().pendingConfig,
    () => null,
  );
  const updateAnchorSettings = useUpdateEnvironmentSettings(anchor.environmentId);

  const effectiveConfig = pendingConfig ?? normalizeSidebarProjectSections(serverConfig);

  const saveConfig = (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => {
    const { seq, normalized } = defaultOptimisticController.beginSave(next);
    updateAnchorSettings(
      { sidebarProjectSections: normalized },
      {
        onSaved: () => {
          defaultOptimisticController.markSaved(seq);
          options?.onSaved?.();
        },
        onFailed: () => {
          defaultOptimisticController.markFailed(seq);
          options?.onFailed?.();
        },
      },
    );
  };

  return { config: effectiveConfig, saveConfig };
}
