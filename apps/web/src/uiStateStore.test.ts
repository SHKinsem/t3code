import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  markThreadUnread,
  markThreadVisited,
  parsePersistedState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  reorderProjects,
  type UiState,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    sidebarSectionExpandedById: {},
    projectOrder: [],
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [],
    threadLastVisitedAtById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores server timestamps without moving visit state backwards", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();
    const visited = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(visited.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
    expect(markThreadVisited(visited, threadId, "2026-02-25T12:30:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, threadId, "not-a-date")).toBe(visited);
  });

  it("marks a completed thread unread using the server completion timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:35:00.000Z",
      },
    });

    const next = markThreadUnread(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:29:59.999Z");
    expect(markThreadUnread(next, threadId, null)).toBe(next);
  });

  it("moves grouped project members together", () => {
    const group = (workspaceRoot: string, ...environments: string[]) => ({
      memberProjects: environments.map((env) => ({
        physicalProjectKey: `${env}:${workspaceRoot}`,
        workspaceRoot,
      })),
    });
    const groups = [group("a", "local", "remote"), group("b", "local"), group("c", "local")];

    const next = reorderProjects(makeUiState(), groups, 0, 2);

    expect(next.projectOrder).toEqual(["local:b", "local:c", "local:a", "remote:a"]);
  });
});

describe("parsePersistedState", () => {
  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      sidebarExcludedEnvironmentIds: ["studio", "", " ", "offline-host", "studio"],
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      sidebarSectionExpandedById: {
        "sec-1": false,
        invalid: 123 as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      sidebarSectionExpandedById: {
        "sec-1": false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: ["studio", "offline-host"],
      pullRequestMergeMethod: "merge",
    });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps another tab's preferences and visits when flushing local changes", async () => {
    const tab = Object.assign(new EventTarget(), { localStorage: localStorageStub });
    vi.stubGlobal("window", tab);
    vi.resetModules();
    const { useUiStateStore } = await import("./uiStateStore");
    const local = useUiStateStore.getState();
    const earlier = "2026-02-25T12:30:00.000Z";
    const later = "2026-02-25T12:35:00.000Z";
    local.setProjectExpanded("local", false);
    local.setSidebarSectionExpanded("sec-local", false);
    local.markThreadVisited("local", earlier);
    local.markThreadVisited("shared", earlier);
    local.markThreadUnread("unread", earlier);

    persistState(
      makeUiState({
        pullRequestMergeMethod: "squash",
        projectExpandedById: { other: false },
        sidebarSectionExpandedById: { "sec-other": false },
        threadLastVisitedAtById: { other: later, shared: later, unread: later },
      }),
    );
    tab.dispatchEvent(new Event("beforeunload"));

    expect(JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY)!)).toMatchObject({
      pullRequestMergeMethod: "squash",
      projectExpandedById: { local: false, other: false },
      sidebarSectionExpandedById: { "sec-local": false, "sec-other": false },
      threadLastVisitedAtById: {
        local: earlier,
        other: later,
        shared: later,
        unread: "2026-02-25T12:29:59.999Z",
      },
    });
  });

  it("removes deleted project and section collapse keys from localStorage while keeping sibling tab keys", async () => {
    persistState(
      makeUiState({
        projectExpandedById: { "github.com/org/alpha": false, "github.com/org/keep": false },
        sidebarSectionExpandedById: { "sec-1": false, "sec-keep": false },
      }),
    );
    const tab = Object.assign(new EventTarget(), { localStorage: localStorageStub });
    vi.stubGlobal("window", tab);
    vi.resetModules();
    const { useUiStateStore } = await import("./uiStateStore");

    // Simulate mirroring a server update where alpha & sec-1 were expanded remotely (removed from sparse map).
    useUiStateStore.setState({
      projectExpandedById: { "github.com/org/keep": false },
      sidebarSectionExpandedById: { "sec-keep": false },
    });
    // Another tab adds an unrelated collapsed project before flush.
    persistState(
      makeUiState({
        projectExpandedById: {
          "github.com/org/alpha": false,
          "github.com/org/keep": false,
          "github.com/org/other-tab": false,
        },
        sidebarSectionExpandedById: {
          "sec-1": false,
          "sec-keep": false,
          "sec-other-tab": false,
        },
      }),
    );
    tab.dispatchEvent(new Event("beforeunload"));

    const persisted = JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY)!);
    expect(persisted.projectExpandedById).toEqual({
      "github.com/org/keep": false,
      "github.com/org/other-tab": false,
    });
    expect(persisted.sidebarSectionExpandedById).toEqual({
      "sec-keep": false,
      "sec-other-tab": false,
    });
  });

  it("restores each tab's own project filter after a reload", async () => {
    const openTab = () =>
      Object.assign(new EventTarget(), {
        localStorage: localStorageStub,
        sessionStorage: createLocalStorageStub(),
      });
    const load = async (tab: ReturnType<typeof openTab>) => {
      vi.stubGlobal("window", tab);
      vi.stubGlobal("sessionStorage", tab.sessionStorage);
      vi.resetModules();
      return (await import("./uiStateStore")).useUiStateStore;
    };
    const tabA = openTab();
    const tabB = openTab();

    (await load(tabA)).getState().setSidebarProjectScopeKeys(["project-a"]);
    tabA.dispatchEvent(new Event("beforeunload"));
    (await load(tabB)).getState().setSidebarProjectScopeKeys(["project-b"]);
    tabB.dispatchEvent(new Event("beforeunload"));

    expect((await load(tabB)).getState().sidebarProjectScopeKeys).toEqual(["project-b"]);
    expect((await load(tabA)).getState().sidebarProjectScopeKeys).toEqual(["project-a"]);
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("studio")],
      projectExpandedById: {
        logical: false,
      },
      sidebarSectionExpandedById: {
        "sec-1": false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      sidebarSectionExpandedById: {
        "sec-1": false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarProjectScopeKey: null,
      sidebarExcludedEnvironmentIds: ["studio"],
      pullRequestMergeMethod: "merge",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });
});
