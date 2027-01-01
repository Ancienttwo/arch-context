import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { digestJson, isCanonicalRepoRelativePosixPath, isRepoRelativePosixPath, stableId, type Json } from "@archcontext/contracts";

export interface RepositoryBinding {
  repositoryId: string;
  root: string;
  headSha: string;
  worktreeDigest: string;
}

export interface WorktreeDigestOptions {
  ignore?: string[];
}

export interface GitTrackedTreeEntry {
  mode: string;
  type: "blob" | "tree" | "commit";
  objectId: string;
  path: string;
}

export interface ReviewWorktreeDigestInput {
  repositoryNumericId: number;
  headSha: string;
  headTreeOid: string;
  trackedTree: GitTrackedTreeEntry[];
  sparseScope?: string[];
}

const DEFAULT_IGNORES = new Set([
  ".git",
  ".codegraph",
  "node_modules",
  "coverage",
  "artifacts",
  "_ops",
  "_ref",
  ".archcontext/.local",
  ".claude/.session-id",
  ".claude/.trace.jsonl",
  ".DS_Store"
]);

export function repositoryFingerprint(root: string): string {
  const normalized = canonicalRepositoryRoot(root);
  return `repo.${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

export function canonicalRepositoryRoot(root: string): string {
  const resolved = resolve(root);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function normalizeDottedId(value: string): string {
  return value
    .split(".")
    .map((part) => stableId(part))
    .filter(Boolean)
    .join(".");
}

export interface ContainedWorktreeFile {
  canonicalPath: string;
  dev: bigint;
  ino: bigint;
}

export interface ContainedWorktreeCheckOptions {
  canonicalRoot?: string;
  verifiedDirectories?: Map<string, boolean>;
}

export class WorktreeCheckoutBoundaryError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string
  ) {
    super(`Worktree path outside canonical checkout (${reason}): ${path}`);
    this.name = "WorktreeCheckoutBoundaryError";
  }
}

function isStrictlyInsideRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveExistingCanonicalRoot(root: string): string {
  return realpathSync.native(resolve(root));
}

/**
 * Verifies that `path` is a canonical repo-relative POSIX path to an existing regular file under
 * the canonical checkout root, with no symlinked or redirected parent directories and no final
 * symlink. Throws `WorktreeCheckoutBoundaryError` when the path is out of scope or traverses a
 * symlink, and lets `ENOENT` propagate for missing paths that stayed inside the checkout.
 */
export function resolveContainedWorktreeFile(
  root: string,
  path: string,
  options: ContainedWorktreeCheckOptions = {}
): ContainedWorktreeFile {
  if (!isCanonicalRepoRelativePosixPath(path)) {
    throw new WorktreeCheckoutBoundaryError(path, "invalid-repo-relative-path");
  }
  const canonicalRoot = options.canonicalRoot ?? resolveExistingCanonicalRoot(root);
  const verifiedDirectories = options.verifiedDirectories;
  const segments = path.split("/");

  for (let index = 0; index < segments.length - 1; index += 1) {
    const prefix = segments.slice(0, index + 1).join("/");
    const cached = verifiedDirectories?.get(prefix);
    if (cached === true) continue;
    if (cached === false) {
      throw new WorktreeCheckoutBoundaryError(path, "redirected-parent-directory");
    }
    const dirPath = join(canonicalRoot, ...segments.slice(0, index + 1));
    const dirStat = lstatSync(dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      verifiedDirectories?.set(prefix, false);
      throw new WorktreeCheckoutBoundaryError(path, dirStat.isSymbolicLink() ? "symlink-parent-directory" : "non-directory-parent");
    }
    const canonicalDir = realpathSync.native(dirPath);
    if (!isStrictlyInsideRoot(canonicalRoot, canonicalDir)) {
      verifiedDirectories?.set(prefix, false);
      throw new WorktreeCheckoutBoundaryError(path, "parent-escapes-checkout");
    }
    verifiedDirectories?.set(prefix, true);
  }

  const filePath = join(canonicalRoot, ...segments);
  const fileStat = lstatSync(filePath, { bigint: true });
  if (fileStat.isSymbolicLink()) {
    throw new WorktreeCheckoutBoundaryError(path, "symlink-file");
  }
  if (!fileStat.isFile()) {
    throw new WorktreeCheckoutBoundaryError(path, "non-regular-file");
  }
  // Every parent directory is already canonicalized and non-symlink, and lstatSync proved the
  // final entry is a regular file. Avoid realpathSync.native on the file itself: under Bun on
  // macOS it opens the file (O_RDONLY + F_GETPATH) and throws EACCES on mode 0o000 files.
  if (!isStrictlyInsideRoot(canonicalRoot, filePath)) {
    throw new WorktreeCheckoutBoundaryError(path, "file-escapes-checkout");
  }
  return { canonicalPath: filePath, dev: fileStat.dev, ino: fileStat.ino };
}

/**
 * Returns `true` only when `path` resolves to an existing regular file strictly inside the
 * canonical checkout root without traversing any symlinked or redirected directory. Out-of-scope,
 * symlinked, missing, or non-regular entries return `false`.
 */
export function isContainedWorktreeFile(
  root: string,
  path: string,
  options: ContainedWorktreeCheckOptions = {}
): boolean {
  try {
    resolveContainedWorktreeFile(root, path, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Digest of the worktree files a precondition binds. `files` is the repository's Git-visible
 * universe (tracked plus untracked, non-ignored regular files), listed by the local runtime's Git
 * adapter (`listGitVisibleFiles`); core never walks the filesystem for it, so a gitignored tree — a
 * nested `node_modules`, build output, a desktop worktree — can never move the digest. The fixed
 * ignores and `options.ignore` exclude further paths from that universe. A tracked file deleted
 * locally is absent from the listing, so the deletion still changes the digest.
 *
 * Every non-ignored entry is independently verified for canonical checkout containment across all
 * parent directories and opened without following symlinks; out-of-scope, symlinked, or redirected
 * paths fail closed with `WorktreeCheckoutBoundaryError`.
 */
export function computeWorktreeDigest(root: string, files: readonly string[], options: WorktreeDigestOptions = {}): string {
  const paths = worktreeDigestPaths(files, options);
  if (paths.length === 0) return digestJson([]);
  const canonicalRoot = resolveExistingCanonicalRoot(root);
  const verifiedDirectories = new Map<string, boolean>();
  return digestJson(paths.map((path) => readWorktreeDigestEntry(canonicalRoot, path, verifiedDirectories)));
}

/** Hashes two views of one worktree, reusing the content hash for files shared by both. */
export function computeWorktreeDigests(
  root: string,
  gitVisibleFiles: readonly string[],
  secondView: { files: readonly string[]; options: WorktreeDigestOptions }
): [string, string] {
  const firstPaths = worktreeDigestPaths(gitVisibleFiles, {});
  const secondPaths = worktreeDigestPaths(secondView.files, secondView.options);
  const canonicalRoot = firstPaths.length > 0 || secondPaths.length > 0 ? resolveExistingCanonicalRoot(root) : undefined;
  const verifiedDirectories = new Map<string, boolean>();
  const entries = new Map<string, ReturnType<typeof readWorktreeDigestEntry>>();
  const digest = (paths: string[]) => digestJson(paths.map((path) => {
    const existing = entries.get(path);
    if (existing) return existing;
    const entry = readWorktreeDigestEntry(canonicalRoot!, path, verifiedDirectories);
    entries.set(path, entry);
    return entry;
  }));
  return [digest(firstPaths), digest(secondPaths)];
}

/** The exact path membership of the worktree digest; readers can bind facts to this same set without reading private paths. */
export function worktreeDigestPaths(files: readonly string[], options: WorktreeDigestOptions = {}): string[] {
  // An untyped caller that omits the listing must fail, never digest an empty universe.
  if (!Array.isArray(files)) throw new TypeError("computeWorktreeDigest requires the Git-visible file list");
  // Hook output changes between preview and apply; harness policy remains part of the binding.
  const ignore = [
    ...DEFAULT_IGNORES,
    ".ai/harness/checks",
    ".ai/harness/evidence",
    ".ai/harness/runs",
    ...(options.ignore ?? [])
  ];
  return [...new Set(files)]
    .filter((path) => !ignore.some((pattern) => path === pattern || path.startsWith(`${pattern}/`)))
    .sort();
}

function readWorktreeDigestEntry(canonicalRoot: string, path: string, verifiedDirectories: Map<string, boolean>) {
  const checked = resolveContainedWorktreeFile(canonicalRoot, path, { canonicalRoot, verifiedDirectories });
  let fd: number;
  try {
    fd = openSync(checked.canonicalPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new WorktreeCheckoutBoundaryError(path, "symlink-file");
    }
    throw error;
  }
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) {
      throw new WorktreeCheckoutBoundaryError(path, "file-identity-changed");
    }
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  return {
    path,
    size: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex")
  };
}

export function computeReviewWorktreeDigest(input: ReviewWorktreeDigestInput): string {
  const trackedTree = input.trackedTree
    .map((entry) => ({
      mode: entry.mode,
      type: entry.type,
      objectId: entry.objectId,
      path: entry.path
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return digestJson({
    schemaVersion: "archcontext.review-worktree-digest/v1",
    repositoryNumericId: input.repositoryNumericId,
    headSha: input.headSha,
    headTreeOid: input.headTreeOid,
    sparseScope: [...(input.sparseScope ?? [])].sort(),
    trackedTree
  } as unknown as Json);
}

/** `files` is the Git-visible universe of `root`, as `computeWorktreeDigest` takes it. */
export function bindRepository(root: string, headSha: string, files: readonly string[]): RepositoryBinding {
  const canonicalRoot = canonicalRepositoryRoot(root);
  return {
    repositoryId: repositoryFingerprint(canonicalRoot),
    root: canonicalRoot,
    headSha,
    worktreeDigest: computeWorktreeDigest(canonicalRoot, files)
  };
}

export function assertRepoRelativePath(path: string): void {
  if (!isRepoRelativePosixPath(path)) {
    throw new Error(`Repository path must be relative POSIX path: ${path}`);
  }
}

export function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}
