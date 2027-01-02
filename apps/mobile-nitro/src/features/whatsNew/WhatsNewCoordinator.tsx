import { useAtomValue } from "@effect/atom-react";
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
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useRef } from "react";
import { createStackNavigator, NavigationContainer } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { PresentedGroup } from "../../navigation/createSheetStackNavigator.tsx";
import {
  activeNavigationRouteAtom,
  openWhatsNewSettingsDestination,
} from "../../navigation/rootNavigation.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

interface NitroWhatsNewState {
  readonly open: boolean;
  readonly source: "auto" | "manual";
  readonly mode: "fresh" | "upgrade" | "history";
  readonly targetVersion: string | null;
  readonly previousVersion: string | null;
  readonly releases: ReadonlyArray<WhatsNewRelease>;
  readonly skippedSilentCount: number;
}

const CLOSED_STATE: NitroWhatsNewState = {
  open: false,
  source: "manual",
  mode: "history",
  targetVersion: null,
  previousVersion: null,
  releases: [],
  skippedSilentCount: 0,
};

const whatsNewStateAtom = Atom.make<NitroWhatsNewState>(CLOSED_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:whats-new"),
);

type WhatsNewSheetRoutes = { WhatsNew: undefined };
const SheetStack = createStackNavigator<WhatsNewSheetRoutes>();

export function openNitroWhatsNewHistory(): void {
  const currentVersion = resolveMobileModReleaseVersion();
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

function closeNitroWhatsNew(): void {
  appAtomRegistry.update(whatsNewStateAtom, (current) => ({ ...current, open: false }));
}

function persistWatermarkIfAhead(targetVersion: string | null): void {
  const currentPrefs = appAtomRegistry.get(preferencesAtom);
  const next = nextWhatsNewWatermark(currentPrefs.lastSeenModReleaseVersion, targetVersion);
  if (next === null) return;
  void savePreferences({ lastSeenModReleaseVersion: next });
}

function WhatsNewSheetScreen() {
  const state = useAtomValue(whatsNewStateAtom);
  const theme = useTheme();
  const m = useMessages();

  const handleClose = (shouldAcknowledge: boolean) => {
    if (shouldAcknowledge) {
      persistWatermarkIfAhead(state.targetVersion);
    }
    closeNitroWhatsNew();
  };

  const handleShowMe = (item: WhatsNewHighlight) => {
    const action = item.action;
    if (!action) return;
    persistWatermarkIfAhead(state.targetVersion);
    closeNitroWhatsNew();
    openWhatsNewSettingsDestination(action.destination.nitroRoute);
  };

  const title =
    state.mode === "fresh" && state.targetVersion
      ? m(whatsNewFreshTitle(state.targetVersion))
      : state.mode === "upgrade"
        ? m(
            msg`What's New · ${plural(
              { count: state.releases.length },
              {
                one: part`${{ count: state.releases.length }} unread release`,
                other: part`${{ count: state.releases.length }} unread releases`,
              },
            )}`,
          )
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
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: title }}
        actions={{
          items: [
            {
              id: "close",
              title: m(whatsNewCopy.gotIt),
              systemImage: "xmark",
            },
          ],
          onSelect: () => handleClose(true),
        }}
      />
      <ScrollPage paddingTop={12} paddingBottom={28} gap={18}>
        <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
          <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
            {subtitle}
          </Text>
        </View>
        {state.releases.map((release) => (
          <View key={release.version} layout={{ paddingLeft: 16, paddingRight: 16, gap: 8 }}>
            <GroupedSection title={`${release.version} · ${release.date}`} separated>
              {release.items.map((item) => (
                <View
                  key={item.id}
                  layout={{
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 14,
                    paddingBottom: 14,
                    gap: 10,
                  }}
                >
                  <View layout={{ gap: 4 }}>
                    <Text
                      fontSize={16}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={0}
                    >
                      {m(item.title)}
                    </Text>
                    <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
                      {m(item.description)}
                    </Text>
                  </View>
                  {item.action ? (
                    <Button
                      compact
                      tone="secondary"
                      label={m(whatsNewCopy.showMe)}
                      onPress={() => handleShowMe(item)}
                    />
                  ) : null}
                </View>
              ))}
            </GroupedSection>
          </View>
        ))}
        <View layout={{ paddingLeft: 16, paddingRight: 16, gap: 10 }}>
          {state.source === "auto" && state.targetVersion ? (
            <Text fontSize={12} color={theme.muted} textAlign="center" numberOfLines={0}>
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
      </ScrollPage>
    </View>
  );
}

const welcomeBlockingAtom = Atom.make((get) => {
  const route = get(activeNavigationRouteAtom).name;
  if (route === null) return true;
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return true;
  if (catalog.entries.size > 0) return false;
  if (!get(cloudAccountLoadedAtom)) return true;
  return get(cloudAccountAtom) === null;
}).pipe(Atom.withLabel("nitro:whats-new-welcome-blocking"));

export function WhatsNewCoordinator() {
  const state = useAtomValue(whatsNewStateAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const lastSeenVersion = useAtomValue(preferencesAtom, (prefs) => prefs.lastSeenModReleaseVersion);
  const welcomeBlocking = useAtomValue(welcomeBlockingAtom);
  const handledTargetRef = useRef<string | null>(null);
  const m = useMessages();

  useEffect(() => {
    if (!preferencesLoaded || welcomeBlocking) return;
    const decision = resolveWhatsNewDecision({
      currentVersion: resolveMobileModReleaseVersion(),
      lastSeenVersion,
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
  }, [lastSeenVersion, preferencesLoaded, welcomeBlocking]);

  if (!state.open) return null;

  return (
    <PresentedGroup
      presentation="pageSheet"
      detents={[0.85, 1]}
      onDismiss={() => {
        if (state.source === "auto") {
          persistWatermarkIfAhead(state.targetVersion);
        }
        closeNitroWhatsNew();
      }}
    >
      <NavigationContainer>
        <SheetStack.Navigator initialRouteName="WhatsNew">
          <SheetStack.Screen
            name="WhatsNew"
            component={WhatsNewSheetScreen}
            options={{ title: m(whatsNewCopy.title) }}
          />
        </SheetStack.Navigator>
      </NavigationContainer>
    </PresentedGroup>
  );
}
