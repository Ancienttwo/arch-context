import { resolve } from "node:path";
import { repoScopedArchitectureId, type CrossRepoRelation } from "@archcontext/core/architecture-domain";
import {
  CODE_FACTS_DECLARATION_KINDS,
  CODE_FACTS_ISSUE_MESSAGES,
  FailureError,
  digestJson,
  type CodeFactsDeclarationKindV1,
  type CodeFactsPort,
  type CodeFactsSnapshot,
  type ExtractedBlobFactsV1,
  type Json,
  type NormalizedCodeContext,
  type NormalizedEdge,
  type NormalizedSymbol,
  type ObservedEvidence,
  type SourceSelector,
  type SymbolQuery,
  type WorkspaceRef
} from "@archcontext/contracts";
import {
  EXTRACTION_VERSION,
  PINNED_WASM_ARTIFACT_DIGESTS,
  preloadCodeFactsGrammars
} from "../../code-facts-extractor/src/index";
import {
  CODE_FACTS_STORE_SCHEMA_VERSION,
  CodeFactsBlobStore,
  defaultCodeFactsStorePath,
  type BlobFactKeyV1
} from "../../code-facts-store/src/index";
import type { LandscapeContextInput } from "./shared-contracts";
import { readHeadCommitterDate } from "../../../storage/git-adapter/src/index";
import { defaultJiebaSearchTokenizer } from "../../search-tokenizer/src/index";
import {
  buildResolvedL2Graph,
  declarationSymbolId,
  resolveImportTargetForLanguage
} from "./module-resolver";
import {
  assertBuiltinRepositoryCodeFactsReady,
  builtinCodeFactsStorePresent
} from "./repository-facts";
import {
  buildWorktreeTreeManifest,
  syncBuiltinTreeFacts,
  type BuiltinTreeManifestV1
} from "./tree-manifest";

export const BUILTIN_CODE_FACTS_VERSION = `builtin-v${EXTRACTION_VERSION}`;

export const BUILTIN_CODE_FACTS_SCHEMA_DIGEST = digestJson({
  provider: "builtin",
  storeSchemaVersion: CODE_FACTS_STORE_SCHEMA_VERSION,
  extractorVersion: EXTRACTION_VERSION,
  wasmArtifacts: PINNED_WASM_ARTIFACT_DIGESTS
} as unknown as Json);

const GENERATED_PATH_PATTERN = /(?:^|\/)(?:dist|build|out|coverage|generated|__generated__)\/|\.(?:gen|generated|min)\.[A-Za-z0-9]+$/i;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isGeneratedPath(path: string): boolean {
  return GENERATED_PATH_PATTERN.test(path);
}

function normalizeChangedPaths(paths: readonly string[]): string[] {
  return [...new Set(
    paths
      .map((path) => path.trim().replaceAll("\\", "/"))
      .filter((path) => path.length > 0 && !path.startsWith("/") && !path.includes(".."))
  )].sort(compareText);
}

function builtinNotReadyError(
  code: keyof typeof CODE_FACTS_ISSUE_MESSAGES = "index-incomplete"
): FailureError {
  return new FailureError(
    "AC_CODE_FACTS_NOT_READY",
    "code-facts-not-ready",
    { issues: [{ code, message: CODE_FACTS_ISSUE_MESSAGES[code] }] },
    { action: "rebuild-code-facts", retryable: true }
  );
}

function deterministicIndexedAt(root: string): string {
  try {
    return readHeadCommitterDate(root);
  } catch {
    return new Date(0).toISOString();
  }
}

interface VerifiedBuiltinWorkspace {
  readonly root: string;
  readonly databasePath: string;
  readonly treeFactsDigest: string;
  readonly snapshot: CodeFactsSnapshot;
  readonly workspace: WorkspaceRef;
  readonly manifest: BuiltinTreeManifestV1;
}

export interface BuiltinCodeFactsAdapterOptions {
  /** Optional explicit `code-facts.sqlite` path override (defaults to `defaultCodeFactsStorePath(root)`). */
  databasePath?: string;
}

/**
 * Built-in `CodeFactsPort` implementation backed by `web-tree-sitter` WASM grammars and the
 * repository-scoped `code-facts.sqlite` content-addressed blob store (`ADR-0059` §2–§3).
 *
 * - Never creates `.codegraph/`, `.gitignore`, lock files, or scratch copies inside any worktree.
 * - `ensureReady` verifies the shared SQLite store strictly read-only unless `syncOnMiss` is set.
 * - `sync` parses only newly introduced or modified blobs and closes its writer lock immediately.
 */
export class BuiltinCodeFactsAdapter implements CodeFactsPort {
  readonly #verified = new Map<string, VerifiedBuiltinWorkspace>();
  #latestRoot?: string;
  readonly #databasePathOverride?: string;

  constructor(options: BuiltinCodeFactsAdapterOptions = {}) {
    this.#databasePathOverride = options.databasePath;
  }

  private resolveStorePath(workspaceRoot: string): string {
    return this.#databasePathOverride ?? defaultCodeFactsStorePath(workspaceRoot);
  }

  prepareSync(workspaceRoot: string): void {
    const resolvedRoot = resolve(workspaceRoot);
    const dbPath = this.resolveStorePath(resolvedRoot);
    if (builtinCodeFactsStorePresent(resolvedRoot, dbPath)) {
      assertBuiltinRepositoryCodeFactsReady(resolvedRoot, { databasePath: dbPath, tier: "compatibility" });
    }
  }

  async ensureReady(workspace: WorkspaceRef, options: { syncOnMiss?: boolean } = {}): Promise<CodeFactsSnapshot> {
    const resolvedRoot = resolve(workspace.root);
    const dbPath = this.resolveStorePath(resolvedRoot);
    const existing = this.#verified.get(resolvedRoot);

    if (builtinCodeFactsStorePresent(resolvedRoot, dbPath)) {
      try {
        assertBuiltinRepositoryCodeFactsReady(resolvedRoot, { databasePath: dbPath, tier: "compatibility" });
      } catch (error) {
        this.#verified.delete(resolvedRoot);
        if (this.#latestRoot === resolvedRoot) this.#latestRoot = undefined;
        throw error;
      }
    } else if (!existing && options.syncOnMiss) {
      return this.sync({ workspace });
    }

    this.#verified.delete(resolvedRoot);
    this.#latestRoot = undefined;

    const store = CodeFactsBlobStore.openReadOnly(dbPath);
    if (!store) {
      if (options.syncOnMiss) return this.sync({ workspace });
      throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-missing");
    }

    let manifest: BuiltinTreeManifestV1;
    let missingCount = 0;
    try {
      const built = buildWorktreeTreeManifest(resolvedRoot, store);
      manifest = built.manifest;
      const keys: BlobFactKeyV1[] = manifest.entries.map((entry) => ({
        blobSha256: entry.blobSha256,
        language: entry.language,
        extractorVersion: EXTRACTION_VERSION
      }));
      missingCount = store.missingBlobKeys(keys).length;
    } finally {
      store.close();
    }

    if (missingCount > 0) {
      if (options.syncOnMiss) return this.sync({ workspace });
      throw builtinNotReadyError("pending-source-changes");
    }

    // A cached snapshot is reused only while the worktree still has the same tree facts and HEAD;
    // otherwise resolveEvidence would report the previous commit's SHA and line ranges as observed.
    if (
      existing
      && existing.treeFactsDigest === manifest.treeFactsDigest
      && existing.workspace.headSha === workspace.headSha
    ) {
      this.#verified.set(resolvedRoot, existing);
      this.#latestRoot = resolvedRoot;
      return existing.snapshot;
    }

    // Missing blobs are already 0 here, so read-only queries never need eager WASM grammar preload.
    const snapshot = this.buildSnapshot(resolvedRoot, manifest.treeFactsDigest);
    this.#verified.set(resolvedRoot, {
      root: resolvedRoot,
      databasePath: dbPath,
      treeFactsDigest: manifest.treeFactsDigest,
      snapshot,
      workspace: { ...workspace, root: resolvedRoot },
      manifest
    });
    this.#latestRoot = resolvedRoot;
    return snapshot;
  }

  async sync(input: { workspace: WorkspaceRef; changedPaths?: string[] }): Promise<CodeFactsSnapshot> {
    const resolvedRoot = resolve(input.workspace.root);
    this.#verified.delete(resolvedRoot);
    this.#latestRoot = undefined;

    const synced = await syncBuiltinTreeFacts(resolvedRoot, {
      ...(this.#databasePathOverride ? { databasePath: this.#databasePathOverride } : {})
    });

    const snapshot = this.buildSnapshot(resolvedRoot, synced.manifest.treeFactsDigest);
    this.#verified.set(resolvedRoot, {
      root: resolvedRoot,
      databasePath: synced.databasePath,
      treeFactsDigest: synced.manifest.treeFactsDigest,
      snapshot,
      workspace: { ...input.workspace, root: resolvedRoot },
      manifest: synced.manifest
    });
    this.#latestRoot = resolvedRoot;
    return snapshot;
  }

  private buildSnapshot(root: string, treeFactsDigest: string): CodeFactsSnapshot {
    return {
      provider: "builtin",
      version: BUILTIN_CODE_FACTS_VERSION,
      schemaDigest: BUILTIN_CODE_FACTS_SCHEMA_DIGEST,
      indexedAt: deterministicIndexedAt(root),
      workspaceDigest: treeFactsDigest
    };
  }

  private openVerifiedReadState(workspace: WorkspaceRef): {
    verified: VerifiedBuiltinWorkspace;
    blobsByPath: Map<string, ExtractedBlobFactsV1>;
    store: CodeFactsBlobStore;
  } {
    const resolvedRoot = resolve(workspace.root);
    const verified = this.#verified.get(resolvedRoot);
    if (!verified) throw builtinNotReadyError("index-incomplete");

    const store = CodeFactsBlobStore.openReadOnly(verified.databasePath);
    if (!store) {
      this.#verified.delete(resolvedRoot);
      throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-missing");
    }

    try {
      const blobsByPath = new Map<string, ExtractedBlobFactsV1>();
      for (const entry of verified.manifest.entries) {
        const blob = store.readBlobFacts({
          blobSha256: entry.blobSha256,
          language: entry.language,
          extractorVersion: EXTRACTION_VERSION
        });
        if (!blob) {
          this.#verified.delete(resolvedRoot);
          throw builtinNotReadyError("index-incomplete");
        }
        blobsByPath.set(entry.path, blob);
      }
      return { verified, blobsByPath, store };
    } catch (error) {
      store.close();
      throw error;
    }
  }

  async findSymbols(query: SymbolQuery, workspace: WorkspaceRef): Promise<NormalizedSymbol[]> {
    const { verified, store } = this.openVerifiedReadState(workspace);
    try {
      const limit = Math.max(1, Math.min(query.limit ?? 10, 500));
      const allowedKinds = query.kinds?.filter((k): k is CodeFactsDeclarationKindV1 =>
        (CODE_FACTS_DECLARATION_KINDS as readonly string[]).includes(k)
      );
      if (query.kinds && query.kinds.length > 0 && (!allowedKinds || allowedKinds.length === 0)) {
        return [];
      }

      const pathsByBlobLang = new Map<string, string[]>();
      const allowedBlobs = new Set<string>();
      for (const entry of verified.manifest.entries) {
        const key = `${entry.blobSha256}|${entry.language}`;
        allowedBlobs.add(key);
        const list = pathsByBlobLang.get(key) ?? [];
        list.push(entry.path);
        pathsByBlobLang.set(key, list);
      }

      const ftsHits = store.searchDeclarations(query.query, {
        extractorVersion: EXTRACTION_VERSION,
        allowedBlobs,
        ...(allowedKinds && allowedKinds.length > 0 ? { kinds: allowedKinds } : {}),
        limit: Math.max(limit * 4, 32)
      });

      const candidates: { symbol: NormalizedSymbol; score: number; generated: number }[] = [];
      for (const hit of ftsHits) {
        const paths = pathsByBlobLang.get(`${hit.blobSha256}|${hit.language}`) ?? [];
        for (const path of paths) {
          candidates.push({
            symbol: {
              id: declarationSymbolId(path, hit),
              name: hit.name,
              kind: hit.kind,
              path,
              range: { startLine: hit.startLine, endLine: hit.endLine }
            },
            score: hit.score,
            generated: isGeneratedPath(path) ? 1 : 0
          });
        }
      }

      candidates.sort(
        (a, b) =>
          a.generated - b.generated ||
          b.score - a.score ||
          compareText(a.symbol.path, b.symbol.path) ||
          (a.symbol.range?.startLine ?? 0) - (b.symbol.range?.startLine ?? 0) ||
          compareText(a.symbol.id, b.symbol.id)
      );

      return candidates.slice(0, limit).map((c) => c.symbol);
    } finally {
      store.close();
    }
  }

  async buildTaskContext(input: {
    workspace: WorkspaceRef;
    task: string;
    maxSymbols: number;
    includeSource: boolean;
    changedPaths?: string[];
  }): Promise<NormalizedCodeContext> {
    const { verified, blobsByPath, store } = this.openVerifiedReadState(input.workspace);
    try {
      const maxSymbols = Math.max(1, input.maxSymbols);
      const changedPaths = normalizeChangedPaths(input.changedPaths ?? []);
      const changedSet = new Set(changedPaths);
      const l2 = buildResolvedL2Graph(verified.manifest, blobsByPath);

      const queryTerms = defaultJiebaSearchTokenizer().tokenize([input.task, ...changedPaths].join(" "));
      const allowedBlobs = new Set(
        verified.manifest.entries.map((e) => `${e.blobSha256}|${e.language}`)
      );

      const ftsScoreByDeclId = new Map<string, number>();
      const pathsByBlobLang = new Map<string, string[]>();
      for (const entry of verified.manifest.entries) {
        const key = `${entry.blobSha256}|${entry.language}`;
        const list = pathsByBlobLang.get(key) ?? [];
        list.push(entry.path);
        pathsByBlobLang.set(key, list);
      }

      for (const term of queryTerms.slice(0, 12)) {
        if (!/^[a-z0-9]+$/i.test(term)) continue;
        const hits = store.searchDeclarations(term, {
          extractorVersion: EXTRACTION_VERSION,
          allowedBlobs,
          limit: Math.max(maxSymbols * 4, 24)
        });
        for (const hit of hits) {
          for (const path of pathsByBlobLang.get(`${hit.blobSha256}|${hit.language}`) ?? []) {
            const symId = declarationSymbolId(path, hit);
            ftsScoreByDeclId.set(symId, (ftsScoreByDeclId.get(symId) ?? 0) + hit.score + 5);
          }
        }
      }

      const scoredSymbols: { symbol: NormalizedSymbol; score: number; generated: number }[] = [];
      for (const entry of verified.manifest.entries) {
        const lowerPath = entry.path.toLowerCase();
        const pathTermHits = queryTerms.filter((t) => lowerPath.includes(t.toLowerCase())).length;
        const changedBoost = changedSet.has(entry.path) ? 50 : 0;
        const generated = isGeneratedPath(entry.path) ? 1 : 0;

        for (const decl of l2.declarationsByPath.get(entry.path) ?? []) {
          const ftsScore = ftsScoreByDeclId.get(decl.id) ?? 0;
          const totalScore = ftsScore + changedBoost + pathTermHits * 8 + (decl.isExported ? 2 : 0);
          if (totalScore <= 0 && verified.manifest.entries.length > maxSymbols) continue;
          scoredSymbols.push({
            symbol: {
              id: decl.id,
              name: decl.name,
              kind: decl.kind,
              path: entry.path,
              range: { startLine: decl.startLine, endLine: decl.endLine }
            },
            score: totalScore,
            generated
          });
        }
      }

      if (scoredSymbols.length === 0) {
        for (const entry of verified.manifest.entries) {
          for (const decl of l2.topLevelByPath.get(entry.path) ?? []) {
            scoredSymbols.push({
              symbol: {
                id: decl.id,
                name: decl.name,
                kind: decl.kind,
                path: entry.path,
                range: { startLine: decl.startLine, endLine: decl.endLine }
              },
              score: decl.isExported ? 2 : 1,
              generated: isGeneratedPath(entry.path) ? 1 : 0
            });
          }
        }
      }

      scoredSymbols.sort(
        (a, b) =>
          a.generated - b.generated ||
          b.score - a.score ||
          compareText(a.symbol.path, b.symbol.path) ||
          (a.symbol.range?.startLine ?? 0) - (b.symbol.range?.startLine ?? 0) ||
          compareText(a.symbol.id, b.symbol.id)
      );

      const symbols = scoredSymbols.slice(0, maxSymbols).map((s) => s.symbol);
      const relevantFiles = [...new Set([...changedPaths, ...symbols.map((s) => s.path)])];
      const relevantFileSet = new Set(relevantFiles);
      const selectedSymbolIds = new Set(symbols.map((s) => s.id));

      const edgeMap = new Map<string, NormalizedEdge>();
      for (const entry of verified.manifest.entries) {
        if (!relevantFileSet.has(entry.path) && relevantFileSet.size > 0) continue;
        const blob = blobsByPath.get(entry.path);
        if (!blob) continue;
        for (const imp of blob.imports) {
          const resolvedPaths = resolveImportTargetForLanguage(
            l2.moduleIndex,
            entry.path,
            entry.language,
            imp.specifier,
            imp.importedName
          );
          for (const targetPath of resolvedPaths) {
            const source = `file:${entry.path}`;
            const target = `file:${targetPath}`;
            edgeMap.set(`imports:${source}:${target}`, {
              source,
              target,
              kind: "imports",
              confidence: "high"
            });
          }
        }
      }

      for (const symId of selectedSymbolIds) {
        for (const callEdge of l2.outgoingSymbolEdges.get(symId) ?? []) {
          if (callEdge.kind !== "calls") continue;
          const key = `calls:${callEdge.fromId}:${callEdge.toId}`;
          edgeMap.set(key, {
            source: callEdge.fromId,
            target: callEdge.toId,
            kind: "calls",
            confidence: "high"
          });
        }
      }

      const edges = [...edgeMap.values()].sort(
        (a, b) => compareText(a.kind, b.kind) || compareText(a.source, b.source) || compareText(a.target, b.target)
      );

      const evidence: ObservedEvidence[] = symbols.map((symbol, index) => ({
        id: `evidence_${index + 1}`,
        selector: {
          path: symbol.path,
          symbolId: symbol.id,
          startLine: symbol.range?.startLine,
          endLine: symbol.range?.endLine
        },
        summary: `Observed by builtin code-facts engine for task: ${input.task}`,
        confidence: "observed",
        snapshot: {
          repositoryId: verified.workspace.repositoryId,
          headSha: verified.workspace.headSha,
          worktreeDigest: verified.treeFactsDigest
        }
      }));

      return {
        task: input.task,
        symbols,
        edges,
        evidence,
        digest: digestJson({
          task: input.task,
          symbols,
          edges,
          includeSource: input.includeSource,
          relevantFiles
        } as unknown as Json)
      };
    } finally {
      store.close();
    }
  }

  async resolveEvidence(selectors: SourceSelector[], workspace?: WorkspaceRef): Promise<ObservedEvidence[]> {
    const targetRoot = workspace ? resolve(workspace.root) : this.#latestRoot;
    const verified = targetRoot === undefined ? undefined : this.#verified.get(targetRoot);
    if (!verified) {
      throw new Error("Builtin code-facts snapshot unavailable; call ensureReady first");
    }

    const store = CodeFactsBlobStore.openReadOnly(verified.databasePath);
    try {
      const entryByPath = new Map(verified.manifest.entries.map((e) => [e.path, e]));
      return selectors.map((selector, index) => {
        let resolvedSelector: SourceSelector = selector;
        const entry = entryByPath.get(selector.path);
        if (store && entry && selector.symbolId && selector.startLine === undefined) {
          const blob = store.readBlobFacts({
            blobSha256: entry.blobSha256,
            language: entry.language,
            extractorVersion: EXTRACTION_VERSION
          });
          const matchedDecl = blob?.declarations.find(
            (d) =>
              declarationSymbolId(selector.path, d) === selector.symbolId ||
              d.qualifiedName === selector.symbolId ||
              d.name === selector.symbolId
          );
          if (matchedDecl) {
            resolvedSelector = {
              ...selector,
              startLine: matchedDecl.startLine,
              endLine: matchedDecl.endLine
            };
          }
        }
        return {
          id: `evidence_${index + 1}`,
          selector: resolvedSelector,
          summary: `Resolved ${selector.symbolId ?? selector.path} via builtin code-facts adapter`,
          confidence: "observed",
          snapshot: {
            repositoryId: verified.workspace.repositoryId,
            headSha: verified.workspace.headSha,
            worktreeDigest: verified.snapshot.workspaceDigest
          }
        };
      });
    } finally {
      store?.close();
    }
  }
}

/**
 * Multi-repository coordinator for `BuiltinCodeFactsAdapter`, mirroring `MultiRepoProviderCodeFactsAdapter`.
 */
export class MultiRepoBuiltinCodeFactsAdapter {
  readonly #adapters = new Map<string, BuiltinCodeFactsAdapter>();

  constructor(private readonly storePathsByRepo: Record<string, string | undefined> = {}) {}

  private adapterFor(repositoryId: string): BuiltinCodeFactsAdapter {
    let adapter = this.#adapters.get(repositoryId);
    if (!adapter) {
      const dbPath = this.storePathsByRepo[repositoryId];
      adapter = new BuiltinCodeFactsAdapter(dbPath ? { databasePath: dbPath } : {});
      this.#adapters.set(repositoryId, adapter);
    }
    return adapter;
  }

  async syncRepositories(workspaces: WorkspaceRef[]): Promise<CodeFactsSnapshot[]> {
    const snapshots: CodeFactsSnapshot[] = [];
    for (const workspace of workspaces) {
      snapshots.push(await this.adapterFor(workspace.repositoryId).sync({ workspace }));
    }
    return snapshots;
  }

  async buildLandscapeTaskContext(input: LandscapeContextInput): Promise<NormalizedCodeContext> {
    const active = new Set(input.activeRepositoryIds ?? input.workspaces.map((w) => w.repositoryId));
    const selected = input.workspaces.filter((w) => active.has(w.repositoryId));
    const perRepoMax = Math.max(1, Math.ceil(input.maxSymbols / Math.max(1, selected.length)));
    const contexts: { workspace: WorkspaceRef; context: NormalizedCodeContext }[] = [];

    for (const workspace of selected) {
      const adapter = this.adapterFor(workspace.repositoryId);
      await adapter.ensureReady(workspace);
      contexts.push({
        workspace,
        context: await adapter.buildTaskContext({
          workspace,
          task: input.task,
          maxSymbols: perRepoMax,
          includeSource: input.includeSource
        })
      });
    }

    const symbols = contexts.flatMap(({ workspace, context }) =>
      context.symbols.map((symbol) => ({
        ...symbol,
        id: repoScopedArchitectureId(workspace.repositoryId, symbol.id),
        path: `${workspace.repositoryId}:${symbol.path}`
      }))
    );
    const edges = contexts.flatMap(({ workspace, context }) =>
      context.edges.map((edge) => ({
        ...edge,
        source: repoScopedArchitectureId(workspace.repositoryId, edge.source),
        target: repoScopedArchitectureId(workspace.repositoryId, edge.target)
      }))
    );
    const evidence = contexts.flatMap(({ workspace, context }) =>
      context.evidence.map((item) => ({
        ...item,
        snapshot: {
          ...item.snapshot,
          repositoryId: workspace.repositoryId,
          headSha: workspace.headSha
        }
      }))
    );

    return {
      task: input.task,
      symbols: symbols.slice(0, input.maxSymbols),
      edges,
      evidence,
      digest: digestJson({
        task: input.task,
        repositories: selected.map((w) => w.repositoryId),
        symbols,
        edges,
        includeSource: input.includeSource
      } as unknown as Json)
    };
  }

  crossRepoImpact(relations: CrossRepoRelation[], repositoryId: string): CrossRepoRelation[] {
    return relations
      .filter((r) => r.source.repositoryId === repositoryId || r.target.repositoryId === repositoryId)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}
