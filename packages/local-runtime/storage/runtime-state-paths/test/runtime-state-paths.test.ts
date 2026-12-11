import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createCommittedGitRepo, git } from "../../local-store-sqlite/test/git-fixtures";
import { daemonControlPaths, localCacheStorePaths, runtimeStatePaths } from "../src/index";

describe("runtime state paths", () => {
test("runtime state paths use an OS/user-data root with singleton daemon paths and repo/worktree partitions", () => {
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
      expect(paths.daemonDir).toBe(join(paths.stateRoot, "daemon"));
      expect(paths.daemonConnectionPath).toBe(join(paths.stateRoot, "daemon", "archctxd.json"));
      expect(paths.daemonLockPath).toBe(join(paths.stateRoot, "daemon", "archctxd.lock"));
      expect(paths.daemonLogPath).toBe(join(paths.stateRoot, "daemon", "archctxd.log"));
      if (process.platform === "win32") {
        expect(paths.daemonSocketPath).toMatch(/^\\\\\.\\pipe\\archctxd-[0-9a-f]{16}$/);
      } else {
        expect(paths.daemonSocketPath).toBe(join(paths.stateRoot, "daemon", "archctxd.sock"));
      }
      expect(paths.legacyLocalStorePath).toBe(join(paths.repositoryRoot, ".archcontext", ".local", "runtime.sqlite"));
      expect(paths.localStorePath.startsWith(root)).toBe(false);
      expect(localCacheStorePaths(stateRoot, {})).toEqual([]);
      mkdirSync(paths.workspaceStateDir, { recursive: true });
      expect(localCacheStorePaths(stateRoot, {})).toEqual([paths.localStorePath]);

      // A relative store override resolves once, against the current directory, to an absolute path.
      const relative = runtimeStatePaths(root, { ARCHCONTEXT_STATE_DIR: stateRoot, ARCHCONTEXT_LOCAL_STORE_PATH: join("cache", "store.sqlite") });
      expect(relative.localStorePath).toBe(join(process.cwd(), "cache", "store.sqlite"));
      expect(localCacheStorePaths(stateRoot, { ARCHCONTEXT_LOCAL_STORE_PATH: join("cache", "store.sqlite") })).toEqual([relative.localStorePath, paths.localStorePath].sort());

      const winPaths = daemonControlPaths(stateRoot, "win32");
      expect(winPaths.daemonSocketPath).toMatch(/^\\\\\.\\pipe\\archctxd-[0-9a-f]{16}$/);
      const posixPaths = daemonControlPaths(stateRoot, "linux");
      expect(posixPaths.daemonSocketPath).toBe(join(stateRoot, "daemon", "archctxd.sock"));
      const longStateRoot = join(stateRoot, "nested-".repeat(20) + "deep");
      const longPosix = daemonControlPaths(longStateRoot, "darwin", 4242);
      expect(Buffer.byteLength(longPosix.daemonSocketPath, "utf8")).toBeLessThanOrEqual(100);
      expect(basename(longPosix.daemonSocketPath)).toMatch(/^archctxd-4242-[0-9a-f]{16}\.sock$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

test("runtime state paths share singleton daemon control paths and per-repo state across linked worktrees", () => {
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
      expect(primary.repositoryStateDir).toBe(linkedPaths.repositoryStateDir);
      expect(primary.storageWorkspaceId).not.toBe(linkedPaths.storageWorkspaceId);
      expect(primary.workspaceStateDir).not.toBe(linkedPaths.workspaceStateDir);
      expect(primary.daemonConnectionPath).toBe(linkedPaths.daemonConnectionPath);
      expect(primary.daemonLockPath).toBe(linkedPaths.daemonLockPath);
      expect(primary.daemonLogPath).toBe(linkedPaths.daemonLogPath);
      expect(primary.daemonSocketPath).toBe(linkedPaths.daemonSocketPath);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

test("runtime state paths collapse monorepo subdirectories and isolate sibling repositories while sharing singleton daemon", () => {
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
      expect(siblingPaths.daemonConnectionPath).toBe(rootPaths.daemonConnectionPath);
      expect(siblingPaths.daemonSocketPath).toBe(rootPaths.daemonSocketPath);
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
