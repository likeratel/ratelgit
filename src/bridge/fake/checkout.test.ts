import { describe, expect, it } from "vitest";
import { createFakeBridge } from "./fakeBridge";
import { webHash } from "./history";
import { WEB, WEB_DARK, WEB_LOGIN } from "./world";

const headOf = async (fake: ReturnType<typeof createFakeBridge>) =>
  (await fake.loadWorktree(WEB, [])).references
    .filter((r) => r.isHead)
    .map((r) => r.id);

const branchOf = async (fake: ReturnType<typeof createFakeBridge>) =>
  (await fake.listWorktrees(WEB)).find((t) => t.path === WEB)?.branch;

describe("fake core checkout", () => {
  it("marks only the branch that was never pushed as local only", async () => {
    const fake = createFakeBridge();
    const { references } = await fake.loadWorktree(WEB, []);
    const localOnly = references
      .filter((r) => r.kind === "local" && r.remoteBranch === null)
      .map((r) => r.id);
    expect(localOnly).toEqual(["refs/heads/spike/offline-cache"]);
    expect(references.find((r) => r.id === "refs/heads/main")).toMatchObject({
      remoteBranch: "refs/remotes/origin/main",
    });
    expect(
      references.filter((r) => r.kind !== "local" && r.remoteBranch !== null),
    ).toEqual([]);
  });

  it("switches to a local branch", async () => {
    const fake = createFakeBridge();
    await fake.runAction(WEB, {
      type: "switchBranch",
      reference: "refs/heads/feature/auth/oauth",
    });
    expect(await headOf(fake)).toEqual(["refs/heads/feature/auth/oauth"]);
    expect(await branchOf(fake)).toBe("feature/auth/oauth");
    const snapshot = await fake.loadWorktree(WEB, []);
    expect(snapshot.tracking?.branch).toBe("feature/auth/oauth");
    expect(
      snapshot.references.find((r) => r.id === "refs/heads/main")?.worktreePath,
    ).toBeNull();
    const tip = snapshot.history.lines.find(
      (l) => l.hash === webHash("web-scope"),
    );
    expect(tip?.refs).toContain("HEAD -> feature/auth/oauth");
  });

  it("refuses a branch checked out in another worktree", async () => {
    const fake = createFakeBridge();
    await expect(
      fake.runAction(WEB, {
        type: "switchBranch",
        reference: "refs/heads/feature/ui/dark-mode",
      }),
    ).rejects.toMatchObject({
      kind: "git_failed",
      message: `fatal: 'feature/ui/dark-mode' is already used by worktree at '${WEB_DARK}'`,
    });
    expect(await branchOf(fake)).toBe("main");
  });

  it("checks out a remote branch as a new local tracking branch", async () => {
    const fake = createFakeBridge();
    await fake.runAction(WEB, {
      type: "checkoutRemote",
      reference: "refs/remotes/origin/release-notes",
    });
    const snapshot = await fake.loadWorktree(WEB, []);
    expect(
      snapshot.references.find((r) => r.id === "refs/heads/release-notes"),
    ).toMatchObject({
      kind: "local",
      isHead: true,
      target: webHash("web-styles"),
      worktreePath: WEB,
      remoteBranch: "refs/remotes/origin/release-notes",
    });
    expect(await branchOf(fake)).toBe("release-notes");
    await expect(
      fake.runAction(WEB, {
        type: "checkoutRemote",
        reference: "refs/remotes/origin/main",
      }),
    ).rejects.toMatchObject({
      kind: "git_failed",
      message: "fatal: a branch named 'main' already exists",
    });
  });

  it("detaches HEAD at a commit", async () => {
    const fake = createFakeBridge();
    const hash = webHash("web-cookie");
    await fake.runAction(WEB, { type: "checkoutCommit", hash });
    expect(await branchOf(fake)).toBeNull();
    expect(await headOf(fake)).toEqual([]);
    const snapshot = await fake.loadWorktree(WEB, null);
    expect(snapshot.tracking).toBeNull();
    const line = snapshot.history.lines.find((l) => l.hash === hash);
    expect(line?.refs[0]).toBe("HEAD");
    expect(
      snapshot.references.find((r) => r.id === "refs/heads/main")?.worktreePath,
    ).toBeNull();
    await expect(
      fake.runAction(WEB, { type: "checkoutCommit", hash: "f".repeat(40) }),
    ).rejects.toMatchObject({ kind: "git_failed" });
  });

  it("does not leave a detached HEAD whose commits are on no branch", async () => {
    const fake = createFakeBridge();
    const hash = webHash("web-cookie");
    await fake.runAction(WEB, { type: "checkoutCommit", hash });
    // Nothing was committed there yet, so moving on loses nothing.
    await fake.runAction(WEB, {
      type: "checkoutCommit",
      hash: webHash("web-store"),
    });
    await fake.runAction(WEB, {
      type: "commit",
      message: "Try a shorter name",
    });
    const back = {
      type: "switchBranch",
      reference: "refs/heads/main",
    } as const;
    await expect(fake.runAction(WEB, back)).rejects.toMatchObject({
      kind: "invalid_input",
      message:
        "The detached HEAD has 1 commit that is on no branch or tag. Create a branch here to keep it before checking out something else.",
    });
    await expect(
      fake.runAction(WEB, { type: "checkoutCommit", hash }),
    ).rejects.toMatchObject({ kind: "invalid_input" });
    expect(await branchOf(fake)).toBeNull();

    // A branch created there keeps the commit, so the checkout goes through.
    const detached = (await fake.loadWorktree(WEB, null)).history.lines.find(
      (l) => l.refs[0] === "HEAD",
    )?.hash;
    await fake.runAction(WEB, { type: "createBranch", name: "shorter-name" });
    expect(await branchOf(fake)).toBe("shorter-name");
    expect(await headOf(fake)).toEqual(["refs/heads/shorter-name"]);
    const created = await fake.loadWorktree(WEB, null);
    expect(detached).toBeDefined();
    expect(
      created.references.find((r) => r.id === "refs/heads/shorter-name")
        ?.target,
    ).toBe(detached);
    expect(created.tracking).toBeNull();
    await fake.runAction(WEB, back);
    expect(await branchOf(fake)).toBe("main");
    await expect(
      fake.runAction(WEB, { type: "createBranch", name: "shorter-name" }),
    ).rejects.toMatchObject({ kind: "git_failed" });
  });

  it("does not switch away from a stopped merge", async () => {
    const fake = createFakeBridge();
    const branch = async () =>
      (await fake.listWorktrees(WEB_LOGIN)).find((t) => t.path === WEB_LOGIN)
        ?.branch;
    const before = await branch();
    for (const action of [
      { type: "switchBranch", reference: "refs/heads/spike/offline-cache" },
      { type: "checkoutCommit", hash: webHash("web-cookie") },
      { type: "createBranch", name: "elsewhere" },
    ] as const) {
      await expect(fake.runAction(WEB_LOGIN, action)).rejects.toMatchObject({
        kind: "git_failed",
        message: "fatal: cannot switch branch while merging",
      });
    }
    expect(await branch()).toBe(before);
  });
});
