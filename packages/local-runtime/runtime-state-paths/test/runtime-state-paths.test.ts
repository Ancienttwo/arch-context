import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCommittedGitRepo, git } from "../../local-store-sqlite/test/git-fixtures";
import { runtimeStatePaths } from "../src/index";

describe("runtime state paths", () => {
test("runtime state paths use an OS/user-data root partitioned by repository and worktree", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-state-paths-repo-"));
    const stateRoot = mkdtempSync(join(tmpdir(), "archctx-state-root-"));
    try {
      const paths = runtimeStatePaths(root, { ARCHCONTEXT_STATE_DIR: stateRoot });
      expect(paths.source).toBe("environment");
      expect(paths.stateRoot).toBe(stateRoot);
      expect(paths.storageRepositoryId).toMatch(/^repo\.[0-9a-f]{16}$/);
      expect(paths.storageWorkspaceId).toMatch(/^ws\.[0-9a-f]{16}$/);
      expect(paths.repositoryId).toMatch(/^repo\.[0-9a-f]{16}$/);
      expect(paths.workspaceId).toMatch(/^ws\.[0-9a-f]{16}$/);
      expect(paths.repositoryId).toBe(paths.storageRepositoryId);
      expect(paths.workspaceId).toBe(paths.storageWorkspaceId);
      expect(paths.localStorePath).toBe(join(paths.workspaceStateDir, "local-cache-v2.sqlite"));
      expect(paths.daemonConnectionPath).toBe(join(paths.workspaceStateDir, "archctxd.json"));
      expect(paths.legacyLocalStorePath).toBe(join(paths.repositoryRoot, ".archcontext", ".local", "runtime.sqlite"));
      expect(paths.localStorePath.startsWith(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

test("runtime state paths use Git common-dir for linked worktrees and worktree root for workspace identity", () => {
    const workspace = mkdtempSync(join(tmpdir(), "archctx-state-git-worktrees-"));
    const repo = join(workspace, "repo");
    const linked = join(workspace, "repo-linked");
    const stateRoot = join(workspace, "state");
    try {
      createCommittedGitRepo(repo);
      git(repo, "worktree", "add", "-b", "linked-fixture", linked);

      const primary = runtimeStatePaths(repo, { ARCHCONTEXT_STATE_DIR: stateRoot });
      const linkedPaths = runtimeStatePaths(linked, { ARCHCONTEXT_STATE_DIR: stateRoot });
      expect(primary.storageRepositoryId).toBe(linkedPaths.storageRepositoryId);
      expect(primary.repositoryAnchor).toBe(linkedPaths.repositoryAnchor);
      expect(primary.storageWorkspaceId).not.toBe(linkedPaths.storageWorkspaceId);
      expect(primary.workspaceStateDir).not.toBe(linkedPaths.workspaceStateDir);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

test("runtime state paths collapse monorepo subdirectories and isolate sibling repositories", () => {
    const workspace = mkdtempSync(join(tmpdir(), "archctx-state-git-roots-"));
    const repo = join(workspace, "repo");
    const sibling = join(workspace, "sibling");
    const stateRoot = join(workspace, "state");
    try {
      createCommittedGitRepo(repo);
      mkdirSync(join(repo, "packages", "web"), { recursive: true });
      createCommittedGitRepo(sibling);

      const rootPaths = runtimeStatePaths(repo, { ARCHCONTEXT_STATE_DIR: stateRoot });
      const subdirPaths = runtimeStatePaths(join(repo, "packages", "web"), { ARCHCONTEXT_STATE_DIR: stateRoot });
      const siblingPaths = runtimeStatePaths(sibling, { ARCHCONTEXT_STATE_DIR: stateRoot });
      expect(subdirPaths.repositoryRoot).toBe(rootPaths.repositoryRoot);
      expect(subdirPaths.storageRepositoryId).toBe(rootPaths.storageRepositoryId);
      expect(subdirPaths.storageWorkspaceId).toBe(rootPaths.storageWorkspaceId);
      expect(siblingPaths.storageRepositoryId).not.toBe(rootPaths.storageRepositoryId);
      expect(siblingPaths.workspaceStateDir).not.toBe(rootPaths.workspaceStateDir);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("keeps adjacent checkouts separated when a directory name ends with whitespace", () => {
    const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-state-trailing-ws-")));
    const plain = join(workspace, "project");
    const trailing = join(workspace, "project ");
    const stateRoot = join(workspace, "state");
    try {
      createCommittedGitRepo(plain);
      createCommittedGitRepo(trailing);

      const plainPaths = runtimeStatePaths(plain, { ARCHCONTEXT_STATE_DIR: stateRoot });
      const trailingPaths = runtimeStatePaths(trailing, { ARCHCONTEXT_STATE_DIR: stateRoot });
      expect(plainPaths.repositoryRoot).toBe(plain);
      expect(trailingPaths.repositoryRoot).toBe(trailing);
      expect(trailingPaths.storageRepositoryId).not.toBe(plainPaths.storageRepositoryId);
      expect(trailingPaths.workspaceStateDir).not.toBe(plainPaths.workspaceStateDir);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

test("cached repository lookups notice a nested repository", () => {
  const outer = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-state-paths-cache-")));
  try {
    git(outer, "init", "-q");
    const inner = join(outer, "sub");
    mkdirSync(inner);
    expect(runtimeStatePaths(inner, {}).repositoryRoot).toBe(outer);
    expect(runtimeStatePaths(inner, {}).repositoryRoot).toBe(outer);
    git(inner, "init", "-q");
    expect(runtimeStatePaths(inner, {}).repositoryRoot).toBe(inner);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("a linked worktree path reused for another repository does not keep the old common dir", () => {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-state-paths-reuse-")));
  try {
    const primary = join(scratch, "primary");
    const linked = join(scratch, "linked");
    mkdirSync(primary);
    git(primary, "init", "-q");
    git(primary, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "init");
    git(primary, "worktree", "add", "-q", "--detach", linked);
    const before = runtimeStatePaths(linked, {});
    expect(before.repositoryAnchor).toBe(join(primary, ".git"));
    git(primary, "worktree", "remove", "--force", linked);
    mkdirSync(linked);
    git(linked, "init", "-q");
    const after = runtimeStatePaths(linked, {});
    expect(after.repositoryAnchor).toBe(join(linked, ".git"));
    expect(after.storageRepositoryId).not.toBe(before.storageRepositoryId);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
