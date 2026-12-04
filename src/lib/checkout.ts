/** What double-clicking a branch or a commit checks out. */

import type { Action, CommitLine, Reference } from "../bridge";

/** Whether a branch is checked out in a worktree other than the active one. */
export function checkedOutElsewhere(
  reference: Reference,
  activePath: string | null,
): boolean {
  return (
    reference.worktreePath !== null && reference.worktreePath !== activePath
  );
}

/** A local branch the active worktree can switch to: not current and not used elsewhere. */
export function canSwitchTo(
  reference: Reference,
  activePath: string | null,
): boolean {
  return (
    reference.kind === "local" &&
    !reference.isHead &&
    !checkedOutElsewhere(reference, activePath)
  );
}

const followers = new WeakMap<readonly Reference[], Map<string, Reference>>();

/** The local branch whose remote branch is `remote`; they share a name, so at most one. */
function followerOf(
  remote: Reference,
  references: readonly Reference[],
): Reference | null {
  let byRemote = followers.get(references);
  if (!byRemote) {
    byRemote = new Map();
    for (const r of references) {
      if (r.kind === "local" && r.remoteBranch !== null)
        byRemote.set(r.remoteBranch, r);
    }
    followers.set(references, byRemote);
  }
  return byRemote.get(remote.id) ?? null;
}

/**
 * The checkout for a sidebar row, or null when the row has none. A remote branch whose local
 * branch already exists checks out that branch, since Git would refuse to create it again.
 */
export function referenceCheckout(
  reference: Reference,
  references: readonly Reference[],
  activePath: string | null,
): Action | null {
  switch (reference.kind) {
    case "local":
      return canSwitchTo(reference, activePath)
        ? { type: "switchBranch", reference: reference.id }
        : null;
    case "remote": {
      const follower = followerOf(reference, references);
      if (!follower) return { type: "checkoutRemote", reference: reference.id };
      return canSwitchTo(follower, activePath)
        ? { type: "switchBranch", reference: follower.id }
        : null;
    }
    case "tag":
    case "stash":
      return null;
  }
}

/** Whether a history line is the commit HEAD points to (`%D` lists "HEAD" or "HEAD -> x"). */
export function isHeadLine(line: CommitLine): boolean {
  return line.refs.some((r) => r === "HEAD" || r.startsWith("HEAD -> "));
}

/**
 * The checkout for a history line. When exactly one local branch points there and can be
 * switched to, that branch; otherwise the commit itself as a detached HEAD. Nothing when that
 * would leave HEAD where it is: on the current branch's commit, or detached at this commit
 * with no single branch to attach to.
 */
export function commitCheckout(
  line: CommitLine,
  references: readonly Reference[],
  activePath: string | null,
): Action | null {
  const branches = references.filter(
    (r) => r.kind === "local" && r.target === line.hash,
  );
  // Decorations can be configured away (log.excludeDecoration), so the branch list counts too.
  if (branches.some((r) => r.isHead)) return null;
  const [only] = branches;
  if (branches.length === 1 && canSwitchTo(only, activePath))
    return { type: "switchBranch", reference: only.id };
  return isHeadLine(line) ? null : { type: "checkoutCommit", hash: line.hash };
}
