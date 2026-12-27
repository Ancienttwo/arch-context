import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

export const ARCHCONTEXT_STATE_DIR_ENV = "ARCHCONTEXT_STATE_DIR";

export const ARCHCONTEXT_LOCAL_STORE_PATH_ENV = "ARCHCONTEXT_LOCAL_STORE_PATH";

export interface RuntimeStatePaths {
  schemaVersion: "archcontext.runtime-state-paths/v1";
  stateRoot: string;
  source: "os-user-data" | "environment";
  repositoryRoot: string;
  repositoryAnchor: string;
  workspaceAnchor: string;
  storageRepositoryId: string;
  storageWorkspaceId: string;
  /** @deprecated Use storageRepositoryId for runtime-state storage partition identity. */
  repositoryId: string;
  /** @deprecated Use storageWorkspaceId for runtime-state storage partition identity. */
  workspaceId: string;
  repositoryStateDir: string;
  workspaceStateDir: string;
  sharedCacheDir: string;
  localStorePath: string;
  daemonDir: string;
  daemonConnectionPath: string;
  daemonLockPath: string;
  daemonLogPath: string;
  daemonSocketPath: string;
  legacyControlDir: string;
  legacyLocalStorePath: string;
}

export function defaultArchContextStateRoot(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir()
): { path: string; source: "os-user-data" | "environment" } {
  const override = env[ARCHCONTEXT_STATE_DIR_ENV];
  if (override) return { path: resolve(override), source: "environment" };
  if (platform === "darwin") return { path: join(home, "Library", "Application Support", "ArchContext"), source: "os-user-data" };
  if (platform === "win32") return { path: join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "ArchContext"), source: "os-user-data" };
  return { path: join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "archcontext"), source: "os-user-data" };
}

export function runtimeStatePaths(root = process.cwd(), env: Record<string, string | undefined> = process.env): RuntimeStatePaths {
  const repositoryRoot = cachedRepositoryToplevel(root) ?? root;
  const canonicalRepositoryRoot = canonicalPath(repositoryRoot);
  const gitCommonDir = cachedGitCommonDir(canonicalRepositoryRoot);
  const repositoryAnchor = canonicalPath(gitCommonDir ? resolveMaybeRelative(canonicalRepositoryRoot, gitCommonDir) : canonicalRepositoryRoot);
  const workspaceAnchor = canonicalRepositoryRoot;
  const storageRepositoryId = stableStorageId("repo", repositoryAnchor);
  const storageWorkspaceId = stableStorageId("ws", workspaceAnchor);
  const stateRoot = defaultArchContextStateRoot(env);
  const repositoryStateDir = join(stateRoot.path, REPOSITORIES_DIR, storageRepositoryId);
  const workspaceStateDir = join(repositoryStateDir, WORKTREES_DIR, storageWorkspaceId);
  const legacyControlDir = resolve(canonicalRepositoryRoot, ".archcontext", ".local");
  return {
    schemaVersion: "archcontext.runtime-state-paths/v1",
    stateRoot: stateRoot.path,
    source: stateRoot.source,
    repositoryRoot: canonicalRepositoryRoot,
    repositoryAnchor,
    workspaceAnchor,
    storageRepositoryId,
    storageWorkspaceId,
    repositoryId: storageRepositoryId,
    workspaceId: storageWorkspaceId,
    repositoryStateDir,
    workspaceStateDir,
    sharedCacheDir: join(repositoryStateDir, "shared", "cache"),
    localStorePath: localStorePathOverride(env) ?? join(workspaceStateDir, LOCAL_CACHE_STORE_FILE),
    ...daemonControlPaths(stateRoot.path),
    legacyControlDir,
    legacyLocalStorePath: join(legacyControlDir, "runtime.sqlite")
  };
}

const REPOSITORIES_DIR = "repositories";
const LOCAL_CACHE_STORE_FILE = "local-cache-v2.sqlite";
export const CODE_FACTS_STORE_FILE = "code-facts.sqlite";

/** The ARCHCONTEXT_LOCAL_STORE_PATH override as an absolute path, resolved once against the current directory. */
function localStorePathOverride(env: Record<string, string | undefined>): string | undefined {
  const override = env[ARCHCONTEXT_LOCAL_STORE_PATH_ENV];
  return override ? resolve(override) : undefined;
}

/** The local cache store path of every workspace state directory of `stateRoot`. */
export function localCacheStorePaths(stateRoot: string): string[] {
  const paths: string[] = [];
  const repositoriesDir = join(stateRoot, REPOSITORIES_DIR);
  for (const repository of safeReaddir(repositoriesDir)) {
    const worktreesDir = join(repositoriesDir, repository, WORKTREES_DIR);
    for (const workspace of safeReaddir(worktreesDir)) paths.push(join(worktreesDir, workspace, LOCAL_CACHE_STORE_FILE));
  }
  return paths.sort();
}

/** The repository code-facts stores under a state root (`repositories/<id>/code-facts.sqlite`). */
export function codeFactsStorePaths(stateRoot: string): string[] {
  const repositoriesDir = join(stateRoot, REPOSITORIES_DIR);
  return safeReaddir(repositoriesDir).map((repository) => join(repositoriesDir, repository, CODE_FACTS_STORE_FILE)).sort();
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  }
}
const WORKTREES_DIR = "worktrees";
const DAEMON_DIR = "daemon";
const POSIX_SOCKET_MAX_BYTES = 100;

/**
 * The machine-wide singleton daemon control files under `<stateRoot>/daemon/` plus the socket
 * name. POSIX: `archctxd.sock` in the private daemon directory, or a per-user name in a temp
 * directory when that path is too long. Windows: the pipe-name prefix `\\.\pipe\archctxd-<hash>`;
 * the daemon adds a random suffix and publishes the full name in its connection file.
 */
export function daemonControlPaths(
  stateRoot: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.()
): Pick<RuntimeStatePaths, "daemonDir" | "daemonConnectionPath" | "daemonLockPath" | "daemonLogPath" | "daemonSocketPath"> {
  const resolvedStateRoot = resolve(stateRoot);
  const daemonDir = join(resolvedStateRoot, DAEMON_DIR);
  const stateHash = createHash("sha256").update(canonicalExistingAncestorPath(resolvedStateRoot)).digest("hex").slice(0, 16);
  const daemonSocketPath = platform === "win32"
    ? `\\\\.\\pipe\\archctxd-${stateHash}`
    : resolvePosixDaemonSocketPath(daemonDir, stateHash, uid);
  return {
    daemonDir,
    daemonConnectionPath: join(daemonDir, "archctxd.json"),
    daemonLockPath: join(daemonDir, "archctxd.lockdb"),
    daemonLogPath: join(daemonDir, "archctxd.log"),
    daemonSocketPath
  };
}

function resolvePosixDaemonSocketPath(daemonDir: string, stateHash: string, uid: number | undefined): string {
  const preferred = join(daemonDir, "archctxd.sock");
  if (Buffer.byteLength(preferred, "utf8") <= POSIX_SOCKET_MAX_BYTES) return preferred;
  // A temp directory is shared by local users: the uid separates their names, and the daemon and
  // client refuse a socket that another user owns.
  if (uid === undefined) throw new Error("a POSIX daemon socket path requires a user id");
  const name = `archctxd-${uid}-${stateHash}.sock`;
  const fallback = join(tmpdir(), name);
  if (Buffer.byteLength(fallback, "utf8") <= POSIX_SOCKET_MAX_BYTES) return fallback;
  return `/tmp/${name}`;
}

function canonicalExistingAncestorPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  const missingTail: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolved;
    missingTail.unshift(basename(current));
    current = parent;
  }
  let base: string;
  try {
    base = realpathSync.native(current);
  } catch {
    base = current;
  }
  return missingTail.length === 0 ? base : join(base, ...missingTail);
}

/**
 * Every workspace state directory under `stateRoot`, as `runtimeStatePaths` lays them out. Needs no
 * worktree: a daemon whose worktree was deleted still has its state directory here (#322).
 */
export function listWorkspaceStateDirs(stateRoot: string): Array<{ storageRepositoryId: string; storageWorkspaceId: string; workspaceStateDir: string }> {
  return listDirectoryNames(join(stateRoot, REPOSITORIES_DIR)).flatMap((storageRepositoryId) =>
    listDirectoryNames(join(stateRoot, REPOSITORIES_DIR, storageRepositoryId, WORKTREES_DIR)).map((storageWorkspaceId) => ({
      storageRepositoryId,
      storageWorkspaceId,
      workspaceStateDir: join(stateRoot, REPOSITORIES_DIR, storageRepositoryId, WORKTREES_DIR, storageWorkspaceId)
    }))
  );
}

function listDirectoryNames(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function stripTrailingLineEnding(value: string): string {
  return process.platform === "win32" ? value.replace(/\r?\n$/, "") : value.replace(/\n$/, "");
}

async function readGitPathAsync(root: string, args: string[]): Promise<string | undefined> {
  try {
    const value = stripTrailingLineEnding((await promisify(execFile)("git", args, { cwd: root, encoding: "utf8", windowsHide: true })).stdout);
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function readGitPath(root: string, args: string[]): string | undefined {
  try {
    const value = stripTrailingLineEnding(execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }));
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function resolveMaybeRelative(base: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(base, path);
}

/** One spelling per existing path: symlinks and, on case-insensitive volumes, letter case are resolved. */
export function canonicalPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function stableStorageId(prefix: "repo" | "ws", value: string): string {
  return `${prefix}.${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
}

/**
 * One CLI command resolves its state paths several times, and each `git rev-parse` costs 80-100 ms
 * on Windows. Successful answers are kept for the process and re-checked against the file system
 * before reuse: the root must still hold `.git`, and no directory between the start and the root may
 * have gained its own `.git` (a nested repository). Failures are not kept.
 */
const toplevelCache = new Map<string, string>();
const commonDirCache = new Map<string, { value: string; gitEntry: string }>();

function cachedRepositoryToplevel(start: string): string | undefined {
  const key = resolve(start);
  const cached = validCachedToplevel(key);
  if (cached !== undefined) return cached;
  const value = readGitPath(start, ["rev-parse", "--show-toplevel"]);
  if (value !== undefined) toplevelCache.set(key, value);
  return value;
}

function validCachedToplevel(key: string): string | undefined {
  const cached = toplevelCache.get(key);
  if (cached !== undefined && toplevelStillValid(key, cached)) return cached;
  toplevelCache.delete(key);
  return undefined;
}

/**
 * Resolves the repository identity that `runtimeStatePaths(root)` reads from Git, without blocking
 * the event loop, and keeps it in the same caches: a long-lived process that serves many worktrees
 * then resolves each one's state paths with no Git process on its event loop.
 */
export async function prefetchRuntimeStatePaths(root: string): Promise<void> {
  const key = resolve(root);
  let toplevel = validCachedToplevel(key);
  if (toplevel === undefined) {
    toplevel = await readGitPathAsync(root, ["rev-parse", "--show-toplevel"]);
    if (toplevel === undefined) return;
    toplevelCache.set(key, toplevel);
  }
  const repositoryRoot = canonicalPath(toplevel);
  const gitEntry = gitEntryIdentity(repositoryRoot);
  if (gitEntry === undefined || validCachedGitCommonDir(repositoryRoot, gitEntry) !== undefined) return;
  const value = await readGitPathAsync(repositoryRoot, ["rev-parse", "--git-common-dir"]);
  if (value !== undefined) commonDirCache.set(repositoryRoot, { value, gitEntry });
}

function toplevelStillValid(start: string, toplevel: string): boolean {
  const top = canonicalPath(toplevel);
  if (!existsSync(join(top, ".git"))) return false;
  for (let dir = canonicalPath(start); dir !== top; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return false;
    if (dirname(dir) === dir) return false;
  }
  return true;
}

function cachedGitCommonDir(repositoryRoot: string): string | undefined {
  const gitEntry = gitEntryIdentity(repositoryRoot);
  const cached = validCachedGitCommonDir(repositoryRoot, gitEntry);
  if (cached !== undefined) return cached;
  const value = readGitPath(repositoryRoot, ["rev-parse", "--git-common-dir"]);
  if (value !== undefined && gitEntry !== undefined) commonDirCache.set(repositoryRoot, { value, gitEntry });
  return value;
}

function validCachedGitCommonDir(repositoryRoot: string, gitEntry: string | undefined): string | undefined {
  const cached = commonDirCache.get(repositoryRoot);
  if (cached !== undefined && gitEntry !== undefined && cached.gitEntry === gitEntry
    && existsSync(resolveMaybeRelative(repositoryRoot, cached.value))) return cached.value;
  commonDirCache.delete(repositoryRoot);
  return undefined;
}

/**
 * Identifies the checkout's `.git`: a linked worktree's `.git` file by its `gitdir:` text, a
 * repository's `.git` directory by device and inode. A worktree path reused for another repository
 * gets a different identity, so its cached common dir is not reused.
 */
function gitEntryIdentity(repositoryRoot: string): string | undefined {
  const path = join(repositoryRoot, ".git");
  try {
    const stat = statSync(path);
    if (stat.isFile()) return `file:${readFileSync(path, "utf8").trim()}`;
    return `dir:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  } catch {
    return undefined;
  }
}
