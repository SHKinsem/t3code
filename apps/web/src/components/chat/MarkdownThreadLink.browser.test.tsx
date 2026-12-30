import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadCodeResult } from "@t3tools/contracts/orchestrationV2";
import { CoordinatorHubContext } from "../coordinator/CoordinatorHubContext";
import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { DelegationContext } from "./DelegatedThreadPill";
import { useCoordinatorHubStore } from "../coordinator/coordinatorHubStore";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

const HERE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("here"));
const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, HERE);

type TestCatalogEntry = { readonly target: { readonly label: string } };
type TestCatalogState = {
  readonly isReady: boolean;
  readonly entries: ReadonlyMap<EnvironmentId, TestCatalogEntry>;
};
type TestConnectionPhase = "connected" | "disconnected" | "reconnecting";
type TestPeerLink = { readonly environmentId: EnvironmentId; readonly label: string };

const makeCatalogEntries = (
  entries: ReadonlyArray<readonly [string, string]>,
): ReadonlyMap<EnvironmentId, TestCatalogEntry> =>
  new Map(entries.map(([id, label]) => [EnvironmentId.make(id), { target: { label } }]));

const makePhases = (
  entries: ReadonlyArray<readonly [string, TestConnectionPhase]>,
): ReadonlyMap<EnvironmentId, TestConnectionPhase> =>
  new Map(entries.map(([id, phase]) => [EnvironmentId.make(id), phase]));

const state = vi.hoisted(() => ({
  reply: null as unknown,
  code: null as Atom.Writable<AsyncResult.AsyncResult<ThreadCodeResult>> | null,
  remote: null as unknown,
  cached: null as unknown,
  linkedLinksAtom: null as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  > | null,
  catalogAtom: null as Atom.Writable<TestCatalogState> | null,
  phasesAtom: null as Atom.Writable<ReadonlyMap<EnvironmentId, TestConnectionPhase>> | null,
}));
vi.mock(import("../../state/threads"), async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const byEnvironment = new Map<string, Atom.Atom<unknown>>();
  return {
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { environmentId: string }) => {
        let atom = byEnvironment.get(ref.environmentId);
        if (atom === undefined) {
          atom = EffectAtom.make(() =>
            ref.environmentId === "remote"
              ? state.remote
              : ref.environmentId === "saved-vm"
                ? state.cached
                : null,
          );
          byEnvironment.set(ref.environmentId, atom);
        }
        return atom;
      },
    } as never,
  };
});
vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShell: () => null,
  readThreadShell: ((ref: { environmentId: string } | null) =>
    ref?.environmentId === "remote"
      ? state.remote
      : ref?.environmentId === "saved-vm"
        ? state.cached
        : null) as never,
  // oxlint-disable-next-line typescript/no-useless-default-assignment -- mirrors the real useThreadRefs(enabled = true), which callers may call with no argument
  useThreadRefs: (enabled = true) =>
    enabled
      ? [{ environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("older-thread") }]
      : [],
  useProject: (ref: { projectId: string } | null) =>
    ref?.projectId === "essay-project" ? ({ title: "Essays" } as never) : null,
}));
vi.mock(import("../../connection/catalog"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const catalogAtom = EffectAtom.make<TestCatalogState>({ isReady: true, entries: new Map() }).pipe(
    EffectAtom.keepAlive,
  );
  state.catalogAtom = catalogAtom;
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogAtom as never,
    },
  };
});
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const phasesAtom = EffectAtom.make<ReadonlyMap<EnvironmentId, TestConnectionPhase>>(
    new Map(),
  ).pipe(EffectAtom.keepAlive);
  state.phasesAtom = phasesAtom;
  const connectionPhaseAtom = EffectAtom.family((environmentId: EnvironmentId) =>
    EffectAtom.make((get) => {
      const catalog = get(state.catalogAtom!);
      if (!catalog.entries.has(environmentId)) return undefined;
      return get(phasesAtom).get(environmentId);
    }),
  );
  const serverConfigsAtom = EffectAtom.make(
    new Map([
      [EnvironmentId.make("environment"), { environment: { capabilities: { peerLinks: true } } }],
    ]),
  );
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      connectionPhaseAtom: connectionPhaseAtom as never,
      serverConfigsAtom: serverConfigsAtom as never,
    },
  };
});
vi.mock(import("@t3tools/client-runtime/state/peerLinks"), async (importOriginal) => {
  const { AsyncResult: EffectAsyncResult, Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const linkedLinksAtom = EffectAtom.make<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  >(EffectAsyncResult.success({ links: [] })).pipe(EffectAtom.keepAlive);
  state.linkedLinksAtom = linkedLinksAtom;
  return {
    ...actual,
    createPeerLinkEnvironmentAtoms: (() => ({
      list: () => linkedLinksAtom,
      names: () => linkedLinksAtom,
      refreshNamesLacking: () => undefined,
    })) as never,
  };
});
vi.mock(import("../../state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // The click rule reads the client setting, whose module asks for these.
    useEnvironments: (() => []) as never,
    usePrimaryEnvironment: (() => null) as never,
  };
});
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Essays project icon">
      P
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/orchestration"), async () => {
  const { createShortThreadLinks } = await import("@t3tools/client-runtime/state/orchestration");
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const workspace = EffectAtom.make({ projectId: ProjectId.make("project"), worktreePath: null });
  const refs = EffectAtom.make(new Map());
  return {
    shortThreadLinks: createShortThreadLinks(
      () => ({
        threadWorkspaceAtom: () => workspace,
        environmentThreadRefsByProjectAtom: () => refs,
      }),
      () => state.code!,
    ),
    orchestrationEnvironment: { threadLinkMetadata: () => state.reply } as never,
  };
});
vi.mock(import("../coordinator/coordinatorNavigation"), async (original) => {
  const { resolveCoordinatorHubRouteForThread } =
    await import("../coordinator/coordinatorHub.logic");
  return {
    ...(await original()),
    resolveCoordinatorHubRouteFromState: (input) => {
      const match = resolveCoordinatorHubRouteForThread({
        ...input,
        bindings: useCoordinatorHubStore.getState().coordinatorByProjectKey,
        projectGroups: ["project", "other"].map((projectKey) => ({
          projectKey,
          memberProjectRefs: [
            { environmentId: HERE.environmentId, projectId: ProjectId.make(projectKey) },
          ],
        })),
      });
      return match ? { ...match, kind: "coordinator" as const } : null;
    },
  };
});

function setup() {
  const reply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(AsyncResult.initial());
  const registry = AtomRegistry.make();
  state.reply = reply;
  state.cached = null;
  registry.set(state.linkedLinksAtom!, AsyncResult.success({ links: [] }));
  registry.set(state.catalogAtom!, {
    isReady: true,
    entries: makeCatalogEntries([
      ["environment", "Here"],
      ["remote", "Remote"],
      ["saved-vm", "Saved VM"],
    ]),
  });
  registry.set(
    state.phasesAtom!,
    makePhases([
      ["environment", "connected"],
      ["remote", "connected"],
      ["saved-vm", "disconnected"],
    ]),
  );
  useRightPanelStore.setState({ byThreadKey: {} });
  state.remote = {
    environmentId: EnvironmentId.make("remote"),
    id: ThreadId.make("older-thread"),
    title: "Remote thread",
    runtime: null,
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("older-thread"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  const result = Atom.make<AsyncResult.AsyncResult<ThreadCodeResult>>(AsyncResult.initial());
  state.code = result;
  return { reply, registry, result };
}

it("replaces a short link's label with the live title and status and opens the full id", async () => {
  const { registry, result } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={HERE.environmentId}
        threadRef={HERE}
        link={{ code: "abc123", projectId: undefined }}
        label="Written"
      />
    </RegistryContext>,
  );
  await expect.element(screen.getByText("Written")).toBeVisible();
  const target = {
    environmentId: HERE.environmentId,
    threadId: ThreadId.make("full-id"),
    status: "resolved" as const,
  };
  await act(() =>
    registry.set(result, AsyncResult.success({ ...target, title: "Live", runStatus: "running" })),
  );
  await expect.element(screen.getByRole("link", { name: "Thread, Live" })).toBeVisible();
  expect(screen.container.querySelector('[data-thread-status="running"]')).not.toBeNull();
  await act(() =>
    registry.set(
      result,
      AsyncResult.success({ ...target, title: "Updated", runStatus: "completed" }),
    ),
  );
  expect(screen.container.querySelector("[data-thread-status]")).toBeNull();
  await screen.getByRole("link", { name: "Thread, Updated" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/full-id"),
  );
  await act(() => registry.set(result, AsyncResult.success({ status: "ambiguous" })));
  await expect.element(screen.getByText("Written")).toBeVisible();
  expect(screen.container.querySelector("a")).toBeNull();
});

it("keeps a resolved short code and an offline machine link inside the nested Hub", async () => {
  const { registry, result } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const openWorker = vi.fn();
  const threadId = ThreadId.make("archived-worker");
  const target = { environmentId: HERE.environmentId, threadId };
  const offline = { environmentId: EnvironmentId.make("saved-vm"), threadId };
  registry.set(
    result,
    AsyncResult.success({
      status: "resolved",
      ...target,
      title: "Archived",
      runStatus: "completed",
      icon: "git",
    }),
  );
  await using screen = await render(
    <RegistryContext value={registry}>
      <CoordinatorHubContext value={{ openWorker, coordinatorRef: HERE }}>
        <MarkdownThreadLink
          threadRef={HERE}
          environmentId={HERE.environmentId}
          link={{ code: "abc123", projectId: undefined }}
          label={null}
        />
        <MarkdownThreadLink
          threadRef={HERE}
          environmentId={HERE.environmentId}
          link={{ ...offline, hosted: true }}
          label="Offline worker"
        />
      </CoordinatorHubContext>
    </RegistryContext>,
    { router: "/coordinator/project" },
  );
  const pill = screen.getByRole("button", { name: "Open Archived" });
  await expect.element(pill).toBeVisible();
  expect(pill.element().querySelector('[data-worker-icon="git"]')).not.toBeNull();
  expect(
    pill
      .element()
      .querySelector('[data-thread-status="completed"]')
      ?.classList.contains("bg-success"),
  ).toBe(true);
  await pill.click();
  expect(openWorker).toHaveBeenCalledWith(target);
  await screen.getByRole("button", { name: "Open Offline worker" }).click();
  expect(openWorker).toHaveBeenLastCalledWith(offline);
  expect(screen.router?.state.location.pathname).toBe("/coordinator/project");
});

it("inspects an archived worker without direct children and opens a linked Coordinator in its Hub", async () => {
  const { registry, result } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const inspect = vi.fn();
  const worker = scopeThreadRef(HERE.environmentId, ThreadId.make("archived-worker"));
  const coordinator = scopeThreadRef(HERE.environmentId, ThreadId.make("other-coordinator"));
  const store = useCoordinatorHubStore.getState();
  store.setProjectCoordinator("other", coordinator);
  using _binding = { [Symbol.dispose]: () => store.clearProjectCoordinator("other") };
  const chip = (code: string, projectId?: ProjectId) => (
    <RegistryContext value={registry}>
      <DelegationContext
        value={{
          parent: HERE,
          byChild: new Map(),
          projectId: "project",
          inspect,
          open: vi.fn(),
          stop: undefined,
        }}
      >
        <MarkdownThreadLink
          environmentId={HERE.environmentId}
          threadRef={HERE}
          link={{ code, projectId }}
          label={null}
        />
      </DelegationContext>
    </RegistryContext>
  );
  registry.set(
    result,
    AsyncResult.success({ status: "resolved", ...worker, title: "Worker", runStatus: null }),
  );
  await using screen = await render(chip("abc123"), { router: "/coordinator/project" });
  await screen.getByRole("link", { name: "Thread, Worker" }).click();
  expect(inspect).toHaveBeenCalledWith(worker);
  expect(screen.router?.state.location.pathname).toBe("/coordinator/project");
  await act(() =>
    registry.set(
      result,
      AsyncResult.success({
        status: "resolved",
        ...coordinator,
        title: "Coordinator",
        runStatus: null,
      }),
    ),
  );
  await screen.rerender(chip("def456", ProjectId.make("other")));
  await screen.getByRole("link", { name: "Thread, Coordinator" }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/coordinator/other"));
  expect(inspect).toHaveBeenCalledTimes(1);
});

it("resolves an unloaded thread with its icon and the correct destination", async () => {
  const { reply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("older-thread");
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        link={{ environmentId, threadId }}
        label={null}
      />
    </RegistryContext>,
  );
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
    .toBeVisible();
  await act(() => registry.set(reply, AsyncResult.failure(Cause.fail("offline"))));
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
    .toBeVisible();
  await act(() =>
    registry.set(
      reply,
      AsyncResult.success({
        [threadId]: { title: "Older essay", projectId: ProjectId.make("essay-project") },
      }),
    ),
  );
  const link = screen.getByRole("link", { name: "Thread, Older essay" });
  await expect.element(link).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Essays project icon" })).toBeVisible();
  await link.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/older-thread"),
  );
  await act(() => registry.set(reply, AsyncResult.success({})));
  await expect
    .element(screen.getByText("Thread no longer available", { exact: true }))
    .toBeVisible();
});

it.for([{ name: "a machine only this environment links to", linkedId: "linked-vm" }])(
  "opens a thread on $name as a read through the link",
  async ({ linkedId }) => {
    const { registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(
      state.linkedLinksAtom!,
      AsyncResult.success({
        links: [{ environmentId: EnvironmentId.make(linkedId), label: "fs-17" }],
      }),
    );
    const environmentId = EnvironmentId.make("environment");
    const link = { environmentId: EnvironmentId.make(linkedId), threadId: ThreadId.make("there") };
    await using screen = await render(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </RegistryContext>,
    );
    const chip = screen.getByRole("button", { name: "Thread, Thread on fs-17" });
    await chip.click();
    const surface = linkedThreadSurface({
      viaEnvironmentId: environmentId,
      ...link,
      label: "fs-17",
      title: null,
    });
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [surface],
    });
    await chip.click();
    expect(panel().surfaces).toHaveLength(1);
    expect(screen.router?.state.location.pathname).toBe("/");
    // The modifier reads it on the main screen instead, through the same environment.
    await chip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/linked/environment/${linkedId}/there`),
    );
    expect(panel().surfaces).toHaveLength(1);
  },
);

it("skips re-renders on unrelated environment changes while tracking its target environment", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    state.linkedLinksAtom!,
    AsyncResult.success({
      links: [{ environmentId: EnvironmentId.make("saved-vm"), label: "Saved VM (remote)" }],
    }),
  );
  state.cached = {
    environmentId: EnvironmentId.make("saved-vm"),
    id: ThreadId.make("there"),
    title: "Saved thread",
    runtime: null,
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("there"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  let renders = 0;
  const environmentId = EnvironmentId.make("environment");
  const link = {
    environmentId: EnvironmentId.make("saved-vm"),
    threadId: ThreadId.make("there"),
  };
  await using screen = await render(
    <RegistryContext value={registry}>
      <Profiler
        id="markdown-thread-link"
        onRender={() => {
          renders += 1;
        }}
      >
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </Profiler>
    </RegistryContext>,
  );

  // Saved but disconnected, with a peer link: starts as a read-only linked button.
  await expect.element(screen.getByRole("button", { name: "Thread, Saved thread" })).toBeVisible();
  renders = 0;

  // An unrelated environment is added, then connects.
  await act(() => {
    registry.set(state.catalogAtom!, {
      isReady: true,
      entries: makeCatalogEntries([
        ["environment", "Here"],
        ["remote", "Remote"],
        ["saved-vm", "Saved VM"],
        ["other-env", "Other"],
      ]),
    });
  });
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "disconnected"],
        ["other-env", "connected"],
      ]),
    );
  });
  // Target environment transitions between two non-connected phases: still disconnected.
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "reconnecting"],
      ]),
    );
  });
  expect(renders).toBe(0);

  // Target environment connects: switches from linked read button to direct thread link.
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "connected"],
      ]),
    );
  });
  await expect.element(screen.getByRole("link", { name: "Thread, Saved thread" })).toBeVisible();
  expect(renders).toBeGreaterThan(0);
});

it("becomes unreachable when its target environment is removed", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const link = {
    environmentId: EnvironmentId.make("saved-vm"),
    threadId: ThreadId.make("there"),
  };
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink environmentId={environmentId} threadRef={HERE} link={link} label={null} />
    </RegistryContext>,
  );

  // Saved in catalog (no peer links, metadata lookup still pending): stays a thread link.
  await expect.element(screen.getByRole("link", { name: "Thread, Thread" })).toBeVisible();

  // Removed from catalog: becomes unreachable and renders the unresolved chip.
  await act(() => {
    registry.set(state.catalogAtom!, {
      isReady: true,
      entries: makeCatalogEntries([
        ["environment", "Here"],
        ["remote", "Remote"],
      ]),
    });
  });
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Thread on another machine", { exact: true }))
    .toBeVisible();
});
