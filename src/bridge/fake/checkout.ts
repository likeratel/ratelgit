/** Switching branches and detaching HEAD in the fake core, refused like Git refuses them. */

import { BridgeError } from "../bridge";
import type { Action, Operation, Reference, Tracking } from "../types";
import { reachable } from "./history";
import {
  findTree,
  type FakeProject,
  type FakeTree,
  type FakeWorld,
} from "./world";

type CheckoutAction = Extract<
  Action,
  {
    type: "switchBranch" | "checkoutRemote" | "checkoutCommit" | "createBranch";
  }
>;

const STOPPED: Record<Operation, string> = {
  merge: "merging",
  rebase: "rebasing",
  cherryPick: "cherry-picking",
  revert: "reverting",
};

const REMOTE = "origin";
const failed = (message: string) => new BridgeError("git_failed", message);

function trackingFor(project: FakeProject, name: string): Tracking | null {
  const remote = `refs/remotes/${REMOTE}/${name}`;
  return project.refs.some((r) => r.id === remote)
    ? {
        branch: name,
        remote: REMOTE,
        target: `refs/heads/${name}`,
        ahead: 0,
        behind: 0,
      }
    : null;
}

/** Git does not switch away from a stopped merge, rebase, cherry-pick or revert. */
function expectNoOperation(tree: FakeTree) {
  if (tree.operation)
    throw failed(
      `fatal: cannot switch branch while ${STOPPED[tree.operation.kind]}`,
    );
}

/** As in the core: a detached HEAD whose commits are on no branch or tag is not left. */
function expectNothingLeftBehind(project: FakeProject, tree: FakeTree) {
  if (tree.branch !== null) return;
  const kept = new Set(
    reachable(
      project.commits,
      project.refs.filter((r) => r.kind !== "stash").map((r) => r.target ?? ""),
    ).map((c) => c.hash),
  );
  const lost = reachable(project.commits, [tree.head]).filter(
    (c) => !kept.has(c.hash),
  ).length;
  if (lost === 0) return;
  throw new BridgeError(
    "invalid_input",
    lost === 1
      ? "The detached HEAD has 1 commit that is on no branch or tag. Create a branch here to keep it before checking out something else."
      : `The detached HEAD has ${lost} commits that are on no branch or tag. Create a branch here to keep them before checking out something else.`,
  );
}

/** The project with `tree` changed and the branch it left (if any) no longer checked out. */
function moveHead(
  world: FakeWorld,
  project: FakeProject,
  tree: FakeTree,
  next: Pick<FakeTree, "branch" | "head" | "tracking">,
  refs: readonly Reference[] = project.refs,
): FakeWorld {
  const left = tree.branch === null ? null : `refs/heads/${tree.branch}`;
  const entered = next.branch === null ? null : `refs/heads/${next.branch}`;
  const moved = refs.map((r) =>
    r.id === entered
      ? { ...r, worktreePath: tree.path }
      : r.id === left
        ? { ...r, worktreePath: null }
        : r,
  );
  return {
    ...world,
    projects: world.projects.map((p) =>
      p.path !== project.path
        ? p
        : {
            ...p,
            refs: moved,
            trees: p.trees.map((t) =>
              t.path === tree.path ? { ...t, ...next } : t,
            ),
          },
    ),
  };
}

function switchTo(
  world: FakeWorld,
  project: FakeProject,
  tree: FakeTree,
  branch: Reference,
  refs: readonly Reference[] = project.refs,
): FakeWorld {
  if (branch.worktreePath !== null && branch.worktreePath !== tree.path) {
    throw failed(
      `fatal: '${branch.name}' is already used by worktree at '${branch.worktreePath}'`,
    );
  }
  return moveHead(
    world,
    project,
    tree,
    {
      branch: branch.name,
      head: branch.target ?? tree.head,
      tracking: trackingFor(project, branch.name),
    },
    refs,
  );
}

export function applyCheckout(
  world: FakeWorld,
  path: string,
  action: CheckoutAction,
): FakeWorld {
  const [project, tree] = findTree(world, path);
  expectNoOperation(tree);
  if (action.type === "createBranch") {
    const id = `refs/heads/${action.name}`;
    if (project.refs.some((r) => r.id === id))
      throw failed(`fatal: a branch named '${action.name}' already exists`);
    const branch: Reference = {
      id,
      name: action.name,
      kind: "local",
      target: tree.head,
      isHead: false,
      worktreePath: null,
      subject: null,
      remoteBranch: null,
    };
    // `git switch -c` sets no upstream, even when a remote has a branch of that name.
    return moveHead(
      world,
      project,
      tree,
      { branch: branch.name, head: tree.head, tracking: null },
      [...project.refs, branch],
    );
  }
  expectNothingLeftBehind(project, tree);
  switch (action.type) {
    case "switchBranch": {
      const branch = project.refs.find(
        (r) => r.kind === "local" && r.id === action.reference,
      );
      if (!branch)
        throw failed(
          `fatal: invalid reference: ${action.reference.replace(/^refs\/heads\//, "")}`,
        );
      return switchTo(world, project, tree, branch);
    }
    case "checkoutRemote": {
      const remote = project.refs.find(
        (r) => r.kind === "remote" && r.id === action.reference,
      );
      if (!remote)
        throw failed(
          `fatal: invalid reference: ${action.reference.replace(/^refs\/remotes\//, "")}`,
        );
      const name = remote.name.replace(/^[^/]+\//, "");
      const id = `refs/heads/${name}`;
      if (project.refs.some((r) => r.id === id))
        throw failed(`fatal: a branch named '${name}' already exists`);
      const branch: Reference = {
        ...remote,
        id,
        name,
        kind: "local",
        isHead: false,
        worktreePath: null,
        subject: null,
        remoteBranch: null,
      };
      return switchTo(world, project, tree, branch, [...project.refs, branch]);
    }
    case "checkoutCommit": {
      if (!project.commits.some((c) => c.hash === action.hash))
        throw failed(`fatal: reference is not a tree: ${action.hash}`);
      return moveHead(world, project, tree, {
        branch: null,
        head: action.hash,
        tracking: null,
      });
    }
  }
}
