import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  nextWhatsNewWatermark,
  resolveMobileModReleaseVersion,
  resolveWhatsNewDecision,
  resolveWhatsNewHistory,
  whatsNewCopy,
  whatsNewFreshTitle,
  whatsNewUpgradeSubtitle,
  whatsNewUpgradeSubtitleWithSilent,
  whatsNewWatermarkNotice,
  type WhatsNewHighlight,
  type WhatsNewRelease,
} from "@t3tools/client-runtime/whats-new";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Modal, ScrollView, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { whenLaunchSettled } from "../../lib/launchSettled";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { openSettings } from "../settings/settings-navigation";

interface MobileWhatsNewState {
  readonly open: boolean;
  readonly source: "auto" | "manual";
  readonly mode: "fresh" | "upgrade" | "history";
  readonly targetVersion: string | null;
  readonly previousVersion: string | null;
  readonly releases: ReadonlyArray<WhatsNewRelease>;
  readonly skippedSilentCount: number;
}

const CLOSED_STATE: MobileWhatsNewState = {
  open: false,
  source: "manual",
  mode: "history",
  targetVersion: null,
  previousVersion: null,
  releases: [],
  skippedSilentCount: 0,
};

const whatsNewStateAtom = Atom.make<MobileWhatsNewState>(CLOSED_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:whats-new"),
);

function currentMobileModVersion(): string | null {
  return resolveMobileModReleaseVersion(process.env.EXPO_PUBLIC_MOD_RELEASE_VERSION);
}

export function openMobileWhatsNewHistory(): void {
  const currentVersion = currentMobileModVersion();
  const releases = resolveWhatsNewHistory({ currentVersion });
  appAtomRegistry.set(whatsNewStateAtom, {
    open: true,
    source: "manual",
    mode: "history",
    targetVersion: releases[0]?.version ?? currentVersion,
    previousVersion: null,
    releases,
    skippedSilentCount: 0,
  });
}

function closeMobileWhatsNew(): void {
  appAtomRegistry.update(whatsNewStateAtom, (current) => ({ ...current, open: false }));
}

function persistWatermarkIfAhead(targetVersion: string | null): void {
  const currentPrefs = appAtomRegistry.get(mobilePreferencesAtom);
  const lastSeen = AsyncResult.isSuccess(currentPrefs)
    ? (currentPrefs.value.lastSeenModReleaseVersion ?? null)
    : null;
  const next = nextWhatsNewWatermark(lastSeen, targetVersion);
  if (next === null) return;
  void runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    { lastSeenModReleaseVersion: next },
    { label: "save What's New watermark", reportFailure: false, reportDefect: false },
  );
}

function WhatsNewModal({ state }: { readonly state: MobileWhatsNewState }) {
  const gt = useGT();
  const m = useMessages();

  const handleClose = (shouldAcknowledge: boolean) => {
    if (shouldAcknowledge) {
      persistWatermarkIfAhead(state.targetVersion);
    }
    closeMobileWhatsNew();
  };

  const handleShowMe = (item: WhatsNewHighlight) => {
    const action = item.action;
    if (!action) return;
    persistWatermarkIfAhead(state.targetVersion);
    closeMobileWhatsNew();
    whenRootNavigationReady(() => {
      if (rootNavigationRef.isReady()) {
        openSettings(rootNavigationRef, action.destination.mobileRoute);
      }
    });
  };

  const title =
    state.mode === "fresh" && state.targetVersion
      ? m(whatsNewFreshTitle(state.targetVersion))
      : state.mode === "upgrade"
        ? gt`What's New · ${plural(
            { count: state.releases.length },
            {
              one: part`${{ count: state.releases.length }} unread release`,
              other: part`${{ count: state.releases.length }} unread releases`,
            },
          )}`
        : m(whatsNewCopy.title);

  const subtitle =
    state.mode === "fresh"
      ? m(whatsNewCopy.freshSubtitle)
      : state.mode === "upgrade" && state.previousVersion && state.targetVersion
        ? state.skippedSilentCount > 0
          ? m(whatsNewUpgradeSubtitleWithSilent(state.previousVersion, state.targetVersion))
          : m(whatsNewUpgradeSubtitle(state.previousVersion, state.targetVersion))
        : m(whatsNewCopy.historySubtitle);

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={() => handleClose(state.source === "auto")}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider style={{ flex: 1 }}>
          <View className="flex-1 bg-screen">
            <SafeAreaView style={{ flex: 1 }}>
              <SheetHeader
                presentation="inline"
                title={title}
                onClose={() => handleClose(state.source === "auto")}
                accessibilityLabel={m(whatsNewCopy.closeDialog)}
              />
              <Text className="px-5 pb-3 text-sm text-foreground-muted">{subtitle}</Text>
              <ScrollView
                className="flex-1"
                contentContainerClassName="gap-5 px-5 pb-6"
                showsVerticalScrollIndicator={false}
              >
                {state.releases.map((release) => (
                  <View key={release.version} className="gap-2.5">
                    <View className="flex-row items-baseline justify-between">
                      <Text className="font-mono text-xs font-t3-semibold text-foreground">
                        {release.version}
                      </Text>
                      <Text className="text-xs text-foreground-muted">{release.date}</Text>
                    </View>
                    <View className="gap-2.5">
                      {release.items.map((item) => (
                        <View
                          key={item.id}
                          className="gap-2.5 rounded-2xl border border-border-subtle bg-surface p-4"
                        >
                          <View className="gap-1">
                            <Text className="text-base font-t3-medium text-foreground">
                              {m(item.title)}
                            </Text>
                            <Text className="text-sm leading-5 text-foreground-muted">
                              {m(item.description)}
                            </Text>
                          </View>
                          {item.action ? (
                            <Button
                              size="compact"
                              tone="secondary"
                              label={m(whatsNewCopy.showMe)}
                              onPress={() => handleShowMe(item)}
                            />
                          ) : null}
                        </View>
                      ))}
                    </View>
                  </View>
                ))}
              </ScrollView>
              <View className="gap-2 border-t border-border-subtle px-5 py-3">
                {state.source === "auto" && state.targetVersion ? (
                  <Text className="text-center text-xs text-foreground-muted">
                    {m(whatsNewWatermarkNotice(state.targetVersion))}
                  </Text>
                ) : null}
                <Button
                  fullWidth
                  tone="primary"
                  label={m(whatsNewCopy.gotIt)}
                  onPress={() => handleClose(true)}
                />
              </View>
            </SafeAreaView>
          </View>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

function isWelcomeBlocking(): boolean {
  if (!rootNavigationRef.isReady()) return true;
  const routes = rootNavigationRef.getRootState()?.routes;
  if (!routes || routes.length === 0) return true;
  return routes.some((route) => route.name === "Welcome");
}

function subscribeWelcomeBlocking(onStoreChange: () => void): () => void {
  let active = true;
  whenRootNavigationReady(() => {
    if (active) onStoreChange();
  });
  const unsubscribe = rootNavigationRef.addListener("state", onStoreChange);
  return () => {
    active = false;
    unsubscribe();
  };
}

export function WhatsNewHost() {
  const modalState = useAtomValue(whatsNewStateAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const lastSeenVersion = preferencesReady
    ? (preferencesResult.value.lastSeenModReleaseVersion ?? null)
    : undefined;
  const welcomeBlocking = useSyncExternalStore(
    subscribeWelcomeBlocking,
    isWelcomeBlocking,
    isWelcomeBlocking,
  );
  const handledTargetRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for launch settle, Welcome dismissal, and preferences hydration before advancing the watermark or opening incremental highlights once per release
  useEffect(() => {
    if (!preferencesReady || welcomeBlocking) return;
    let cancelled = false;
    void whenLaunchSettled().then(() => {
      if (cancelled || isWelcomeBlocking()) return;

      const decision = resolveWhatsNewDecision({
        currentVersion: currentMobileModVersion(),
        lastSeenVersion: lastSeenVersion ?? null,
      });
      if (decision.targetVersion === null || decision.action === "none") return;
      if (handledTargetRef.current === decision.targetVersion) return;
      handledTargetRef.current = decision.targetVersion;

      if (decision.action === "silent-advance") {
        persistWatermarkIfAhead(decision.targetVersion);
        return;
      }

      appAtomRegistry.set(whatsNewStateAtom, {
        open: true,
        source: "auto",
        mode: decision.mode === "fresh" ? "fresh" : "upgrade",
        targetVersion: decision.targetVersion,
        previousVersion: decision.previousVersion,
        releases: decision.releases,
        skippedSilentCount: decision.skippedSilentCount,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [lastSeenVersion, preferencesReady, welcomeBlocking]);

  return modalState.open ? <WhatsNewModal state={modalState} /> : null;
}
