import type { Bridge, WorktreeSnapshot } from "../bridge";
import { describe, filterSetting } from "./helpers";
import { followFile } from "./mutations";
import type { Tokens } from "./tokens";
import type { GetState, HistoryState, SetState } from "./types";

/** Keeps the loaded pages when the first page did not change, so scrolling stays put. */
function mergeHistory(
  current: HistoryState,
  snapshot: WorktreeSnapshot,
  token: number,
): HistoryState {
  const fresh = snapshot.history.lines;
  const same =
    fresh.length > 0 &&
    current.lines.length >= fresh.length &&
    fresh.every((line, index) => {
      const old = current.lines[index];
      return old.hash === line.hash && old.refs.join() === line.refs.join();
    });
  if (same) return { ...current, headHidden: snapshot.headHidden };
  return {
    lines: fresh,
    complete: snapshot.history.complete,
    headHidden: snapshot.headHidden,
    token,
  };
}

/**
 * Re-reads the selected worktree when the window comes back, without blanking anything:
 * selection, drafts and pages already loaded stay, and the selected file's diff is replaced
 * once the new one is there. Skipped while an action runs.
 *
 * The selected worktree is read and shown first; the project's worktree list, which reads the
 * status of every worktree for the sidebar counts, comes after it. Reading both at once makes
 * the statuses compete and the selected worktree wait for the slowest one.
 */
export function createQuietRefresh(
  set: SetState,
  get: GetState,
  bridge: Bridge,
  tokens: Tokens,
  showFile: (
    file: Parameters<typeof followFile>[1],
    quiet?: boolean,
  ) => Promise<void>,
) {
  /** Still the latest reading of `path`, with no action started since. */
  const stillCurrent = (path: string, token: number) => {
    const now = get();
    return (
      tokens.current("workspace", token) &&
      now.activePath === path &&
      !now.mutation
    );
  };

  return async () => {
    const state = get();
    const path = state.activePath;
    if (!path || state.mutation || state.loading) return;
    const token = tokens.next("workspace");
    try {
      const snapshot = await bridge.loadWorktree(path, filterSetting(state));
      if (!stillCurrent(path, token)) return;
      const now = get();
      set({
        references: snapshot.references,
        defaultFilter: snapshot.defaultFilter,
        files: snapshot.files,
        tracking: snapshot.tracking,
        operation: snapshot.operation,
        history: mergeHistory(now.history, snapshot, token),
      });
      const view = get().changesFile;
      if (view) {
        const next = followFile(snapshot.files, view.file);
        if (next) await showFile(next, true);
        else set({ changesFile: null });
      }
      const trees = await bridge.listWorktrees(path);
      if (!stillCurrent(path, token)) return;
      set({
        projects: get().projects.map((p) =>
          p.worktrees.some((t) => t.path === path)
            ? { ...p, worktrees: trees }
            : p,
        ),
      });
    } catch (error) {
      if (tokens.current("workspace", token))
        set({ error: describe("Refreshing", error) });
    }
  };
}
