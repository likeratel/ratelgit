import { describe, expect, it } from "vitest";
import type { CommitLine, Reference } from "../bridge/types";
import { commitCheckout, referenceCheckout } from "./checkout";

const HERE = "/work/app";
const OTHER = "/work/app-topic";
const TIP = "a".repeat(40);

const ref = (id: string, extra: Partial<Reference> = {}): Reference => ({
  id,
  name: id.replace(/^refs\/(heads|remotes|tags)\//, ""),
  kind: id.startsWith("refs/heads/")
    ? "local"
    : id.startsWith("refs/remotes/")
      ? "remote"
      : id.startsWith("refs/tags/")
        ? "tag"
        : "stash",
  target: TIP,
  isHead: false,
  worktreePath: null,
  subject: null,
  remoteBranch: null,
  ...extra,
});

const line = (refs: string[], hash = TIP): CommitLine => ({
  index: 0,
  hash,
  shortHash: hash.slice(0, 7),
  subject: "Tidy the parser",
  author: "Mina Park",
  date: "2026-02-27",
  timestamp: 0,
  refs,
  parents: [],
});

describe("referenceCheckout", () => {
  it("switches to a free local branch", () => {
    expect(referenceCheckout(ref("refs/heads/topic"), [], HERE)).toEqual({
      type: "switchBranch",
      reference: "refs/heads/topic",
    });
  });

  it("does nothing for the current branch or one checked out elsewhere", () => {
    const current = ref("refs/heads/main", {
      isHead: true,
      worktreePath: HERE,
    });
    expect(referenceCheckout(current, [current], HERE)).toBeNull();
    const elsewhere = ref("refs/heads/topic", { worktreePath: OTHER });
    expect(referenceCheckout(elsewhere, [elsewhere], HERE)).toBeNull();
  });

  it("checks out a remote branch as a local tracking branch", () => {
    const remote = ref("refs/remotes/origin/topic");
    // A local branch of the same name that follows another remote branch does not count.
    const other = ref("refs/heads/topic", {
      remoteBranch: "refs/remotes/fork/topic",
    });
    expect(referenceCheckout(remote, [remote, other], HERE)).toEqual({
      type: "checkoutRemote",
      reference: "refs/remotes/origin/topic",
    });
  });

  it("switches to the local branch that already follows a remote branch", () => {
    const remote = ref("refs/remotes/origin/topic");
    const topic = ref("refs/heads/topic", { remoteBranch: remote.id });
    const other = ref("refs/heads/spike");
    expect(referenceCheckout(remote, [other, topic, remote], HERE)).toEqual({
      type: "switchBranch",
      reference: "refs/heads/topic",
    });
  });

  it("does nothing for a remote branch whose local branch is already checked out", () => {
    const remote = ref("refs/remotes/origin/main");
    const follows = { remoteBranch: remote.id };
    const current = ref("refs/heads/main", {
      ...follows,
      isHead: true,
      worktreePath: HERE,
    });
    expect(referenceCheckout(remote, [current, remote], HERE)).toBeNull();
    const elsewhere = ref("refs/heads/main", {
      ...follows,
      worktreePath: OTHER,
    });
    expect(referenceCheckout(remote, [elsewhere, remote], HERE)).toBeNull();
  });

  it("does nothing for tags and stashes", () => {
    expect(referenceCheckout(ref("refs/tags/v1"), [], HERE)).toBeNull();
    expect(referenceCheckout(ref("stash@{0}"), [], HERE)).toBeNull();
  });
});

describe("commitCheckout", () => {
  const main = ref("refs/heads/main", {
    target: "b".repeat(40),
    isHead: true,
    worktreePath: HERE,
  });

  it("does nothing for the HEAD commit when no single branch can take it", () => {
    const here = { ...main, target: TIP };
    expect(commitCheckout(line(["HEAD -> main"]), [here], HERE)).toBeNull();
    const topic = ref("refs/heads/topic");
    expect(
      commitCheckout(line(["HEAD -> main", "topic"]), [here, topic], HERE),
    ).toBeNull();
    expect(commitCheckout(line(["HEAD"]), [main], HERE)).toBeNull();
    const spike = ref("refs/heads/spike");
    expect(
      commitCheckout(line(["HEAD", "topic", "spike"]), [topic, spike], HERE),
    ).toBeNull();
  });

  it("does nothing for the current branch's commit even without a HEAD decoration", () => {
    const here = { ...main, target: TIP };
    expect(commitCheckout(line(["main"]), [here], HERE)).toBeNull();
    expect(commitCheckout(line([]), [here], HERE)).toBeNull();
  });

  it("does nothing for a detached HEAD whose only branch is checked out elsewhere", () => {
    const topic = ref("refs/heads/topic", { worktreePath: OTHER });
    expect(commitCheckout(line(["HEAD", "topic"]), [topic], HERE)).toBeNull();
  });

  it("attaches a detached HEAD to the only local branch at its commit", () => {
    const topic = ref("refs/heads/topic");
    expect(commitCheckout(line(["HEAD", "topic"]), [topic], HERE)).toEqual({
      type: "switchBranch",
      reference: "refs/heads/topic",
    });
  });

  it("switches to the only local branch at the commit", () => {
    const topic = ref("refs/heads/topic");
    const remote = ref("refs/remotes/origin/topic");
    const tag = ref("refs/tags/v1");
    expect(
      commitCheckout(
        line(["topic", "origin/topic", "tag: v1"]),
        [main, topic, remote, tag],
        HERE,
      ),
    ).toEqual({ type: "switchBranch", reference: "refs/heads/topic" });
  });

  it("detaches HEAD at a commit no local branch points to", () => {
    const remote = ref("refs/remotes/origin/topic");
    expect(
      commitCheckout(line(["origin/topic"]), [main, remote], HERE),
    ).toEqual({ type: "checkoutCommit", hash: TIP });
  });

  it("detaches HEAD when several local branches point to the commit", () => {
    const branches = [ref("refs/heads/topic"), ref("refs/heads/spike")];
    expect(
      commitCheckout(line(["topic", "spike"]), [main, ...branches], HERE),
    ).toEqual({ type: "checkoutCommit", hash: TIP });
  });

  it("detaches HEAD when the only branch is checked out elsewhere", () => {
    const topic = ref("refs/heads/topic", { worktreePath: OTHER });
    expect(commitCheckout(line(["topic"]), [main, topic], HERE)).toEqual({
      type: "checkoutCommit",
      hash: TIP,
    });
  });
});
