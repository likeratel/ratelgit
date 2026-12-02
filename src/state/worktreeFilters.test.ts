import { describe, expect, it, vi } from "vitest";
import { createFakeBridge, type FakeOptions } from "../bridge/fake/fakeBridge";
import { API, WEB, WEB_DARK, WEB_LOGIN } from "../bridge/fake/world";
import { refreshOnFocus } from "../shell/useFocusRefresh";
import { createAppStore, type AppStore } from "./store";

const DARK = "refs/heads/feature/ui/dark-mode";
const LOGIN = "refs/heads/fix/login-redirect";

const idle = (store: AppStore) =>
  vi.waitFor(() => expect(store.getState().loading).toBe(false));

async function started(options: FakeOptions = {}) {
  const fake = createFakeBridge("macos", options);
  const store = createAppStore(fake);
  await store.getState().init();
  await idle(store);
  return { fake, store };
}

const commands = (fake: ReturnType<typeof createFakeBridge>) =>
  fake.controls.calls().map((c) => c.command);

const changesOf = (store: AppStore, path: string) =>
  store
    .getState()
    .projects.flatMap((p) => p.worktrees)
    .find((t) => t.path === path)?.changes;

describe("history filters per worktree", () => {
  it("carries a filter saved for the project over to its main worktree only", async () => {
    const { fake, store } = await started({ filters: { [WEB]: [LOGIN] } });
    expect(store.getState().activePath).toBe(WEB);
    expect(store.getState().filters[WEB]).toEqual([LOGIN]);
    store.getState().selectWorktree(WEB_LOGIN);
    await idle(store);
    expect(WEB_LOGIN in store.getState().filters).toBe(false);
    // The linked worktree asks for the default filter, not the project's.
    const sent = fake.controls
      .calls()
      .filter((c) => c.command === "loadWorktree")
      .at(-1);
    expect(sent?.args).toEqual([WEB_LOGIN, null]);
  });

  it("drops filters of worktrees that no longer exist once every project is read", async () => {
    const { fake, store } = await started({
      filters: { [WEB]: [LOGIN], [WEB_DARK]: [DARK], "/work/gone": ["HEAD"] },
    });
    expect(Object.keys(store.getState().filters).sort()).toEqual([
      WEB,
      WEB_DARK,
    ]);
    await vi.waitFor(() => {
      const saved = fake.controls
        .calls()
        .filter((c) => c.command === "savePreferences")
        .at(-1);
      expect(Object.keys(saved?.args[0] as object).sort()).toEqual([
        WEB,
        WEB_DARK,
      ]);
    });
  });

  it("keeps filters of unreadable projects", async () => {
    const fake = createFakeBridge("macos", {
      filters: { "/work/gone": ["HEAD"] },
    });
    fake.controls.failNext("listProjects", "io", "disk asleep");
    const store = createAppStore(fake);
    await store.getState().init();
    expect(store.getState().filters["/work/gone"]).toEqual(["HEAD"]);
  });

  it("keeps every filter when some project could not be read", async () => {
    const fake = createFakeBridge("macos", {
      filters: { [WEB]: [LOGIN], "/work/elsewhere": ["HEAD"] },
    });
    const original = fake.listProjects;
    fake.listProjects = async () => [
      ...(await original()),
      {
        path: "/work/offline",
        name: "offline",
        state: "unavailable",
        reason: "Folder not found",
        worktrees: [],
      },
    ];
    const store = createAppStore(fake);
    await store.getState().init();
    expect(store.getState().filters["/work/elsewhere"]).toEqual(["HEAD"]);
  });

  it("does not drop filters on an older project listing", async () => {
    const { fake, store } = await started({ filters: { [WEB_DARK]: [DARK] } });
    const original = fake.listProjects;
    let first = true;
    fake.listProjects = async () => {
      const projects = await original();
      if (!first) return projects;
      first = false;
      // An older listing, answered last, that misses a worktree added since.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return projects.map((p) => ({
        ...p,
        worktrees: p.worktrees.filter((t) => t.path !== WEB_DARK),
      }));
    };
    const older = store.getState().loadProjects();
    await store.getState().loadProjects();
    await older;
    expect(store.getState().filters[WEB_DARK]).toEqual([DARK]);
    // Nor does it replace the newer list in the sidebar.
    expect(store.getState().projects[0].worktrees.map((t) => t.path)).toContain(
      WEB_DARK,
    );
  });

  it("drops a deleted branch from the filters of the other worktrees", async () => {
    const { store } = await started({
      filters: { [WEB]: [DARK, LOGIN], [WEB_DARK]: [DARK] },
    });
    const tree = store
      .getState()
      .projects[0].worktrees.find((t) => t.path === WEB_DARK)!;
    await store.getState().openRemoveWorktree(tree);
    const preview = store.getState().removal!.preview!;
    await store.getState().removeWorktree({
      force: true,
      deleteBranch: true,
      allowUnmerged: false,
      deleteRemote: false,
      seen: {
        changes: preview.changes,
        untracked: preview.untracked,
        ignored: preview.ignored,
        lostCommits: preview.unmergedCommits,
        locked: preview.locked !== null,
        operation: preview.operation !== null,
        submodules: preview.submodules,
        tip: preview.tip,
      },
    });
    await idle(store);
    expect(store.getState().filters[WEB]).toEqual([LOGIN]);
    expect(WEB_DARK in store.getState().filters).toBe(false);
  });

  it("renames a branch in every worktree's filter of the project", async () => {
    const { store } = await started({
      filters: { [WEB]: [LOGIN], [WEB_DARK]: [LOGIN], [API]: [LOGIN] },
    });
    await store.getState().execute(
      {
        type: "renameBranch",
        reference: LOGIN,
        name: "fix/login",
      },
      "Rename",
    );
    expect(store.getState().filters[WEB_DARK]).toEqual([
      "refs/heads/fix/login",
    ]);
    // Another repository's branch of the same name is not this one.
    expect(store.getState().filters[API]).toEqual([LOGIN]);
  });

  it("drops the filters of a removed project's worktrees", async () => {
    const { store } = await started({
      filters: { [WEB]: [LOGIN], [WEB_DARK]: [DARK], [API]: ["HEAD"] },
    });
    await store.getState().removeProject(WEB);
    expect(store.getState().filters).toEqual({ [API]: ["HEAD"] });
  });
});

describe("reading git state quickly", () => {
  it("shows the selected worktree before counting changes for the sidebar", async () => {
    const { fake, store } = await started();
    const order = commands(fake);
    const shown = order.indexOf("loadWorktree");
    const counted = order.indexOf("listWorktrees");
    expect(shown).toBeGreaterThan(-1);
    expect(counted).toBeGreaterThan(shown);
    await vi.waitFor(() => expect(changesOf(store, WEB_DARK)).toBe(1));
  });

  it("counts the other projects even when an action runs meanwhile", async () => {
    const fake = createFakeBridge("macos");
    fake.controls.setLatency((call) =>
      call.command === "listWorktrees"
        ? 40
        : call.command === "runAction"
          ? 300
          : 0,
    );
    const store = createAppStore(fake);
    const starting = store.getState().init();
    await vi.waitFor(() =>
      expect(store.getState().files.length).toBeGreaterThan(0),
    );
    const file = store.getState().files[0];
    await store.getState().execute({ type: "stage", file }, "Stage");
    await starting;
    expect(changesOf(store, API)).not.toBeNull();
    expect(changesOf(store, WEB_DARK)).not.toBeNull();
  });

  it("says nothing about a project removed while it was being counted", async () => {
    const fake = createFakeBridge("macos");
    fake.controls.setLatency((call) =>
      call.command === "listWorktrees" ? 40 : 0,
    );
    const store = createAppStore(fake);
    const starting = store.getState().init();
    await vi.waitFor(() =>
      expect(store.getState().files.length).toBeGreaterThan(0),
    );
    await store.getState().removeProject(API);
    await starting;
    expect(store.getState().error).toBeNull();
    expect(store.getState().projects.map((p) => p.path)).toEqual([WEB]);
  });

  it("keeps the sidebar counts while the project list is read again", async () => {
    const { fake, store } = await started();
    await vi.waitFor(() => expect(changesOf(store, WEB_DARK)).toBe(1));
    fake.controls.setLatency((call) =>
      call.command === "listWorktrees" ? 50 : 0,
    );
    store.getState().refresh();
    await vi.waitFor(() =>
      expect(commands(fake).filter((c) => c === "listProjects")).toHaveLength(
        2,
      ),
    );
    expect(changesOf(store, WEB_DARK)).toBe(1);
  });

  it("applies the selected worktree on focus before reading the worktree list", async () => {
    const { fake, store } = await started();
    await vi.waitFor(() => expect(changesOf(store, WEB_DARK)).toBe(1));
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = fake.listWorktrees;
    fake.listWorktrees = async (worktree) => {
      await held;
      return original(worktree);
    };
    const before = store.getState().files;
    const refreshing = refreshOnFocus(store.getState());
    await vi.waitFor(() => expect(store.getState().files).not.toBe(before));
    release();
    await refreshing;
    const order = commands(fake);
    expect(order.lastIndexOf("listWorktrees")).toBeGreaterThan(
      order.lastIndexOf("loadWorktree"),
    );
  });
});
