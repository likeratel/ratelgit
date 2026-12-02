import type { Bridge, Worktree } from "../bridge";
import {
  clearedWorkspace,
  describe,
  projectOf,
  samePath,
  withoutFilters,
} from "./helpers";
import type { Tokens } from "./tokens";
import type {
  AppState,
  GetState,
  Operations,
  ProjectView,
  SetState,
} from "./types";

type ProjectOps = Pick<
  Operations,
  | "init"
  | "loadProjects"
  | "addProject"
  | "removeProject"
  | "selectProject"
  | "selectWorktree"
  | "moveWorktree"
  | "refresh"
>;

const loadingProject = (path: string): ProjectView => ({
  path,
  name: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path,
  state: "loading",
  reason: null,
  worktrees: [],
});

function firstAvailable(
  projects: readonly ProjectView[],
  preferred: string | null,
) {
  const trees = projects
    .filter((p) => p.state === "ready")
    .flatMap((p) => p.worktrees);
  const usable = trees.filter((t) => !t.unavailable);
  return usable.find((t) => t.path === preferred) ?? usable[0] ?? null;
}

/** Change counts from `before` for worktrees listed without one, so re-reading the project
 * list does not blank the sidebar counts until they are counted again. */
function keepCounts(
  projects: readonly ProjectView[],
  before: readonly ProjectView[],
): ProjectView[] {
  const counts = new Map(
    before.flatMap((p) => p.worktrees.map((t) => [t.path, t.changes] as const)),
  );
  return projects.map((p) => ({
    ...p,
    worktrees: p.worktrees.map((t) =>
      t.changes === null ? { ...t, changes: counts.get(t.path) ?? null } : t,
    ),
  }));
}

const samePaths = (a: readonly Worktree[], b: readonly Worktree[]) =>
  a.length === b.length && a.every((t, i) => t.path === b[i].path);

export function projectOperations(
  set: SetState,
  get: GetState,
  bridge: Bridge,
  tokens: Tokens,
  reload: () => Promise<void>,
  persist: () => void,
): ProjectOps {
  /** Selects `path` and returns the reading of it, which has settled once it is shown. */
  const showWorktree = (path: string): Promise<void> => {
    const state = get();
    if (state.mutation) return Promise.resolve();
    const project = projectOf(state.projects, path);
    const tree = project?.worktrees.find((t) => t.path === path);
    if (!project || !tree || tree.unavailable) return Promise.resolve();
    tokens.next("history");
    tokens.next("changes");
    set({
      activePath: path,
      projectPath: project.path,
      ...clearedWorkspace(),
      ui: { ...state.ui, lastWorktree: path },
    });
    persist();
    return reload();
  };
  const selectWorktree = (path: string) => {
    void showWorktree(path);
  };

  /** Drops filters of worktrees that no longer exist, for example ones removed in a terminal.
   * Only when every project could be read: an unreadable one may still own some. */
  const dropStaleFilters = (projects: readonly ProjectView[]) => {
    if (projects.some((p) => p.state !== "ready")) return;
    const known = new Set(
      projects.flatMap((p) => p.worktrees.map((t) => t.path)),
    );
    const { filters } = get();
    const stale = Object.keys(filters).filter((path) => !known.has(path));
    if (stale.length === 0) return;
    set({ filters: withoutFilters(filters, stale) });
    persist();
  };

  /** Counts each project's changes, one project at a time, after the selected worktree is
   * shown: the project list comes without counts because reading every worktree's status is
   * slow. Each project is looked up again before and after its reading, so a project removed
   * meanwhile is skipped and a list that changed meanwhile (a worktree added or removed) is
   * left alone. While an action runs, only the selected worktree's project is skipped: the
   * action re-reads that project's worktrees itself when it ends. */
  let listing = 0;
  const countChanges = async (generation: number) => {
    const listed = (path: string) =>
      get().projects.find((p) => p.path === path);
    for (const path of get().projects.map((p) => p.path)) {
      if (generation !== listing) return;
      const project = listed(path);
      const anchor = project?.worktrees.find((t) => !t.unavailable);
      if (!project || project.state !== "ready" || !anchor) continue;
      try {
        const trees = await bridge.listWorktrees(anchor.path);
        if (generation !== listing) return;
        const now = listed(path);
        if (!now || !samePaths(now.worktrees, trees)) continue;
        const state = get();
        const acting =
          state.mutation !== null &&
          state.activePath !== null &&
          now.worktrees.some((t) => t.path === state.activePath);
        if (acting) continue;
        set({
          projects: state.projects.map((p) =>
            p === now ? { ...p, worktrees: trees } : p,
          ),
        });
      } catch (error) {
        if (generation !== listing) return;
        // A project removed while it was read has nothing left to count.
        if (!listed(path)) continue;
        set({ error: get().error ?? describe("Counting changes", error) });
      }
    }
  };

  /** `shown` settles once the selected worktree is on screen; counting waits for it so the
   * statuses it reads do not slow that worktree down. */
  const loadProjects = async (shown: Promise<void> = Promise.resolve()) => {
    const generation = ++listing;
    try {
      const listed = await bridge.listProjects();
      // A newer listing started meanwhile; its answer is the one to show.
      if (generation !== listing) return;
      const state = get();
      const projects = keepCounts(listed, state.projects);
      set({ projects });
      // An action may be adding a worktree whose filter is not in this list yet.
      if (!state.mutation) dropStaleFilters(projects);
      let reading = shown;
      if (!state.activePath || !projectOf(projects, state.activePath)) {
        const next = firstAvailable(projects, state.ui.lastWorktree);
        if (next) reading = showWorktree(next.path);
      }
      await reading;
    } catch (error) {
      set({ error: describe("Reading projects", error) });
      return;
    }
    await countChanges(generation);
  };

  let started = false;
  return {
    async init() {
      if (started) return;
      started = true;
      try {
        const bootstrap = await bridge.getBootstrap();
        const { preferences } = bootstrap;
        set({
          ready: true,
          platform: bootstrap.platform,
          ui: preferences.ui,
          filters: preferences.filters,
          projects: preferences.projects.map(loadingProject),
        });
      } catch (error) {
        set({ ready: true, error: describe("Starting", error) });
        return;
      }
      await loadProjects();
    },

    loadProjects: () => loadProjects(),

    async addProject() {
      if (get().mutation) return;
      try {
        const added = await bridge.addProject();
        if (!added) return;
        const generation = ++listing;
        set({ projects: keepCounts(added.projects, get().projects) });
        const target =
          added.worktree ?? firstAvailable(added.projects, null)?.path;
        await (target ? showWorktree(target) : Promise.resolve());
        await countChanges(generation);
      } catch (error) {
        set({ error: describe("Adding the repository", error) });
      }
    },

    async removeProject(path) {
      const state = get();
      if (state.mutation) return;
      try {
        await bridge.removeProject(path);
      } catch (error) {
        set({ error: describe("Removing the project", error) });
        return;
      }
      const removed = get().projects.find((p) => p.path === path);
      const projects = get().projects.filter((p) => p !== removed);
      const filters = withoutFilters(get().filters, [
        path,
        ...(removed?.worktrees.map((t) => t.path) ?? []),
      ]);
      const wasActive = get().projectPath === path;
      set({
        projects,
        filters,
        ...(wasActive
          ? { activePath: null, projectPath: null, ...clearedWorkspace() }
          : {}),
      });
      if (wasActive) tokens.next("workspace");
      persist();
    },

    selectProject(path) {
      const project = get().projects.find((p) => p.path === path);
      const tree = project?.worktrees.find((t) => !t.unavailable);
      if (tree) selectWorktree(tree.path);
    },

    selectWorktree,

    moveWorktree(offset) {
      const state: AppState = get();
      const project = state.projects.find((p) => p.path === state.projectPath);
      const available = (project?.worktrees ?? []).filter(
        (t) => !t.unavailable,
      );
      const index = available.findIndex(
        (t) =>
          state.activePath !== null &&
          samePath(t.path, state.activePath, state.platform),
      );
      if (index < 0 || available.length < 2) return;
      selectWorktree(
        available[(index + offset + available.length) % available.length].path,
      );
    },

    refresh() {
      const shown =
        get().activePath && !get().mutation ? reload() : Promise.resolve();
      void loadProjects(shown);
    },
  };
}
