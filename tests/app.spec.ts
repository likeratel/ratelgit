import { expect, test, type Page } from "@playwright/test";
import {
  headerName,
  lastAction,
  openApp,
  sentActions,
  toggleRefFilter,
  worktree,
} from "./helpers";

test.beforeEach(async ({ page }) => {
  await openApp(page);
});

test("moves between projects and worktrees", async ({ page }) => {
  await expect(headerName(page)).toHaveText("ratel-web");
  await worktree(page, "ratel-web-dark").click();
  await expect(headerName(page)).toHaveText("ratel-web-dark");
  await expect(page.locator(".header-branch")).toContainText(
    "feature/ui/dark-mode",
  );
  await worktree(page, "api-server").click();
  await expect(headerName(page)).toHaveText("api-server");
  await expect(page.getByTestId("commit-row").first()).toContainText(
    "Rate-limit the login endpoint",
  );
  await expect(
    page.locator(".sidebar-section.refs .sidebar-header"),
  ).toContainText("api-server");
});

test("starts on the default filter, shows all, and goes back", async ({
  page,
}) => {
  const bar = page.getByTestId("filter-bar");
  const showAll = bar.getByRole("button", { name: /^Show All/ });
  const reset = bar.getByRole("button", { name: /^Default/ });
  await expect(bar.locator(".filter-chip")).toHaveText([
    "Current branch · main",
    "origin/main",
  ]);
  await expect(reset).toBeDisabled();
  await expect(showAll).toBeEnabled();
  await expect(
    page
      .getByTestId("commit-row")
      .filter({ hasText: "Add a dark colour scheme" }),
  ).toHaveCount(0);

  await showAll.click();
  await expect(bar).toContainText("All branches");
  await expect(bar.locator(".filter-chip")).toHaveCount(0);
  await expect(showAll).toBeDisabled();
  await expect(reset).toBeEnabled();
  await expect(
    page
      .getByTestId("commit-row")
      .filter({ hasText: "Add a dark colour scheme" }),
  ).toHaveCount(1);

  await reset.click();
  await expect(bar.locator(".filter-chip")).toHaveCount(2);
  await expect(reset).toBeDisabled();
});

test("filters history by branches and shows everything again", async ({
  page,
}) => {
  const bar = page.getByTestId("filter-bar");
  await bar.getByRole("button", { name: /^Show All/ }).click();
  await toggleRefFilter(page, "refs/heads/feature/auth/oauth");
  await toggleRefFilter(page, "refs/heads/fix/login-redirect");
  await expect(bar.locator(".filter-chip")).toHaveCount(2);
  await expect(bar).toContainText("HEAD not shown");
  await expect(page.getByTestId("commit-row").first()).toContainText(
    "Request the read:user scope",
  );
  await expect(
    page.getByTestId("commit-row").filter({ hasText: "Document local setup" }),
  ).toHaveCount(0);

  await bar
    .getByRole("button", { name: "Remove feature/auth/oauth from filter" })
    .click();
  await expect(bar.locator(".filter-chip")).toHaveCount(1);
  await bar.getByRole("button", { name: /^Show All/ }).click();
  await expect(bar).toContainText("All branches");
  await expect(page.getByTestId("commit-row").first()).toContainText(
    "Document local setup",
  );

  await page.keyboard.press("ControlOrMeta+Shift+KeyA");
  await expect(bar.locator(".filter-chip")).toHaveText([
    "Current branch · main",
  ]);
  await page.keyboard.press("ControlOrMeta+Shift+KeyA");
  await expect(bar).toContainText("All branches");
});

test("adding a branch to the default filter keeps the current branch", async ({
  page,
}) => {
  await toggleRefFilter(page, "refs/heads/fix/login-redirect");
  const bar = page.getByTestId("filter-bar");
  await expect(bar.locator(".filter-chip")).toHaveText([
    "Current branch · main",
    "origin/main",
    "fix/login-redirect",
  ]);
  await expect(bar.getByRole("button", { name: /^Default/ })).toBeEnabled();
});

test("filter of a folder covers every branch in it", async ({ page }) => {
  await page
    .getByTestId("filter-bar")
    .getByRole("button", { name: /^Show All/ })
    .click();
  const folder = page.locator(".folder-row", { hasText: "auth" });
  await folder.hover();
  await folder.locator(".filter-toggle").click();
  await expect(
    page.getByTestId("filter-bar").locator(".filter-chip"),
  ).toHaveText(["feature/auth/oauth"]);
});

test("switches between History and Changes with shortcuts", async ({
  page,
}) => {
  await page.keyboard.press("ControlOrMeta+Digit2");
  await expect(page.locator(".pane-title")).toHaveText("Working Changes");
  await expect(page.getByTestId("change-row")).toHaveCount(3);
  await page.keyboard.press("ControlOrMeta+Digit1");
  await expect(page.getByTestId("commit-list")).toBeVisible();
  await page
    .getByTestId("commit-row")
    .filter({ hasText: "Uncommitted" })
    .count();
  await page.locator(".commit-row.uncommitted").click();
  await expect(page.locator(".pane-title")).toHaveText("Working Changes");
});

test("selects a commit and shows its details below the list", async ({
  page,
}) => {
  await page
    .getByTestId("commit-row")
    .filter({ hasText: "Merge branch 'feature/auth/oauth'" })
    .click();
  const detail = page.getByTestId("commit-detail");
  await expect(detail.locator(".commit-subject")).toHaveText(
    "Merge branch 'feature/auth/oauth'",
  );
  await expect(detail).toContainText("Parents");
  await expect(detail.getByTestId("diff-body")).toContainText("ratel_session");
  await page.getByTestId("commit-list").press("ArrowDown");
  await expect(detail.locator(".commit-subject")).toHaveText(
    "Request the read:user scope",
  );
});

test("stages a hunk and a file from Changes", async ({ page }) => {
  await page.getByRole("button", { name: /^Changes/ }).click();
  await page
    .getByTestId("change-row")
    .filter({ hasText: "session.ts" })
    .click();
  await page.getByTestId("hunk-stage").first().click();
  const action = await lastAction(page);
  expect(action).toMatchObject({
    type: "applyLines",
    operation: "stage",
    lines: [7, 8],
  });
  expect(String(action?.source)).toContain("@@ -1,6 +1,6 @@");

  await page.getByTestId("change-row").filter({ hasText: "notes.txt" }).click();
  await page.getByTestId("change-list").press("Space");
  await expect.poll(async () => (await lastAction(page))?.type).toBe("stage");
  await expect(page.locator(".change-group.staged")).toContainText("notes.txt");
});

test("asks before discarding", async ({ page }) => {
  await page.getByRole("button", { name: /^Changes/ }).click();
  const row = page.getByTestId("change-row").filter({ hasText: "session.ts" });
  await row.hover();
  await row.getByRole("button", { name: "Discard changes" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Discard Changes?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(await sentActions(page)).toEqual([]);
});

test("quick switcher jumps to a worktree", async ({ page }) => {
  await page.keyboard.press("ControlOrMeta+KeyP");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await expect(dialog).toBeVisible();
  await page.keyboard.type("web-dark");
  await expect(dialog.locator(".switcher-item").first()).toContainText(
    "ratel-web-dark",
  );
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(headerName(page)).toHaveText("ratel-web-dark");
});

test("resolves a merge conflict chunk by chunk and commits the merge", async ({
  page,
}) => {
  await worktree(page, "ratel-web-login").click();
  const banner = page.getByTestId("operation-banner");
  await expect(banner).toContainText("Merging main into fix/login-redirect");
  await expect(
    banner.getByRole("button", { name: "Commit Merge…" }),
  ).toBeDisabled();
  await banner.getByRole("button", { name: "Show Conflicts" }).click();
  await page
    .getByTestId("change-row")
    .filter({ hasText: "session.ts" })
    .click();

  const view = page.getByTestId("conflict-view");
  const save = view.getByTestId("save-resolution");
  await expect(view.getByTestId("unresolved-count")).toHaveText(
    "2 of 2 conflicts to choose",
  );
  await expect(save).toBeDisabled();
  const cards = view.getByTestId("chunk-card");
  await cards.nth(0).getByRole("button", { name: "Accept main" }).click();
  await expect(cards.nth(1)).toHaveClass(/active/);
  await cards
    .nth(1)
    .getByRole("button", { name: /^Both, fix\/login-redirect first/ })
    .click();
  await expect(view.getByTestId("unresolved-count")).toHaveText(
    "All 2 conflicts chosen",
  );
  await view.getByRole("button", { name: "Result preview" }).click();
  await expect(view.getByTestId("result-preview")).toContainText(
    'return user.returnTo ?? "/dashboard";',
  );
  await save.click();
  expect(await lastAction(page)).toMatchObject({
    type: "saveResolution",
    choices: ["theirs", "oursThenTheirs"],
  });
  await expect(banner).toContainText("1 conflicted file left");

  await page.getByTestId("change-row").filter({ hasText: "legacy.md" }).click();
  await view.getByRole("button", { name: "Keep File" }).click();
  await expect(banner).toContainText("All conflicts are resolved");
  await banner.getByRole("button", { name: "Commit Merge…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox")).toHaveValue(
    "Merge branch 'main' into fix/login-redirect",
  );
  await dialog.getByRole("button", { name: "Commit Merge" }).click();
  await expect(banner).toHaveCount(0);
  expect(await lastAction(page)).toMatchObject({
    type: "continue",
    operation: "merge",
  });
});

test("abort needs confirmation", async ({ page }) => {
  await worktree(page, "ratel-web-login").click();
  await page
    .getByTestId("operation-banner")
    .getByRole("button", { name: "Abort Merge…" })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Abort Merge?");
  await dialog.getByRole("button", { name: "Abort Merge" }).click();
  await expect(page.getByTestId("operation-banner")).toHaveCount(0);
  expect(await lastAction(page)).toEqual({ type: "abort", operation: "merge" });
});

test("stages two hunks in a row and keeps the diff current", async ({
  page,
}) => {
  await page.getByRole("button", { name: /^Changes/ }).click();
  await page
    .getByTestId("change-row")
    .filter({ hasText: "session.ts" })
    .first()
    .click();
  await expect(page.getByTestId("hunk-stage")).toHaveCount(2);
  await page.getByTestId("hunk-stage").first().click();
  await expect(page.getByTestId("hunk-stage")).toHaveCount(1);
  await page.getByTestId("hunk-stage").first().click();
  await expect(page.locator(".error-bar")).toHaveCount(0);
  const staged = await sentActions(page);
  expect(staged.filter((a) => a.type === "applyLines")).toHaveLength(2);
  await expect(page.locator(".change-group.staged")).toContainText(
    "session.ts",
  );
  await expect(page.locator(".change-group.unstaged")).toHaveCount(0);
  await expect(page.getByTestId("diff-body")).toContainText("compute(3)");
});

test("Space stages and unstages the same file", async ({ page }) => {
  await page.getByRole("button", { name: /^Changes/ }).click();
  await page
    .getByTestId("change-row")
    .filter({ hasText: "session.ts" })
    .first()
    .click();
  const list = page.getByTestId("change-list");
  await list.press("Space");
  await expect(
    page.locator(".change-group.staged .change-row.selected"),
  ).toContainText("session.ts");
  await list.press("Space");
  await expect(
    page.locator(".change-group.unstaged .change-row.selected"),
  ).toContainText("session.ts");
  await expect(page.locator(".error-bar")).toHaveCount(0);
  expect((await sentActions(page)).map((a) => a.type)).toEqual([
    "stage",
    "unstage",
  ]);
});

test("saving a resolution closes the conflict viewer", async ({ page }) => {
  await worktree(page, "ratel-web-login").click();
  await page.getByRole("button", { name: /^Changes/ }).click();
  await page
    .getByTestId("change-row")
    .filter({ hasText: "session.ts" })
    .click();
  const view = page.getByTestId("conflict-view");
  const cards = view.getByTestId("chunk-card");
  await cards.nth(0).getByRole("button", { name: "Accept main" }).click();
  await cards.nth(1).getByRole("button", { name: "Accept main" }).click();
  await view.getByTestId("save-resolution").click();
  await expect(view).toHaveCount(0);
  await expect(page.getByTestId("diff-view")).toContainText("resolved");
  await expect(
    page.locator(".change-group.staged .change-row.selected"),
  ).toContainText("session.ts");
});

test("adds a worktree on a new branch and switches to it", async ({ page }) => {
  await page
    .locator(".project-row", { hasText: "ratel-web" })
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "New Worktree…" }).click();
  const dialog = page.getByRole("dialog", { name: "New worktree" });
  const add = dialog.getByRole("button", { name: "Add Worktree" });
  const name = dialog.getByRole("textbox", { name: "Branch name" });
  await name.fill("main");
  await expect(dialog).toContainText("A branch named “main” already exists.");
  await expect(add).toBeDisabled();
  await name.fill("next/idea");
  await expect(
    dialog.getByRole("textbox", { name: "Folder name" }),
  ).toHaveValue("ratel-web-next-idea");
  await expect(dialog.getByTestId("worktree-path")).toContainText(
    "/work/ratel-web-next-idea",
  );
  await expect(
    dialog.getByTestId("start-point").getByRole("option", { selected: true }),
  ).toContainText("origin/main");
  await add.click();
  await expect(dialog).toHaveCount(0);
  await expect(headerName(page)).toHaveText("ratel-web-next-idea");
  await expect(worktree(page, "ratel-web-next-idea")).toHaveCount(1);
  expect(await lastAction(page)).toMatchObject({
    type: "addWorktree",
    branch: {
      type: "new",
      name: "next/idea",
      startPoint: "refs/remotes/origin/main",
    },
    folder: "ratel-web-next-idea",
  });
});

test("removing a worktree with changes needs an explicit acknowledgement", async ({
  page,
}) => {
  await worktree(page, "ratel-web-dark").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove Worktree…" }).click();
  const dialog = page.getByRole("dialog", { name: /Remove worktree/ });
  await expect(dialog).toContainText("/work/ratel-web-dark");
  await expect(dialog).toContainText(
    "1 changed file will be permanently deleted",
  );
  await expect(
    dialog.getByRole("checkbox", { name: /Also delete local branch/ }),
  ).toBeChecked();
  const remote = dialog.getByRole("checkbox", {
    name: /Also delete remote branch/,
  });
  await expect(remote).not.toBeChecked();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  const remove = dialog.getByRole("button", { name: "Remove Worktree" });
  await expect(remove).toBeDisabled();
  await dialog
    .getByRole("checkbox", { name: "I understand these will be lost" })
    .check();
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect(worktree(page, "ratel-web-dark")).toHaveCount(0);
  await expect(page.locator(".error-bar")).toHaveCount(0);
});

test("the main worktree cannot be removed", async ({ page }) => {
  await worktree(page, "ratel-web").click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Main Worktree Cannot Be Removed" }),
  ).toBeDisabled();
});

test("deleting the remote branch too asks again for what only it still had", async ({
  page,
}) => {
  await worktree(page, "ratel-web-dark").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove Worktree…" }).click();
  const dialog = page.getByRole("dialog", { name: /Remove worktree/ });
  const acknowledge = dialog.getByRole("checkbox", {
    name: "I understand these will be lost",
  });
  const remove = dialog.getByRole("button", { name: "Remove Worktree" });
  await acknowledge.check();
  await expect(remove).toBeEnabled();
  await dialog
    .getByRole("checkbox", { name: /Also delete remote branch/ })
    .check();
  await expect(dialog).toContainText("once the remote branch is deleted too");
  await expect(acknowledge).not.toBeChecked();
  await expect(remove).toBeDisabled();
  await acknowledge.check();
  await remove.click();
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        window.__ratelgitFake
          ?.calls()
          .filter((c) => c.command === "removeWorktree")
          .at(-1)?.args[2],
    ),
  ).toMatchObject({
    force: true,
    deleteBranch: true,
    allowUnmerged: true,
    deleteRemote: true,
    seen: { lostCommits: 1, changes: 1 },
  });
});

const CHECKOUTS = ["switchBranch", "checkoutRemote", "checkoutCommit"];

async function checkoutsSent(page: Page) {
  return (await sentActions(page)).filter((a) => CHECKOUTS.includes(a.type));
}

const commitRow = (page: Page, subject: string) =>
  page.getByTestId("commit-row").filter({ hasText: subject });

test("double-clicking a local branch checks it out", async ({ page }) => {
  await page.locator('[data-ref="refs/heads/feature/auth/oauth"]').dblclick();
  await expect(page.locator(".header-branch")).toContainText(
    "feature/auth/oauth",
  );
  expect(await lastAction(page)).toEqual({
    type: "switchBranch",
    reference: "refs/heads/feature/auth/oauth",
  });
  await expect(
    page.locator('[data-ref="refs/heads/feature/auth/oauth"]'),
  ).toHaveClass(/\bhead\b/);
});

test("double-clicking the current branch or one used elsewhere does nothing", async ({
  page,
}) => {
  await page.locator('[data-ref="refs/heads/main"]').dblclick();
  await page.locator('[data-ref="refs/heads/feature/ui/dark-mode"]').dblclick();
  expect(await checkoutsSent(page)).toEqual([]);
  await expect(page.locator(".header-branch")).toContainText("main");
});

test("double-clicking a filter toggle does not check out", async ({ page }) => {
  const row = page.locator('[data-ref="refs/heads/feature/auth/oauth"]');
  await row.hover();
  await row.locator(".filter-toggle").dblclick();
  expect(await checkoutsSent(page)).toEqual([]);
  await expect(page.locator(".header-branch")).toContainText("main");
});

test("double-clicking a remote branch checks it out as a local branch", async ({
  page,
}) => {
  await page
    .locator('[data-ref="refs/remotes/origin/release-notes"]')
    .dblclick();
  await expect(page.locator(".header-branch")).toContainText("release-notes");
  expect(await lastAction(page)).toEqual({
    type: "checkoutRemote",
    reference: "refs/remotes/origin/release-notes",
  });
  await expect(
    page.locator('[data-ref="refs/heads/release-notes"]'),
  ).toHaveClass(/\bhead\b/);
});

test("double-clicking a remote branch switches to the local branch that follows it", async ({
  page,
}) => {
  // Folders below a remote start collapsed; the local ones of the same name are open.
  for (const name of ["feature", "auth", "ui"]) {
    await page
      .locator('.folder-row[aria-expanded="false"]', { hasText: name })
      .click();
  }
  await page.locator('[data-ref="refs/remotes/origin/main"]').dblclick();
  await page
    .locator('[data-ref="refs/remotes/origin/feature/ui/dark-mode"]')
    .dblclick();
  expect(await checkoutsSent(page)).toEqual([]);

  await page
    .locator('[data-ref="refs/remotes/origin/feature/auth/oauth"]')
    .dblclick();
  await expect(page.locator(".header-branch")).toContainText(
    "feature/auth/oauth",
  );
  expect(await lastAction(page)).toEqual({
    type: "switchBranch",
    reference: "refs/heads/feature/auth/oauth",
  });
});

test("double-clicking a commit checks out its branch or the commit", async ({
  page,
}) => {
  await commitRow(page, "Document local setup").dblclick();
  expect(await checkoutsSent(page)).toEqual([]);

  await commitRow(page, "Use the system font").dblclick();
  await expect(page.locator(".header-branch")).toContainText(
    "spike/offline-cache",
  );
  expect(await lastAction(page)).toEqual({
    type: "switchBranch",
    reference: "refs/heads/spike/offline-cache",
  });

  const cookie = commitRow(page, "Rename the session cookie");
  const short = await cookie.locator(".col-hash").textContent();
  await cookie.dblclick();
  await expect(page.locator(".header-branch")).toContainText("Detached HEAD");
  const action = await lastAction(page);
  expect(action?.type).toBe("checkoutCommit");
  expect(String(action?.hash)).toMatch(/^[0-9a-f]{40}$/);
  expect(String(action?.hash).startsWith(short ?? "-")).toBe(true);
  await expect(
    commitRow(page, "Rename the session cookie").first(),
  ).toHaveClass(/\bhead\b/);
  await commitRow(page, "Rename the session cookie").dblclick();
  expect(await checkoutsSent(page)).toHaveLength(2);
});

test("marks only branches with no remote counterpart as local", async ({
  page,
}) => {
  const marks = page.getByTestId("local-only");
  await expect(marks).toHaveCount(1);
  await expect(
    page
      .locator('[data-ref="refs/heads/spike/offline-cache"]')
      .getByTestId("local-only"),
  ).toBeVisible();
  await expect(marks).toHaveAttribute(
    "title",
    "Only local — no remote has a branch with this name",
  );
});
