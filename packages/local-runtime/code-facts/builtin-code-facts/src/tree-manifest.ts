import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ARCHCONTEXT_CODE_FACTS_VERSION,
  digestJson,
  isRepoRelativePosixPath,
  type CodeFactsLanguageV1,
  type CodeFactsProviderIdV1,
  type ExtractedBlobFactsV1,
  type GitOidMappingV1,
  type Json
} from "@archcontext/contracts";
import {
  EXTRACTION_VERSION,
  MAX_EXTRACTION_SOURCE_BYTES,
  countSourceLines,
  extractBlobFactsForLanguage,
  extractBlobFactsForLanguageSync,
  isCodeFactsGrammarLoaded,
  languageForPath,
  measureSourceBlob,
  oversizeSourceStamp
} from "../../code-facts-extractor/src/index";
import {
  CodeFactsBlobStore,
  defaultCodeFactsStorePath,
  type BlobFactKeyV1,
  type TreeBlobEntryV1
} from "../../code-facts-store/src/index";
import {
  decodeUtf8,
  readGitBlobTree,
  readGitBlobs,
  readHeadSha,
  readHeadShaAsync,
  readOnlyGit,
  readOnlyGitAsync,
  resolveNativeGitSnapshot,
  type GitBlobDecodeLimits,
  type GitBlobRequest
} from "../../../storage/git-adapter/src/index";
import { canonicalPath } from "../../../storage/runtime-state-paths/src/index";

export const ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV = "ARCHCONTEXT_CODE_FACTS_PROVIDER";

/** Prune superseded or expired blobs automatically once `code-facts.sqlite` exceeds 256 MiB (ADR-0059 §2.2). */
export const AUTO_PRUNE_STORE_BYTES = 256 * 1024 * 1024;

const STREAM_CHUNK_MAX_FILES = 256;
const STREAM_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
const BATCH_CHECK_CHUNK_SIZE = 1_000;
const TREE_LISTING_MAX_BYTES = 256 * 1024 * 1024;
const CONFIG_FILE_MAX_BYTES = 2 * 1024 * 1024;

const STREAM_BLOB_LIMITS: GitBlobDecodeLimits = {
  fileBytes: MAX_EXTRACTION_SOURCE_BYTES,
  inputBytes: STREAM_CHUNK_MAX_BYTES + MAX_EXTRACTION_SOURCE_BYTES,
  responseBytes: STREAM_CHUNK_MAX_BYTES + MAX_EXTRACTION_SOURCE_BYTES + 256 * 1024
};

export function resolveCodeFactsProviderId(
  _env: Record<string, string | undefined> = process.env
): CodeFactsProviderIdV1 {
  return "builtin";
}

export interface TreeSourceBlobEntryV1 extends TreeBlobEntryV1 {
  byteLength: number;
  lineCount: number | null;
  oversize: boolean;
  gitOid: string | null;
}

export interface BuiltinTreeManifestV1 {
  readonly source: "ref" | "worktree";
  readonly root: string;
  readonly commitSha: string;
  readonly treeOid: string | null;
  /** All regular/executable Git-visible repo-relative POSIX paths in the tree or worktree. */
  readonly visiblePaths: ReadonlySet<string>;
  /** Supported-language UTF-8 source entries (plus `oversize` stamps) sorted by `path`. */
  readonly entries: readonly TreeSourceBlobEntryV1[];
  /** Supported-language paths skipped due to invalid UTF-8 bytes (fail-closed `unknown`). */
  readonly unindexedSupportedPaths: ReadonlySet<string>;
  /** Deterministic content-addressed tree digest (`ADR-0059` §3.1). */
  readonly treeFactsDigest: string;
  /** Reads a UTF-8 text/config file (`package.json`, `go.mod`, `Cargo.toml`) without checkout writes. */
  readTextFile(repoPath: string): string | undefined;
}

interface PendingBlobSource {
  language: CodeFactsLanguageV1;
  blobSha256: string;
  byteLength: number;
  lineCount: number;
  oversize: boolean;
  gitOid: string | null;
  bytes: Uint8Array | null;
}

export interface BuiltinTreeManifestBuildResult {
  manifest: BuiltinTreeManifestV1;
  newOidMappings: GitOidMappingV1[];
  pendingBlobs: Map<string, PendingBlobSource>;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeTreeFactsDigest(entries: readonly TreeBlobEntryV1[]): string {
  const canonicalRows = [...entries]
    .sort((a, b) => compareText(a.path, b.path))
    .map((entry) => [entry.path, entry.blobSha256, entry.language, EXTRACTION_VERSION]);
  return digestJson(canonicalRows as unknown as Json);
}

function batchCheckSizes(root: string, objectIds: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (let offset = 0; offset < objectIds.length; offset += BATCH_CHECK_CHUNK_SIZE) {
    const chunk = objectIds.slice(offset, offset + BATCH_CHECK_CHUNK_SIZE);
    const out = decodeUtf8(
      readOnlyGit(root, "cat-file", ["--batch-check"], {
        input: `${chunk.join("\n")}\n`,
        maxBytes: Math.max(64 * 1024, chunk.length * 128)
      })
    );
    const lines = out.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.length !== chunk.length) {
      throw new Error("git-cat-file-batch-check-count-mismatch");
    }
    for (let i = 0; i < chunk.length; i += 1) {
      const m = /^([a-f0-9]+) blob (0|[1-9]\d*)$/.exec(lines[i]!);
      if (!m || m[1] !== chunk[i]) {
        throw new Error("git-cat-file-batch-check-header-mismatch");
      }
      sizes.set(chunk[i]!, Number(m[2]));
    }
  }
  return sizes;
}

interface StreamedGitBlobMeasurement {
  gitOid: string;
  blobSha256: string;
  byteLength: number;
  lineCount: number;
  oversize: boolean;
  utf8Valid: boolean;
  bytes: Uint8Array | null;
}

/**
 * Streams requested Git blob OIDs in bounded `git cat-file --batch` chunks without touching any
 * worktree file. Blobs exceeding `MAX_EXTRACTION_SOURCE_BYTES` receive the deterministic oversize
 * stamp from `--batch-check` metadata without streaming megabytes into memory.
 */
export function streamGitBlobsChunked(
  root: string,
  requests: readonly { objectId: string; byteLength: number | null }[]
): Map<string, StreamedGitBlobMeasurement> {
  const byOid = new Map<string, number | null>();
  for (const req of requests) {
    if (!byOid.has(req.objectId) || byOid.get(req.objectId) === null) {
      byOid.set(req.objectId, req.byteLength);
    }
  }
  if (byOid.size === 0) return new Map();

  const unknownSizeOids = [...byOid.entries()]
    .filter(([, size]) => size === null)
    .map(([oid]) => oid);
  if (unknownSizeOids.length > 0) {
    const resolvedSizes = batchCheckSizes(root, unknownSizeOids);
    for (const [oid, size] of resolvedSizes) {
      byOid.set(oid, size);
    }
  }

  const out = new Map<string, StreamedGitBlobMeasurement>();
  const toRead: { objectId: string; byteLength: number }[] = [];

  for (const [oid, maybeSize] of byOid) {
    const size = maybeSize ?? 0;
    if (size > MAX_EXTRACTION_SOURCE_BYTES) {
      out.set(oid, {
        gitOid: oid,
        blobSha256: oversizeSourceStamp(size),
        byteLength: size,
        lineCount: 0,
        oversize: true,
        utf8Valid: true,
        bytes: null
      });
    } else {
      toRead.push({ objectId: oid, byteLength: size });
    }
  }

  let batch: GitBlobRequest[] = [];
  let batchBytes = 0;
  const flushBatch = () => {
    if (batch.length === 0) return;
    const buffers = readGitBlobs(root, batch, STREAM_BLOB_LIMITS);
    for (let i = 0; i < batch.length; i += 1) {
      const oid = batch[i]!.objectId;
      const body = buffers[i]!;
      try {
        const measured = measureSourceBlob(body);
        out.set(oid, {
          gitOid: oid,
          blobSha256: measured.blobSha256,
          byteLength: measured.byteLength,
          lineCount: measured.lineCount,
          oversize: measured.oversize,
          utf8Valid: true,
          bytes: body
        });
      } catch {
        const rawSha = createHash("sha256").update(body).digest("hex");
        out.set(oid, {
          gitOid: oid,
          blobSha256: rawSha,
          byteLength: body.length,
          lineCount: 0,
          oversize: false,
          utf8Valid: false,
          bytes: null
        });
      }
    }
    batch = [];
    batchBytes = 0;
  };

  for (const item of toRead) {
    if (
      batch.length >= STREAM_CHUNK_MAX_FILES ||
      (batch.length > 0 && batchBytes + item.byteLength > STREAM_CHUNK_MAX_BYTES)
    ) {
      flushBatch();
    }
    batch.push(item);
    batchBytes += item.byteLength;
  }
  flushBatch();

  return out;
}

function readSingleGitTextBlob(root: string, objectId: string, byteLength: number | null): string | undefined {
  if (byteLength !== null && byteLength > CONFIG_FILE_MAX_BYTES) return undefined;
  try {
    const streamed = streamGitBlobsChunked(root, [{ objectId, byteLength }]).get(objectId);
    if (!streamed || !streamed.utf8Valid || !streamed.bytes) return undefined;
    return Buffer.from(streamed.bytes.buffer, streamed.bytes.byteOffset, streamed.bytes.byteLength).toString("utf8");
  } catch {
    return undefined;
  }
}

/**
 * Builds a checkout-free tree manifest from an immutable Git commit or `(commitSha, treeOid)` pair
 * using `git ls-tree -r -z -l` + `git_oid_map` + chunked `git cat-file --batch` (`ADR-0059` §3.1).
 */
export function buildRefTreeManifest(
  root: string,
  refOrSnapshot: string | { commitSha: string; treeOid: string },
  store?: CodeFactsBlobStore
): BuiltinTreeManifestBuildResult {
  const resolvedRoot = resolve(root);
  const snapshot = typeof refOrSnapshot === "string"
    ? resolveNativeGitSnapshot(resolvedRoot, refOrSnapshot)
    : refOrSnapshot;

  const rawEntries = readGitBlobTree(resolvedRoot, snapshot.treeOid, {
    maxBytes: TREE_LISTING_MAX_BYTES,
    sizes: true,
    trees: false
  });

  const fileOidByPath = new Map<string, { objectId: string; byteLength: number | null }>();
  const visibleList: string[] = [];
  const supportedRecords: {
    path: string;
    language: CodeFactsLanguageV1;
    objectId: string;
    byteLength: number | null;
  }[] = [];

  for (const entry of rawEntries) {
    if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) continue;
    if (!entry.utf8Valid || !isRepoRelativePosixPath(entry.path)) continue;
    visibleList.push(entry.path);
    fileOidByPath.set(entry.path, { objectId: entry.objectId, byteLength: entry.byteLength });
    const language = languageForPath(entry.path);
    if (language) {
      supportedRecords.push({
        path: entry.path,
        language,
        objectId: entry.objectId,
        byteLength: entry.byteLength
      });
    }
  }

  return resolveGitBackedEntries({
    source: "ref",
    root: resolvedRoot,
    commitSha: snapshot.commitSha,
    treeOid: snapshot.treeOid,
    visiblePaths: new Set(visibleList.sort(compareText)),
    gitSupportedRecords: supportedRecords,
    diskRecords: [],
    readTextFile: (repoPath: string) => {
      const info = fileOidByPath.get(repoPath);
      if (!info) return undefined;
      return readSingleGitTextBlob(resolvedRoot, info.objectId, info.byteLength);
    },
    store
  });
}

interface StagedIndexRecord {
  mode: string;
  objectId: string;
  stage: string;
  path: string;
}

const STAGE_LISTING_ARGS = ["--stage", "-z", "--"];
const WORKTREE_STATUS_ARGS = ["--modified", "--deleted", "--others", "--exclude-standard", "-z", "--"];

function parseGitStageEntries(listing: Buffer): StagedIndexRecord[] {
  const raw = decodeUtf8(listing);
  const out: StagedIndexRecord[] = [];
  for (const token of raw.split("\0")) {
    if (!token) continue;
    const tab = token.indexOf("\t");
    if (tab < 0) continue;
    const header = token.slice(0, tab);
    const path = token.slice(tab + 1);
    const parts = header.split(/\s+/);
    if (parts.length < 3 || !isRepoRelativePosixPath(path)) continue;
    out.push({
      mode: parts[0]!,
      objectId: parts[1]!,
      stage: parts[2]!,
      path
    });
  }
  return out;
}

function parseWorktreeStatusPaths(listing: Buffer): Set<string> {
  const dirty = new Set<string>();
  for (const path of decodeUtf8(listing).split("\0")) {
    if (path && isRepoRelativePosixPath(path)) {
      dirty.add(path);
    }
  }
  return dirty;
}

/** What Git reports about a worktree: everything a worktree manifest reads from Git before it touches files. */
interface WorktreeGitState {
  headSha: string;
  staged: StagedIndexRecord[];
  dirtyPaths: Set<string>;
}

function readWorktreeGitState(root: string): WorktreeGitState {
  return {
    headSha: readHeadSha(root),
    staged: parseGitStageEntries(readOnlyGit(root, "ls-files", STAGE_LISTING_ARGS, { maxBytes: TREE_LISTING_MAX_BYTES })),
    dirtyPaths: parseWorktreeStatusPaths(readOnlyGit(root, "ls-files", WORKTREE_STATUS_ARGS, { maxBytes: TREE_LISTING_MAX_BYTES }))
  };
}

/** `readWorktreeGitState` with its three Git reads running at once, off the event loop. */
async function readWorktreeGitStateAsync(root: string): Promise<WorktreeGitState> {
  const [headSha, staged, dirty] = await Promise.all([
    readHeadShaAsync(root),
    readOnlyGitAsync(root, "ls-files", STAGE_LISTING_ARGS, { maxBytes: TREE_LISTING_MAX_BYTES }),
    readOnlyGitAsync(root, "ls-files", WORKTREE_STATUS_ARGS, { maxBytes: TREE_LISTING_MAX_BYTES })
  ]);
  return { headSha, staged: parseGitStageEntries(staged), dirtyPaths: parseWorktreeStatusPaths(dirty) };
}

interface DiskFileRecord {
  path: string;
  language: CodeFactsLanguageV1;
  size: number;
}

function readBoundedDiskFile(absPath: string, size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  const fd = openSync(absPath, "r");
  let offset = 0;
  try {
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
  return offset === size ? buf : buf.subarray(0, offset);
}

/**
 * Builds a worktree overlay tree manifest (`ADR-0059` §3.1):
 * - Clean staged files reuse `git_oid_map` / `git cat-file --batch` with zero worktree file reads.
 * - Modified and non-ignored untracked regular files read bounded bytes from the worktree.
 * - Never writes or refreshes `.git/index` (`GIT_OPTIONAL_LOCKS=0`).
 */
/**
 * Engine-meta key of the manifest the last worktree sync of `root` indexed. The store is shared by
 * every linked worktree of a repository, so each worktree keeps its own row. The store path is
 * canonical, so the key is too: every spelling of a root must find the row that its sync wrote.
 */
export function lastSyncedManifestKey(root: string): string {
  return `last_synced_manifest:${createHash("sha256").update(canonicalPath(root)).digest("hex")}`;
}

export function buildWorktreeTreeManifest(
  root: string,
  store?: CodeFactsBlobStore
): BuiltinTreeManifestBuildResult {
  const resolvedRoot = resolve(root);
  return buildWorktreeTreeManifestFromGitState(resolvedRoot, readWorktreeGitState(resolvedRoot), store);
}

function buildWorktreeTreeManifestFromGitState(
  resolvedRoot: string,
  gitState: WorktreeGitState,
  store?: CodeFactsBlobStore
): BuiltinTreeManifestBuildResult {
  const { headSha, staged, dirtyPaths } = gitState;

  const cleanOidByPath = new Map<string, string>();
  const visibleSet = new Set<string>();
  const gitSupportedRecords: {
    path: string;
    language: CodeFactsLanguageV1;
    objectId: string;
    byteLength: number | null;
  }[] = [];

  for (const rec of staged) {
    if (rec.stage !== "0") {
      dirtyPaths.add(rec.path);
      continue;
    }
    if (rec.mode !== "100644" && rec.mode !== "100755") continue;
    if (dirtyPaths.has(rec.path)) continue;
    visibleSet.add(rec.path);
    cleanOidByPath.set(rec.path, rec.objectId);
    const language = languageForPath(rec.path);
    if (language) {
      gitSupportedRecords.push({
        path: rec.path,
        language,
        objectId: rec.objectId,
        byteLength: null
      });
    }
  }

  const diskRecords: DiskFileRecord[] = [];
  for (const path of dirtyPaths) {
    try {
      const st = lstatSync(join(resolvedRoot, path));
      if (!st.isFile()) {
        visibleSet.delete(path);
        continue;
      }
      visibleSet.add(path);
      const language = languageForPath(path);
      if (language) {
        diskRecords.push({ path, language, size: st.size });
      }
    } catch {
      visibleSet.delete(path);
    }
  }

  const sortedVisible = new Set([...visibleSet].sort(compareText));
  return resolveGitBackedEntries({
    source: "worktree",
    root: resolvedRoot,
    commitSha: headSha,
    treeOid: null,
    visiblePaths: sortedVisible,
    gitSupportedRecords,
    diskRecords,
    readTextFile: (repoPath: string) => {
      if (!sortedVisible.has(repoPath)) return undefined;
      try {
        const abs = join(resolvedRoot, repoPath);
        const st = lstatSync(abs);
        if (st.isFile()) {
          if (st.size > CONFIG_FILE_MAX_BYTES) return undefined;
          return readFileSync(abs, "utf8");
        }
      } catch {
        // Fall through to Git blob read when sparse-checkout omits the file from the worktree.
      }
      const cleanOid = cleanOidByPath.get(repoPath);
      if (cleanOid) {
        return readSingleGitTextBlob(resolvedRoot, cleanOid, null);
      }
      return undefined;
    },
    store
  });
}

function resolveGitBackedEntries(input: {
  source: "ref" | "worktree";
  root: string;
  commitSha: string;
  treeOid: string | null;
  visiblePaths: ReadonlySet<string>;
  gitSupportedRecords: readonly {
    path: string;
    language: CodeFactsLanguageV1;
    objectId: string;
    byteLength: number | null;
  }[];
  diskRecords: readonly DiskFileRecord[];
  readTextFile: (repoPath: string) => string | undefined;
  store?: CodeFactsBlobStore;
}): BuiltinTreeManifestBuildResult {
  const uniqueGitOids = [...new Set(input.gitSupportedRecords.map((r) => r.objectId))];
  const cachedOids = input.store ? input.store.lookupGitOids(uniqueGitOids) : new Map<string, GitOidMappingV1>();

  const uncachedRequests: { objectId: string; byteLength: number | null }[] = [];
  const seenUncached = new Set<string>();
  for (const rec of input.gitSupportedRecords) {
    if (!cachedOids.has(rec.objectId) && !seenUncached.has(rec.objectId)) {
      seenUncached.add(rec.objectId);
      uncachedRequests.push({ objectId: rec.objectId, byteLength: rec.byteLength });
    }
  }

  const streamed = uncachedRequests.length > 0
    ? streamGitBlobsChunked(input.root, uncachedRequests)
    : new Map<string, StreamedGitBlobMeasurement>();

  const newOidMappings: GitOidMappingV1[] = [];
  for (const m of streamed.values()) {
    newOidMappings.push({
      gitOid: m.gitOid,
      blobSha256: m.blobSha256,
      byteLength: m.byteLength,
      utf8Valid: m.utf8Valid
    });
  }

  const entries: TreeSourceBlobEntryV1[] = [];
  const unindexedSupportedPaths = new Set<string>();
  const pendingBlobs = new Map<string, PendingBlobSource>();

  for (const rec of input.gitSupportedRecords) {
    const cached = cachedOids.get(rec.objectId);
    if (cached) {
      if (!cached.utf8Valid) {
        unindexedSupportedPaths.add(rec.path);
        continue;
      }
      const oversize = cached.byteLength > MAX_EXTRACTION_SOURCE_BYTES;
      entries.push({
        path: rec.path,
        blobSha256: cached.blobSha256,
        language: rec.language,
        byteLength: cached.byteLength,
        lineCount: oversize ? 0 : null,
        oversize,
        gitOid: rec.objectId
      });
      const key = `${cached.blobSha256}|${rec.language}`;
      if (!pendingBlobs.has(key)) {
        pendingBlobs.set(key, {
          language: rec.language,
          blobSha256: cached.blobSha256,
          byteLength: cached.byteLength,
          lineCount: 0,
          oversize,
          gitOid: rec.objectId,
          bytes: null
        });
      }
      continue;
    }

    const fresh = streamed.get(rec.objectId);
    if (!fresh || !fresh.utf8Valid) {
      unindexedSupportedPaths.add(rec.path);
      continue;
    }
    entries.push({
      path: rec.path,
      blobSha256: fresh.blobSha256,
      language: rec.language,
      byteLength: fresh.byteLength,
      lineCount: fresh.lineCount,
      oversize: fresh.oversize,
      gitOid: rec.objectId
    });
    const key = `${fresh.blobSha256}|${rec.language}`;
    if (!pendingBlobs.has(key)) {
      pendingBlobs.set(key, {
        language: rec.language,
        blobSha256: fresh.blobSha256,
        byteLength: fresh.byteLength,
        lineCount: fresh.lineCount,
        oversize: fresh.oversize,
        gitOid: rec.objectId,
        bytes: fresh.bytes
      });
    }
  }

  for (const disk of input.diskRecords) {
    if (disk.size > MAX_EXTRACTION_SOURCE_BYTES) {
      const stamp = oversizeSourceStamp(disk.size);
      entries.push({
        path: disk.path,
        blobSha256: stamp,
        language: disk.language,
        byteLength: disk.size,
        lineCount: 0,
        oversize: true,
        gitOid: null
      });
      const key = `${stamp}|${disk.language}`;
      if (!pendingBlobs.has(key)) {
        pendingBlobs.set(key, {
          language: disk.language,
          blobSha256: stamp,
          byteLength: disk.size,
          lineCount: 0,
          oversize: true,
          gitOid: null,
          bytes: null
        });
      }
      continue;
    }

    try {
      const raw = readBoundedDiskFile(join(input.root, disk.path), disk.size);
      const measured = measureSourceBlob(raw);
      entries.push({
        path: disk.path,
        blobSha256: measured.blobSha256,
        language: disk.language,
        byteLength: measured.byteLength,
        lineCount: measured.lineCount,
        oversize: measured.oversize,
        gitOid: null
      });
      const key = `${measured.blobSha256}|${disk.language}`;
      if (!pendingBlobs.has(key)) {
        pendingBlobs.set(key, {
          language: disk.language,
          blobSha256: measured.blobSha256,
          byteLength: measured.byteLength,
          lineCount: measured.lineCount,
          oversize: measured.oversize,
          gitOid: null,
          bytes: raw
        });
      }
    } catch {
      unindexedSupportedPaths.add(disk.path);
    }
  }

  entries.sort((a, b) => compareText(a.path, b.path));
  const treeFactsDigest = computeTreeFactsDigest(entries);

  return {
    manifest: {
      source: input.source,
      root: input.root,
      commitSha: input.commitSha,
      treeOid: input.treeOid,
      visiblePaths: input.visiblePaths,
      entries,
      unindexedSupportedPaths,
      treeFactsDigest,
      readTextFile: input.readTextFile
    },
    newOidMappings,
    pendingBlobs
  };
}

export interface SyncBuiltinTreeResult {
  manifest: BuiltinTreeManifestV1;
  databasePath: string;
  insertedBlobs: number;
  touchedBlobs: number;
  mappedGitOids: number;
  prunedBlobs: number;
}

/**
 * Incrementally populates `code-facts.sqlite` for either the live worktree (`ref` omitted) or an
 * immutable Git ref (`ref` specified), parsing only missing `(blobSha256, language, EXTRACTION_VERSION)`
 * blobs and creating zero files inside any Git worktree (`ADR-0059` §3.1).
 */
export async function syncBuiltinTreeFacts(
  root: string,
  options: {
    ref?: string | { commitSha: string; treeOid: string };
    databasePath?: string;
    nowMs?: number;
    prune?: boolean;
  } = {}
): Promise<SyncBuiltinTreeResult> {
  const resolvedRoot = resolve(root);
  const databasePath = options.databasePath ?? defaultCodeFactsStorePath(resolvedRoot);
  const nowMs = options.nowMs ?? Date.now();

  // Read Git before taking the store's writer lock, so concurrent syncs overlap their Git processes.
  const worktreeGitState = options.ref === undefined ? await readWorktreeGitStateAsync(resolvedRoot) : undefined;
  const store = CodeFactsBlobStore.openWritable(databasePath);
  try {
    const built = worktreeGitState === undefined
      ? buildRefTreeManifest(resolvedRoot, options.ref!, store)
      : buildWorktreeTreeManifestFromGitState(resolvedRoot, worktreeGitState, store);

    const mappedGitOids = store.putGitOidMappings(built.newOidMappings);

    const allKeys: BlobFactKeyV1[] = [...built.pendingBlobs.values()].map((item) => ({
      blobSha256: item.blobSha256,
      language: item.language,
      extractorVersion: EXTRACTION_VERSION
    }));

    const missingKeys = store.missingBlobKeys(allKeys);
    const missingSet = new Set(missingKeys.map((k) => `${k.blobSha256}|${k.language}`));

    // Backfill bytes via `git cat-file --batch` if `git_oid_map` hit while `blob_facts` missed (e.g. extractor version bump).
    const needGitBackfill: { objectId: string; byteLength: number | null }[] = [];
    for (const key of missingKeys) {
      const pending = built.pendingBlobs.get(`${key.blobSha256}|${key.language}`);
      if (pending && !pending.oversize && !pending.bytes && pending.gitOid) {
        needGitBackfill.push({ objectId: pending.gitOid, byteLength: pending.byteLength });
      }
    }
    const backfilled = needGitBackfill.length > 0
      ? streamGitBlobsChunked(resolvedRoot, needGitBackfill)
      : new Map<string, StreamedGitBlobMeasurement>();

    const extractedBatch: ExtractedBlobFactsV1[] = [];
    for (const key of missingKeys) {
      const pending = built.pendingBlobs.get(`${key.blobSha256}|${key.language}`);
      if (!pending) continue;
      if (pending.oversize) {
        extractedBatch.push({
          blobSha256: pending.blobSha256,
          language: pending.language,
          extractorVersion: EXTRACTION_VERSION,
          byteLength: pending.byteLength,
          lineCount: 0,
          oversize: true,
          parseErrors: 0,
          declarations: [],
          imports: [],
          occurrences: []
        });
        continue;
      }
      const bytes = pending.bytes ?? (pending.gitOid ? backfilled.get(pending.gitOid)?.bytes ?? null : null);
      if (!bytes) continue;
      extractedBatch.push(await extractBlobFactsForLanguage(pending.language, bytes));
    }

    const upsertRes = store.upsertBlobFactsBatch(extractedBatch, nowMs);
    const presentKeys = allKeys.filter((k) => !missingSet.has(`${k.blobSha256}|${k.language}`));
    const touchedExisting = store.touchBlobs(presentKeys, nowMs);
    store.writeEngineMeta("built_with_version", ARCHCONTEXT_CODE_FACTS_VERSION);
    store.writeEngineMeta("extractor_version", String(EXTRACTION_VERSION));
    store.writeEngineMeta("index_state", "complete");
    store.writeEngineMeta("pending_refs", "0");
    if (options.ref === undefined) {
      store.writeEngineMeta(lastSyncedManifestKey(built.manifest.root), JSON.stringify({
        source: built.manifest.source,
        commitSha: built.manifest.commitSha,
        treeOid: built.manifest.treeOid,
        visiblePaths: [...built.manifest.visiblePaths],
        entries: built.manifest.entries,
        unindexedSupportedPaths: [...built.manifest.unindexedSupportedPaths],
        treeFactsDigest: built.manifest.treeFactsDigest
      }));
    }

    let prunedBlobs = 0;
    const shouldPrune = options.prune === true || (() => {
      if (databasePath === ":memory:") return false;
      try { return statSync(databasePath).size > AUTO_PRUNE_STORE_BYTES; }
      catch { return false; }
    })();
    if (shouldPrune) {
      const retain = new Set(built.manifest.entries.map((e) => e.blobSha256));
      prunedBlobs = store.pruneExpiredBlobs({
        activeExtractorVersion: EXTRACTION_VERSION,
        nowMs,
        retainBlobHashes: retain
      }).deletedBlobs;
    }

    return {
      manifest: built.manifest,
      databasePath,
      insertedBlobs: upsertRes.inserted,
      touchedBlobs: upsertRes.touched + touchedExisting,
      mappedGitOids,
      prunedBlobs
    };
  } finally {
    store.close();
  }
}

/**
 * Resolves blob facts synchronously from an optional read-only `CodeFactsBlobStore` plus preloaded
 * `web-tree-sitter` grammars for any uncached in-memory blobs. Returns `undefined` if a missing
 * blob requires a grammar that has not been preloaded yet.
 */

/**
 * Synchronous variant of `syncBuiltinTreeFacts` for in-process projection and flow commands where
 * `preloadCodeFactsGrammars()` has already initialized the `web-tree-sitter` runtime.
 */
export function syncBuiltinTreeFactsSync(
  root: string,
  options: {
    ref?: string | { commitSha: string; treeOid: string };
    databasePath?: string;
    nowMs?: number;
    prune?: boolean;
  } = {}
): SyncBuiltinTreeResult {
  const resolvedRoot = resolve(root);
  const databasePath = options.databasePath ?? defaultCodeFactsStorePath(resolvedRoot);
  const nowMs = options.nowMs ?? Date.now();

  const store = CodeFactsBlobStore.openWritable(databasePath);
  try {
    const built = options.ref !== undefined
      ? buildRefTreeManifest(resolvedRoot, options.ref, store)
      : buildWorktreeTreeManifest(resolvedRoot, store);

    const mappedGitOids = store.putGitOidMappings(built.newOidMappings);

    const allKeys: BlobFactKeyV1[] = [...built.pendingBlobs.values()].map((item) => ({
      blobSha256: item.blobSha256,
      language: item.language,
      extractorVersion: EXTRACTION_VERSION
    }));

    const missingKeys = store.missingBlobKeys(allKeys);
    const missingSet = new Set(missingKeys.map((k) => `${k.blobSha256}|${k.language}`));

    const needGitBackfill: { objectId: string; byteLength: number | null }[] = [];
    for (const key of missingKeys) {
      const pending = built.pendingBlobs.get(`${key.blobSha256}|${key.language}`);
      if (pending && !pending.oversize && !pending.bytes && pending.gitOid) {
        needGitBackfill.push({ objectId: pending.gitOid, byteLength: pending.byteLength });
      }
    }
    const backfilled = needGitBackfill.length > 0
      ? streamGitBlobsChunked(resolvedRoot, needGitBackfill)
      : new Map<string, StreamedGitBlobMeasurement>();

    const extractedBatch: ExtractedBlobFactsV1[] = [];
    for (const key of missingKeys) {
      const pending = built.pendingBlobs.get(`${key.blobSha256}|${key.language}`);
      if (!pending) continue;
      if (pending.oversize) {
        extractedBatch.push({
          blobSha256: pending.blobSha256,
          language: pending.language,
          extractorVersion: EXTRACTION_VERSION,
          byteLength: pending.byteLength,
          lineCount: 0,
          oversize: true,
          parseErrors: 0,
          declarations: [],
          imports: [],
          occurrences: []
        });
        continue;
      }
      const bytes = pending.bytes ?? (pending.gitOid ? backfilled.get(pending.gitOid)?.bytes ?? null : null);
      if (!bytes) continue;
      extractedBatch.push(extractBlobFactsForLanguageSync(pending.language, bytes));
    }

    const upsertRes = store.upsertBlobFactsBatch(extractedBatch, nowMs);
    const presentKeys = allKeys.filter((k) => !missingSet.has(`${k.blobSha256}|${k.language}`));
    const touchedExisting = store.touchBlobs(presentKeys, nowMs);
    store.writeEngineMeta("built_with_version", ARCHCONTEXT_CODE_FACTS_VERSION);
    store.writeEngineMeta("extractor_version", String(EXTRACTION_VERSION));
    store.writeEngineMeta("index_state", "complete");
    store.writeEngineMeta("pending_refs", "0");
    if (options.ref === undefined) {
      store.writeEngineMeta(lastSyncedManifestKey(built.manifest.root), JSON.stringify({
        source: built.manifest.source,
        commitSha: built.manifest.commitSha,
        treeOid: built.manifest.treeOid,
        visiblePaths: [...built.manifest.visiblePaths],
        entries: built.manifest.entries,
        unindexedSupportedPaths: [...built.manifest.unindexedSupportedPaths],
        treeFactsDigest: built.manifest.treeFactsDigest
      }));
    }

    let prunedBlobs = 0;
    const shouldPrune = options.prune === true || (() => {
      if (databasePath === ":memory:") return false;
      try { return statSync(databasePath).size > AUTO_PRUNE_STORE_BYTES; }
      catch { return false; }
    })();
    if (shouldPrune) {
      const retain = new Set(built.manifest.entries.map((e) => e.blobSha256));
      prunedBlobs = store.pruneExpiredBlobs({
        activeExtractorVersion: EXTRACTION_VERSION,
        nowMs,
        retainBlobHashes: retain
      }).deletedBlobs;
    }

    return {
      manifest: built.manifest,
      databasePath,
      insertedBlobs: upsertRes.inserted,
      touchedBlobs: upsertRes.touched + touchedExisting,
      mappedGitOids,
      prunedBlobs
    };
  } finally {
    store.close();
  }
}

export function resolveManifestBlobFactsSync(
  root: string,
  built: BuiltinTreeManifestBuildResult,
  store?: CodeFactsBlobStore
): Map<string, ExtractedBlobFactsV1> | undefined {
  const out = new Map<string, ExtractedBlobFactsV1>();
  const needBackfill: { key: string; pending: PendingBlobSource }[] = [];

  for (const [key, pending] of built.pendingBlobs) {
    const fromStore = store?.readBlobFacts({
      blobSha256: pending.blobSha256,
      language: pending.language,
      extractorVersion: EXTRACTION_VERSION
    });
    if (fromStore) {
      out.set(key, fromStore);
      continue;
    }
    if (pending.oversize) {
      out.set(key, {
        blobSha256: pending.blobSha256,
        language: pending.language,
        extractorVersion: EXTRACTION_VERSION,
        byteLength: pending.byteLength,
        lineCount: countSourceLines(""),
        oversize: true,
        parseErrors: 0,
        declarations: [],
        imports: [],
        occurrences: []
      });
      continue;
    }
    if (!isCodeFactsGrammarLoaded(pending.language)) {
      return undefined;
    }
    needBackfill.push({ key, pending });
  }

  if (needBackfill.length > 0) {
    const gitReqs = needBackfill
      .filter(({ pending }) => !pending.bytes && pending.gitOid !== null)
      .map(({ pending }) => ({ objectId: pending.gitOid!, byteLength: pending.byteLength }));
    const streamed = gitReqs.length > 0 ? streamGitBlobsChunked(root, gitReqs) : new Map<string, StreamedGitBlobMeasurement>();
    for (const { key, pending } of needBackfill) {
      const bytes = pending.bytes ?? (pending.gitOid ? streamed.get(pending.gitOid)?.bytes ?? null : null);
      if (!bytes) return undefined;
      out.set(key, extractBlobFactsForLanguageSync(pending.language, bytes));
    }
  }

  return out;
}
