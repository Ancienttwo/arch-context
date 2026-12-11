import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CodeFactsBlobStore } from "../../code-facts/code-facts-store/src/index";
import type { ArchctxDaemon } from "../runtime-daemon/src/index";
import { CODE_FACTS_STORE_FILE } from "../../storage/runtime-state-paths/src/index";
import {
  createCodedError,
  DEFAULT_MAX_OPEN_REPOS,
  type HostRequestScope,
  type HostWorktreeCursorInfo
} from "./protocol";

export interface RepoPoolEntry {
  readonly storageRepositoryId: string;
  readonly repositoryAnchor: string;
  readonly databasePath: string;
  store?: CodeFactsBlobStore;
  readonly worktreeRoots: Set<string>;
  lastUsedAt: number;
}

interface PooledWorkspaceDaemon {
  readonly key: string;
  readonly workspaceRoot: string;
  readonly storageRepositoryId: string;
  readonly storageWorkspaceId: string;
  readonly localStorePath: string;
  daemon: ArchctxDaemon;
  inFlightCount: number;
  pendingEvict: boolean;
  lastUsedAt: number;
}

export interface HostPoolOptions {
  stateRoot: string;
  maxOpenRepos?: number;
  maxOpenWorkspaces?: number;
}

type RuntimeDaemonModule = typeof import("../runtime-daemon/src/index");
type CodeFactsExtractorModule = typeof import("../../code-facts/code-facts-extractor/src/index");
type CodeFactsStoreModule = typeof import("../../code-facts/code-facts-store/src/index");

let runtimeDaemonModulePromise: Promise<RuntimeDaemonModule> | undefined;
let codeFactsExtractorPromise: Promise<CodeFactsExtractorModule> | undefined;
let codeFactsStorePromise: Promise<CodeFactsStoreModule> | undefined;
let loadedCodeFactsStore: CodeFactsStoreModule | undefined;

async function loadRuntimeDaemonModule(): Promise<RuntimeDaemonModule> {
  if (!runtimeDaemonModulePromise) {
    runtimeDaemonModulePromise = import("../runtime-daemon/src/index").catch((error) => {
      runtimeDaemonModulePromise = undefined;
      throw error;
    });
  }
  return runtimeDaemonModulePromise;
}

async function loadCodeFactsExtractor(): Promise<CodeFactsExtractorModule> {
  if (!codeFactsExtractorPromise) {
    codeFactsExtractorPromise = import("../../code-facts/code-facts-extractor/src/index").catch((error) => {
      codeFactsExtractorPromise = undefined;
      throw error;
    });
  }
  return codeFactsExtractorPromise;
}

async function loadCodeFactsStore(): Promise<CodeFactsStoreModule> {
  if (loadedCodeFactsStore) return loadedCodeFactsStore;
  if (!codeFactsStorePromise) {
    codeFactsStorePromise = import("../../code-facts/code-facts-store/src/index")
      .then((mod) => {
        loadedCodeFactsStore = mod;
        return mod;
      })
      .catch((error) => {
        codeFactsStorePromise = undefined;
        throw error;
      });
  }
  return codeFactsStorePromise;
}

function stableStorageId(prefix: "repo" | "ws", value: string): string {
  return `${prefix}.${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
}

export function canonicalHostPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export class SharedHostPool {
  readonly stateRoot: string;
  readonly maxOpenRepos: number;
  readonly maxOpenWorkspaces: number;

  private readonly repoPool = new Map<string, RepoPoolEntry>();
  private readonly worktrees = new Map<string, HostWorktreeCursorInfo>();
  private readonly workspaceDaemons = new Map<string, PooledWorkspaceDaemon>();
  /** Every local cache store this host opened, recorded before the open, for the stop check. */
  private readonly openedLocalStorePaths = new Set<string>();
  /** Every code-facts store this host admitted, for the same check. */
  private readonly admittedCodeFactsPaths = new Set<string>();
  /** After closeAll the pool admits no repository and opens no store, so both lists are final. */
  private closed = false;
  private readonly inFlightStarts = new Map<string, Promise<PooledWorkspaceDaemon>>();
  private wasmPreloadPromise: Promise<void> | undefined;
  private wasmPreloaded = false;
  totalEvictions = 0;

  constructor(options: HostPoolOptions) {
    this.stateRoot = resolve(options.stateRoot);
    this.maxOpenRepos = Math.max(1, options.maxOpenRepos ?? DEFAULT_MAX_OPEN_REPOS);
    this.maxOpenWorkspaces = Math.max(1, options.maxOpenWorkspaces ?? Math.max(this.maxOpenRepos, DEFAULT_MAX_OPEN_REPOS));
  }

  isWasmPreloaded(): boolean {
    return this.wasmPreloaded;
  }

  ensureWasmPreloaded(): Promise<void> {
    if (this.wasmPreloaded) return Promise.resolve();
    if (!this.wasmPreloadPromise) {
      this.wasmPreloadPromise = loadCodeFactsExtractor()
        .then((extractor) => extractor.preloadCodeFactsGrammars())
        .then(() => {
          this.wasmPreloaded = true;
        })
        .catch((error) => {
          this.wasmPreloadPromise = undefined;
          throw error;
        });
    }
    return this.wasmPreloadPromise;
  }

  touchWorktree(
    scope: HostRequestScope,
    update?: { headSha?: string; treeFactsDigest?: string }
  ): HostWorktreeCursorInfo {
    const repositoryAnchor = canonicalHostPath(scope.repositoryAnchor);
    const workspaceRoot = canonicalHostPath(scope.workspaceRoot);
    const storageRepositoryId = stableStorageId("repo", repositoryAnchor);
    const storageWorkspaceId = stableStorageId("ws", workspaceRoot);
    const now = Date.now();

    const existing = this.worktrees.get(workspaceRoot);
    const cursor: HostWorktreeCursorInfo = existing
      ? {
          ...existing,
          repositoryAnchor,
          storageRepositoryId,
          storageWorkspaceId,
          lastAccessAt: now,
          requestCount: existing.requestCount + 1,
          ...(update?.headSha !== undefined ? { lastHeadSha: update.headSha } : {}),
          ...(update?.treeFactsDigest !== undefined ? { lastTreeFactsDigest: update.treeFactsDigest } : {})
        }
      : {
          workspaceRoot,
          repositoryAnchor,
          storageRepositoryId,
          storageWorkspaceId,
          lastAccessAt: now,
          requestCount: 1,
          ...(update?.headSha !== undefined ? { lastHeadSha: update.headSha } : {}),
          ...(update?.treeFactsDigest !== undefined ? { lastTreeFactsDigest: update.treeFactsDigest } : {})
        };

    this.worktrees.delete(workspaceRoot);
    this.worktrees.set(workspaceRoot, cursor);
    return cursor;
  }

  async acquireRepoPoolEntry(scope: HostRequestScope, options: { openStore?: boolean } = {}): Promise<RepoPoolEntry> {
    if (this.closed) throw poolClosed();
    const repositoryAnchor = canonicalHostPath(scope.repositoryAnchor);
    const workspaceRoot = canonicalHostPath(scope.workspaceRoot);
    const storageRepositoryId = stableStorageId("repo", repositoryAnchor);
    const databasePath = join(this.stateRoot, "repositories", storageRepositoryId, CODE_FACTS_STORE_FILE);
    const now = Date.now();

    let entry = this.repoPool.get(storageRepositoryId);
    if (entry) {
      this.repoPool.delete(storageRepositoryId);
      entry.lastUsedAt = now;
      entry.worktreeRoots.add(workspaceRoot);
      this.repoPool.set(storageRepositoryId, entry);
    } else {
      while (this.repoPool.size >= this.maxOpenRepos) {
        const oldestKey = this.repoPool.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.repoPool.get(oldestKey);
        this.repoPool.delete(oldestKey);
        try { oldest?.store?.close(); } catch {}
        if (oldest) this.totalEvictions += 1;
      }
      this.admittedCodeFactsPaths.add(databasePath);
      entry = {
        storageRepositoryId,
        repositoryAnchor,
        databasePath,
        worktreeRoots: new Set([workspaceRoot]),
        lastUsedAt: now
      };
      this.repoPool.set(storageRepositoryId, entry);
    }

    if (options.openStore !== false && !entry.store && existsSync(entry.databasePath)) {
      try {
        const { CodeFactsBlobStore } = await loadCodeFactsStore();
        if (this.closed) throw poolClosed();
        entry.store = CodeFactsBlobStore.openReadOnly(entry.databasePath);
      } catch {
        // Store may be mid-init or unproven; caller handles readiness checks.
        entry.store = undefined;
      }
    }
    if (this.closed) throw poolClosed();
    return entry;
  }

  refreshRepoStore(storageRepositoryId: string): void {
    const entry = this.repoPool.get(storageRepositoryId);
    if (!entry) return;
    try { entry.store?.close(); } catch {}
    entry.store = undefined;
    if (loadedCodeFactsStore && existsSync(entry.databasePath)) {
      try {
        entry.store = loadedCodeFactsStore.CodeFactsBlobStore.openReadOnly(entry.databasePath);
      } catch {
        entry.store = undefined;
      }
    }
  }

  async withWorkspaceDaemon<T>(
    scope: HostRequestScope,
    localStorePath: string,
    run: (daemon: ArchctxDaemon, workspaceRoot: string) => Promise<T>
  ): Promise<T> {
    if (this.closed) throw poolClosed();
    const cursor = this.touchWorktree(scope);
    await this.acquireRepoPoolEntry(scope, { openStore: false });
    const key = `${cursor.workspaceRoot}\0${localStorePath}`;
    let pooled = this.workspaceDaemons.get(key);
    if (pooled) {
      this.workspaceDaemons.delete(key);
      pooled.lastUsedAt = Date.now();
      this.workspaceDaemons.set(key, pooled);
    } else {
      let pendingStart = this.inFlightStarts.get(key);
      if (!pendingStart) {
        pendingStart = (async () => {
          await this.evictIdleWorkspaceDaemonsIfFull();
          const { createStartedProductionDaemon } = await loadRuntimeDaemonModule();
          if (this.closed) throw poolClosed();
          this.openedLocalStorePaths.add(localStorePath);
          const daemon = await createStartedProductionDaemon({ root: cursor.workspaceRoot, localStorePath });
          if (this.closed) {
            await daemon.stop();
            throw poolClosed();
          }
          const entry: PooledWorkspaceDaemon = {
            key,
            workspaceRoot: cursor.workspaceRoot,
            storageRepositoryId: cursor.storageRepositoryId,
            storageWorkspaceId: cursor.storageWorkspaceId,
            localStorePath,
            daemon,
            inFlightCount: 0,
            pendingEvict: false,
            lastUsedAt: Date.now()
          };
          this.workspaceDaemons.set(key, entry);
          return entry;
        })().finally(() => {
          this.inFlightStarts.delete(key);
        });
        this.inFlightStarts.set(key, pendingStart);
      }
      pooled = await pendingStart;
      this.workspaceDaemons.delete(key);
      pooled.lastUsedAt = Date.now();
      this.workspaceDaemons.set(key, pooled);
    }

    pooled.inFlightCount += 1;
    try {
      return await run(pooled.daemon, cursor.workspaceRoot);
    } finally {
      pooled.inFlightCount -= 1;
      pooled.lastUsedAt = Date.now();
      if (pooled.pendingEvict && pooled.inFlightCount === 0) {
        this.workspaceDaemons.delete(pooled.key);
        await pooled.daemon.stop().catch(() => undefined);
      } else if (this.workspaceDaemons.size > this.maxOpenWorkspaces) {
        await this.evictIdleWorkspaceDaemonsIfFull();
      }
    }
  }

  private async evictIdleWorkspaceDaemonsIfFull(): Promise<void> {
    while (this.workspaceDaemons.size >= this.maxOpenWorkspaces) {
      let evictedKey: string | undefined;
      for (const [candidateKey, candidate] of this.workspaceDaemons) {
        if (candidate.inFlightCount === 0) {
          evictedKey = candidateKey;
          break;
        }
      }
      if (!evictedKey) break;
      const entry = this.workspaceDaemons.get(evictedKey);
      this.workspaceDaemons.delete(evictedKey);
      if (entry) {
        this.totalEvictions += 1;
        await entry.daemon.stop().catch(() => undefined);
      }
    }
  }

  async evictWorktree(rawWorkspaceRoot: string): Promise<boolean> {
    const workspaceRoot = canonicalHostPath(rawWorkspaceRoot);
    let evicted = false;
    const cursor = this.worktrees.get(workspaceRoot);
    if (cursor) {
      this.worktrees.delete(workspaceRoot);
      evicted = true;
    }

    for (const [key, entry] of [...this.workspaceDaemons.entries()]) {
      if (entry.workspaceRoot !== workspaceRoot) continue;
      evicted = true;
      if (entry.inFlightCount === 0) {
        this.workspaceDaemons.delete(key);
        await entry.daemon.stop().catch(() => undefined);
      } else {
        entry.pendingEvict = true;
      }
    }

    for (const [repoId, repoEntry] of [...this.repoPool.entries()]) {
      if (repoEntry.worktreeRoots.delete(workspaceRoot) && repoEntry.worktreeRoots.size === 0) {
        this.repoPool.delete(repoId);
        try { repoEntry.store?.close(); } catch {}
        evicted = true;
      }
    }

    if (evicted) this.totalEvictions += 1;
    return evicted;
  }

  async evictMissingWorktrees(): Promise<number> {
    let evictedCount = 0;
    for (const cursor of [...this.worktrees.values()]) {
      if (!existsSync(cursor.workspaceRoot) || !existsSync(cursor.repositoryAnchor)) {
        if (await this.evictWorktree(cursor.workspaceRoot)) {
          evictedCount += 1;
        }
      }
    }
    return evictedCount;
  }

  snapshot() {
    return {
      openRepoCount: this.repoPool.size,
      openRepoIds: [...this.repoPool.keys()],
      openWorkspaceStoreCount: this.workspaceDaemons.size,
      activeWorktrees: [...this.worktrees.values()],
      wasmPreloaded: this.isWasmPreloaded(),
      totalEvictions: this.totalEvictions
    };
  }

  codeFactsStorePaths(): string[] {
    return [...this.admittedCodeFactsPaths].sort();
  }

  localStorePaths(): string[] {
    return [...this.openedLocalStorePaths].sort();
  }

  /** Closes every store and refuses new ones. Every close runs; their errors are thrown together. */
  async closeAll(): Promise<void> {
    this.closed = true;
    const errors: unknown[] = [];
    for (const [, entry] of [...this.workspaceDaemons.entries()]) {
      try {
        await entry.daemon.stop();
      } catch (error) {
        errors.push(error);
      }
    }
    this.workspaceDaemons.clear();

    for (const [, repoEntry] of [...this.repoPool.entries()]) {
      try {
        repoEntry.store?.close();
      } catch (error) {
        errors.push(error);
      }
    }
    this.repoPool.clear();
    this.worktrees.clear();
    if (this.admittedCodeFactsPaths.size > 0) {
      try {
        const { settleCodeFactsSidecars } = await loadCodeFactsStore();
        for (const path of this.admittedCodeFactsPaths) {
          try {
            settleCodeFactsSidecars(path);
          } catch (error) {
            errors.push(error);
          }
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "closing the host pool failed");
  }
}

function poolClosed(): Error {
  return createCodedError("AC_PRECONDITION_FAILED", "runtime-not-running", "archctxd is draining", true);
}
