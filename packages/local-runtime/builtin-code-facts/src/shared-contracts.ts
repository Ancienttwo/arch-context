import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CODE_FACTS_ISSUE_MESSAGES,
  FailureError,
  digestJson,
  type ArchitectureDocumentationProjectionProvenanceV3,
  type CodeFactsPort,
  type CodeFactsProviderIdV1,
  type CodeFactsSnapshot,
  type EvidenceCoverageLevelV2,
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
  parseJsonOrStableYaml,
  repoScopedArchitectureId,
  type CrossRepoRelation
} from "@archcontext/core/architecture-domain";
import type {
  ArchitectureDocumentationProjectionRuntimeSnapshot,
  ArchitectureSelectorEvidenceV1,
  CapabilityImportGraph,
  CapabilitySourceFootprint
} from "@archcontext/core/projection-engine";

/** Default cap on the import-statement observations `builtinRepositoryImportPairs` keeps (#585). */
export const CODEGRAPH_IMPORT_NODE_READ_LIMIT = 64_000;
/**
 * Frozen compatibility tokens (#676). CodeGraph is retired (ADR-0059), but these values still appear
 * in contracts that outlive it: committed projection manifests and results record them as
 * `generatedFrom.codeGraphPackage`/`codeGraphVersion` (and digest them), flow-selector checks report
 * `codeGraph.version`, and the builtin store stamps `built_with_version` with the same token so
 * doctor's `requiredVersion`/`codeGraphVersion` fields stay stable. They are not a dependency
 * requirement; the product version manifest describes the engine (`runtime.codeFacts`). Changing them
 * rewrites every committed projection, so retire them only with a projection schema bump.
 */
export const REQUIRED_CODEGRAPH_PACKAGE = "@colbymchenry/codegraph" as const;
export const REQUIRED_CODEGRAPH_VERSION = "1.6.4" as const;

export const RUNTIME_BUILTIN_CALL_NAMES: ReadonlySet<string> = new Set([
  "Boolean",
  "Number",
  "String",
  "Object",
  "Array",
  "Promise",
  "Symbol",
  "BigInt",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "fetch",
  "structuredClone",
  "atob",
  "btoa",
  "require",
  "resolve",
  "join",
  "dirname",
  "basename",
  "existsSync",
  "readFileSync",
  "writeFileSync",
  "mkdirSync",
  "rmSync",
  "statSync",
  "lstatSync",
  "readdirSync"
]);

export interface RepositoryCodeFactsIssueV1 {
  code: keyof typeof CODE_FACTS_ISSUE_MESSAGES;
  message: string;
}

export interface RepositoryCodeFactsPendingChangesV1 {
  added: number;
  modified: number;
  removed: number;
}

export type RepositoryCodeFactsV1 =
  | {
      schemaVersion: "archcontext.repository-code-facts/v1";
      provider?: CodeFactsProviderIdV1;
      state: "unavailable";
      requiredVersion: typeof REQUIRED_CODEGRAPH_VERSION;
      reasonCode: "codegraph-unavailable" | "index-open-failed";
      message: string;
    }
  | {
      schemaVersion: "archcontext.repository-code-facts/v1";
      provider?: CodeFactsProviderIdV1;
      state: "index-missing";
      indexPresent: false;
      requiredVersion: typeof REQUIRED_CODEGRAPH_VERSION;
      codeGraphVersion: string;
      issues: RepositoryCodeFactsIssueV1[];
    }
  | {
      schemaVersion: "archcontext.repository-code-facts/v1";
      provider?: CodeFactsProviderIdV1;
      state: "ready" | "not-ready";
      indexPresent: true;
      requiredVersion: typeof REQUIRED_CODEGRAPH_VERSION;
      codeGraphVersion: string;
      indexBuiltWithVersion: string | null;
      extractionVersion: { builtWith: number | null; current: number | null };
      indexState: string | null;
      reindexRecommended: boolean | null;
      pendingRefs: number | null;
      pendingChanges: RepositoryCodeFactsPendingChangesV1 | null;
      issues: RepositoryCodeFactsIssueV1[];
    };

export interface RepositoryCodeFactsInspectionOptions {
  databasePath?: string;
  tier?: "compatibility" | "freshness";
}

export interface RepositoryImportPairV1 {
  from: string;
  specifier: string;
  to: string | null;
  line?: number;
}

export interface ProjectionImportPopulationV1 {
  pairs: RepositoryImportPairV1[];
  truncated: boolean;
  importNodeCount: number | null;
  importNodeLimit: number;
  importNodeLimitExceeded: boolean;
}

export interface RepositoryImportPairsV1 extends ProjectionImportPopulationV1 {
  availability: "ready" | "unavailable";
  indexedWorktreeDigest: string | null;
}

export interface RepositoryCallEdgeFactV1 {
  fromPath: string;
  toPath: string;
  fromSymbol: string;
  toSymbol: string;
  kind: "calls" | "references";
}

export interface FileTopLevelSymbolFactV1 {
  name: string;
  qualifiedName: string;
  kind: string;
  startLine: number;
  endLine: number;
  isExported: boolean;
}

export interface FileSymbolStructureFactV1 {
  path: string;
  lineCount: number;
  topLevelSymbols: FileTopLevelSymbolFactV1[];
  intraFileEdges: { from: string; to: string }[];
}

export interface IndexedFileFactV1 {
  contentHash: string;
  nodeCount: number;
  errors: number;
}

export interface RepositoryStructuralFactsV1 {
  coverage: EvidenceCoverageLevelV2;
  reasonCodes: string[];
  callEdges: RepositoryCallEdgeFactV1[];
  callEdgeCount: number;
  callEdgeLimit: number;
  callEdgeLimitExceeded: boolean;
  fileStructures: FileSymbolStructureFactV1[];
  indexedFiles: Map<string, IndexedFileFactV1>;
}

export interface ReadRepositoryStructuralFactsOptions {
  callEdgeLimit?: number;
  readFileLineCount?: (repoPath: string) => number | null;
  databasePath?: string;
}

export interface SymbolKillListCheckV1 {
  target: string;
  status: "absent" | "present" | "unknown";
  reasonCode?: string;
}

export interface VerifySymbolKillListOptions {
  codeFactsReady: boolean;
  trackedFiles?: ReadonlySet<string>;
  caseInsensitive?: boolean;
  caseAliasedUnknownPaths?: ReadonlySet<string>;
  databasePath?: string;
}

export interface CapabilityCodeGraphProjectionInputs {
  importGraphs: CapabilityImportGraph[];
  selectorEvidence: ArchitectureSelectorEvidenceV1[];
  importPopulation?: ProjectionImportPopulationV1;
}

export interface CodeGraphSymbolDeclaration {
  name: string;
  qualifiedName: string;
  startLine: number;
  endLine: number;
}

export interface CodeGraphIndexedDeclaration extends CodeGraphSymbolDeclaration {
  id: string;
  kind: string;
  path: string;
}

export interface CodeGraphCallee extends CodeGraphIndexedDeclaration {
  containerKinds: string[];
}

export interface CodeGraphSymbolReader {
  supportsPath(path: string): boolean;
  declarationsInSource(path: string, content: string): CodeGraphSymbolDeclaration[] | undefined;
  declarationsNamed(name: string): CodeGraphSymbolDeclaration[];
  indexedDeclarations(path: string, bytes: Uint8Array): CodeGraphIndexedDeclaration[] | undefined;
  callees(ids: readonly string[]): Map<string, CodeGraphCallee[]>;
  contained(ids: readonly string[]): Map<string, Set<string>>;
  close(): void;
}

export type CodeGraphSymbolReaderResult =
  | { availability: "ready"; reader: CodeGraphSymbolReader }
  | { availability: "unavailable"; reasonCode: "index-missing" | "index-open-failed" };

export function memoizedSourceDeclarations(
  reader: Pick<CodeGraphSymbolReader, "supportsPath" | "declarationsInSource">,
  contents: (path: string) => string
): (path: string) => CodeGraphSymbolDeclaration[] | undefined {
  const cache = new Map<string, CodeGraphSymbolDeclaration[] | null>();
  return (path: string) => {
    if (!reader.supportsPath(path)) return undefined;
    if (cache.has(path)) return cache.get(path) ?? undefined;
    const parsed = reader.declarationsInSource(path, contents(path));
    cache.set(path, parsed ?? null);
    return parsed;
  };
}

export interface CodeGraphProjectionHandshakeV1 {
  schemaVersion: "archcontext.codegraph-projection-handshake/v1";
  packageName: typeof REQUIRED_CODEGRAPH_PACKAGE;
  requiredVersion: typeof REQUIRED_CODEGRAPH_VERSION;
  actualVersion: string;
  binaryDigest: string;
  availability: "ready" | "unavailable";
  reasonCode?: "index-missing";
  indexedWorktreeDigest: string | null;
  graphDigest: string;
}

export interface PreparedProjectionCodeFacts extends CapabilityCodeGraphProjectionInputs {
  handshake: CodeGraphProjectionHandshakeV1;
}

export interface PreparedArchitectureDocumentationProjectionSnapshot extends PreparedProjectionCodeFacts {
  provenance: ArchitectureDocumentationProjectionProvenanceV3;
  runtimeSnapshot: ArchitectureDocumentationProjectionRuntimeSnapshot;
  sourceFiles: string[];
  footprints: CapabilitySourceFootprint[];
}

export class ProjectionCodeFactsUnavailableError extends Error {
  readonly code = "AC_CODE_FACTS_UNAVAILABLE" as const;
  constructor(readonly reasonCode: NonNullable<CodeGraphProjectionHandshakeV1["reasonCode"]>) {
    super(
      `code facts are required by .archcontext/manifest.yaml but unavailable (${reasonCode}); run \`archctx index seed\` or \`archctx sync\` and retry`
    );
    this.name = "ProjectionCodeFactsUnavailableError";
  }
}

export function projectionCodeFactsRequired(root: string): boolean {
  const path = join(root, ".archcontext/manifest.yaml");
  if (!existsSync(path)) return false;
  let manifest: Json;
  try {
    manifest = parseJsonOrStableYaml(readFileSync(path, "utf8"), ".archcontext/manifest.yaml");
  } catch {
    return false;
  }
  const codeFacts = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest.codeFacts : undefined;
  return !!codeFacts && typeof codeFacts === "object" && !Array.isArray(codeFacts) && codeFacts.required === true;
}

export function assertProjectionCodeFactsAvailable(root: string, prepared: PreparedProjectionCodeFacts): void {
  if (prepared.handshake.availability === "ready" || !projectionCodeFactsRequired(root)) return;
  throw new ProjectionCodeFactsUnavailableError(prepared.handshake.reasonCode ?? "index-missing");
}

export function codeFactsReadFailure({
  facts,
  retryable
}: {
  facts: RepositoryCodeFactsV1;
  retryable: boolean;
}): FailureError {
  if (facts.state === "index-missing") return new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-missing");
  if (facts.state === "unavailable") {
    return facts.reasonCode === "index-open-failed"
      ? new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed")
      : new FailureError("AC_CODE_FACTS_UNAVAILABLE", "code-facts-unavailable", {}, {
          action: "inspect-diagnostics",
          retryable: false
        });
  }
  const issues = facts.state === "not-ready" ? facts.issues : [];
  return new FailureError(
    "AC_CODE_FACTS_UNAVAILABLE",
    "code-facts-read-not-ready",
    { issues },
    retryable ? { retryable: true } : {}
  );
}

export function assertNoCodeGraphInternalPathAccess(path: string): void {
  const normalized = path.replaceAll("\\", "/");
  if (
    normalized === ".codegraph" ||
    normalized.startsWith(".codegraph/") ||
    normalized.includes("/.codegraph/") ||
    normalized.endsWith("/.codegraph") ||
    normalized.includes("codegraph.sqlite")
  ) {
    throw new Error("ArchContext must not read CodeGraph internal storage");
  }
}

export interface CodeGraphSelectorIndex {
  getNodesByName(name: string): unknown[];
  getNodesInFile(path: string): unknown[];
  getNode(id: string): unknown;
  getOutgoingEdges(id: string): unknown[];
  close(): void;
}

export interface CodeGraphIndexSeedOptions {
  databasePath?: string;
  timeoutMs?: number;
}

// --- Pure in-memory CodeFactsPort provider seam for deterministic test doubles ---

export interface CodeGraphReadTarget {
  root: string;
  identity?: string;
}

export interface CodeGraphProvider {
  version: string;
  capabilities: string[];
  prepareSync?(workspaceRoot: string): void;
  assertReady?(workspaceRoot: string): void;
  indexAll(workspaceRoot: string): Promise<Pick<CodeFactsSnapshot, "codeGraphBase" | "codeGraphKept"> | void>;
  indexIdentity(workspaceRoot: string): string | undefined;
  buildContext(
    target: CodeGraphReadTarget,
    task: string,
    options: { maxSymbols: number; includeSource: boolean; changedPaths?: string[] }
  ): Promise<NormalizedCodeContext>;
  findSymbols(target: CodeGraphReadTarget, query: SymbolQuery): Promise<NormalizedSymbol[]>;
}

interface VerifiedCodeFacts {
  identity: string;
  snapshot: CodeFactsSnapshot;
  workspace: WorkspaceRef;
}

function normalizeChangedPaths(paths: string[]): string[] {
  return [...new Set(
    paths
      .map((path) => path.trim().replaceAll("\\", "/"))
      .filter((path) => path.length > 0 && !path.startsWith("/") && !path.includes(".."))
  )].sort();
}

function codeFactsNotReady(): FailureError {
  return new FailureError(
    "AC_CODE_FACTS_NOT_READY",
    "code-facts-not-ready",
    { issues: [{ code: "index-incomplete", message: CODE_FACTS_ISSUE_MESSAGES["index-incomplete"] }] },
    { action: "rebuild-code-facts", retryable: true }
  );
}

export class CodeGraphAdapter implements CodeFactsPort {
  readonly #verified = new Map<string, VerifiedCodeFacts>();
  #latestRoot?: string;

  constructor(private readonly provider: CodeGraphProvider) {}

  prepareSync(workspaceRoot: string): void {
    this.assertCompatible();
    this.provider.prepareSync?.(workspaceRoot);
  }

  async ensureReady(workspace: WorkspaceRef, options: { syncOnMiss?: boolean } = {}): Promise<CodeFactsSnapshot> {
    this.assertCompatible();
    const root = workspace.root;
    const verified = this.#verified.get(root);
    if (!verified && options.syncOnMiss) return this.sync({ workspace });
    this.#verified.delete(root);
    this.#latestRoot = undefined;
    this.provider.assertReady?.(root);
    const identity = this.provider.indexIdentity(root);
    if (identity === undefined) throw codeFactsNotReady();
    const snapshot = verified?.snapshot ?? this.snapshotOf(root, []);
    this.#verified.set(root, { identity, snapshot, workspace });
    this.#latestRoot = root;
    return snapshot;
  }

  async sync(input: { workspace: WorkspaceRef; changedPaths?: string[] }): Promise<CodeFactsSnapshot> {
    this.assertCompatible();
    const root = input.workspace.root;
    this.#verified.delete(root);
    this.#latestRoot = undefined;
    const report = await this.provider.indexAll(root);
    const snapshot = this.snapshotOf(root, input.changedPaths ?? [], report ?? undefined);
    const identity = this.provider.indexIdentity(root);
    if (identity !== undefined) {
      this.#verified.set(root, { identity, snapshot, workspace: input.workspace });
      this.#latestRoot = root;
    }
    return snapshot;
  }

  private snapshotOf(
    root: string,
    changedPaths: string[],
    report?: Pick<CodeFactsSnapshot, "codeGraphBase" | "codeGraphKept">
  ): CodeFactsSnapshot {
    return {
      provider: "codegraph",
      version: this.provider.version,
      schemaDigest: digestJson({
        package: REQUIRED_CODEGRAPH_PACKAGE,
        version: this.provider.version,
        capabilities: this.provider.capabilities
      }),
      indexedAt: new Date(0).toISOString(),
      workspaceDigest: digestJson({ root, changedPaths }),
      ...(report?.codeGraphBase ? { codeGraphBase: report.codeGraphBase } : {}),
      ...(report?.codeGraphKept?.length ? { codeGraphKept: report.codeGraphKept } : {})
    };
  }

  async buildTaskContext(input: {
    workspace: WorkspaceRef;
    task: string;
    maxSymbols: number;
    includeSource: boolean;
    changedPaths?: string[];
  }): Promise<NormalizedCodeContext> {
    this.assertCompatible();
    return this.provider.buildContext(this.readTarget(input.workspace), input.task, {
      maxSymbols: input.maxSymbols,
      includeSource: input.includeSource,
      changedPaths: normalizeChangedPaths(input.changedPaths ?? [])
    });
  }

  async findSymbols(query: SymbolQuery, workspace: WorkspaceRef): Promise<NormalizedSymbol[]> {
    this.assertCompatible();
    return this.provider.findSymbols(this.readTarget(workspace), query);
  }

  private readTarget(workspace: WorkspaceRef): CodeGraphReadTarget {
    const verified = this.#verified.get(workspace.root);
    if (!verified) throw codeFactsNotReady();
    return { root: workspace.root, identity: verified.identity };
  }

  async resolveEvidence(selectors: SourceSelector[], workspace?: WorkspaceRef): Promise<ObservedEvidence[]> {
    const root = workspace?.root ?? this.#latestRoot;
    const verified = root === undefined ? undefined : this.#verified.get(root);
    if (!verified) throw new Error("CodeGraph snapshot unavailable; call ensureReady first");
    return selectors.map((selector, index) => ({
      id: `evidence_${index + 1}`,
      selector,
      summary: `Resolved ${selector.symbolId ?? selector.path} via CodeGraph adapter`,
      confidence: "observed",
      snapshot: {
        repositoryId: verified.workspace.repositoryId,
        headSha: verified.workspace.headSha,
        worktreeDigest: verified.snapshot.workspaceDigest
      }
    }));
  }

  private assertCompatible(): void {
    if (this.provider.version !== REQUIRED_CODEGRAPH_VERSION) {
      throw new Error(`CodeGraph ${REQUIRED_CODEGRAPH_VERSION} required, got ${this.provider.version}`);
    }
    for (const capability of ["index", "context"]) {
      if (!this.provider.capabilities.includes(capability)) {
        throw new Error(`CodeGraph capability missing: ${capability}`);
      }
    }
  }
}

export interface LandscapeContextInput {
  task: string;
  workspaces: WorkspaceRef[];
  maxSymbols: number;
  includeSource: boolean;
  activeRepositoryIds?: string[];
}

export class MultiRepoCodeGraphAdapter {
  private readonly adapters = new Map<string, CodeGraphAdapter>();

  constructor(private readonly providers: Record<string, CodeGraphProvider>) {}

  async syncRepositories(workspaces: WorkspaceRef[]): Promise<CodeFactsSnapshot[]> {
    const snapshots: CodeFactsSnapshot[] = [];
    for (const workspace of workspaces) {
      snapshots.push(await this.adapterFor(workspace.repositoryId).sync({ workspace }));
    }
    return snapshots;
  }

  async buildLandscapeTaskContext(input: LandscapeContextInput): Promise<NormalizedCodeContext> {
    const active = new Set(input.activeRepositoryIds ?? input.workspaces.map((workspace) => workspace.repositoryId));
    const selected = input.workspaces.filter((workspace) => active.has(workspace.repositoryId));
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
        repositories: selected.map((workspace) => workspace.repositoryId),
        symbols,
        edges,
        includeSource: input.includeSource
      })
    };
  }

  crossRepoImpact(relations: CrossRepoRelation[], repositoryId: string): CrossRepoRelation[] {
    return relations
      .filter((relation) => relation.source.repositoryId === repositoryId || relation.target.repositoryId === repositoryId)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  private adapterFor(repositoryId: string): CodeGraphAdapter {
    let adapter = this.adapters.get(repositoryId);
    if (!adapter) {
      const provider = this.providers[repositoryId];
      if (!provider) throw new Error(`CodeGraph provider missing for repository: ${repositoryId}`);
      adapter = new CodeGraphAdapter(provider);
      this.adapters.set(repositoryId, adapter);
    }
    return adapter;
  }
}
