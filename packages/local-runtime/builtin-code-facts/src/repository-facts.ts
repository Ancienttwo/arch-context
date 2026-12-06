import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  CODE_FACTS_ISSUE_MESSAGES,
  FailureError,
  INDEX_SEED_SCHEMA_VERSION,
  digestJson,
  type CodeFactsProviderIdV1,
  type IndexSeedResultV1,
  type Json
} from "@archcontext/contracts";
import { parseJsonOrStableYaml } from "@archcontext/core/architecture-domain";
import { REQUIRED_CODEGRAPH_PACKAGE, REQUIRED_CODEGRAPH_VERSION } from "./shared-contracts";
import {
  ARCHITECTURE_DOCS_LAYOUT_VERSION,
  ARCHITECTURE_DOCS_RENDERER_VERSION,
  architectureDocumentationProjectionProvenance,
  architectureDocumentationProjectionWorktreeDigest,
  digestArchitectureDocumentationSourceTree,
  loadCapabilitySourceFootprints,
  type CapabilitySourceFootprint,
  type NativeModel
} from "@archcontext/core/projection-engine";
import {
  EXTRACTION_VERSION,
  preloadCodeFactsGrammars
} from "../../code-facts-extractor/src/index";
import {
  CodeFactsBlobStore,
  defaultCodeFactsStorePath,
  type BlobFactKeyV1
} from "../../code-facts-store/src/index";
import type {
  PreparedArchitectureDocumentationProjectionSnapshot,
  PreparedProjectionCodeFacts,
  RepositoryCodeFactsIssueV1,
  RepositoryCodeFactsV1
} from "./shared-contracts";
import {
  decodeUtf8,
  findRepositoryRoot,
  listGitVisibleFiles,
  readOnlyGit,
  stripGitLineTerminator
} from "../../git-adapter/src/index";
import {
  BUILTIN_CODE_FACTS_SCHEMA_DIGEST
} from "./adapter";
import {
  loadBuiltinCapabilityProjectionInputs
} from "./module-resolver";
import {
  ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV,
  buildWorktreeTreeManifest,
  syncBuiltinTreeFacts,
  syncBuiltinTreeFactsSync
} from "./tree-manifest";

const REPOSITORY_CODE_FACTS_SCHEMA = "archcontext.repository-code-facts/v1" as const;
const BUILTIN_OPEN_FAILED_MESSAGE = "Code-facts SQLite store could not be opened and read read-only";

function pathExistsNoFollow(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function isRegularFileNoFollow(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function makeIssue(code: RepositoryCodeFactsIssueV1["code"]): RepositoryCodeFactsIssueV1 {
  return { code, message: CODE_FACTS_ISSUE_MESSAGES[code] };
}

/**
 * Doctor warnings for CodeGraph settings that ADR-0059 S5 retired: they are ignored, and the
 * repository always reads the builtin store.
 */
export function retiredCodeFactsProviderWarnings(
  root: string,
  env: Record<string, string | undefined> = process.env
): string[] {
  const warnings: string[] = [];
  if (env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV]?.trim().toLowerCase() === "codegraph") {
    warnings.push(`${ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV}=codegraph is ignored: CodeGraph was retired (ADR-0059); code facts always come from the builtin store. Unset it and run archctx index seed.`);
  }
  if (readManifestCodeFactsProvider(root) === "codegraph") {
    warnings.push(".archcontext/manifest.yaml codeFacts.provider: codegraph is ignored: CodeGraph was retired (ADR-0059); code facts always come from the builtin store. Remove it and run archctx index seed.");
  }
  return warnings;
}

/**
 * Reads explicit `codeFacts.provider` declared in `.archcontext/manifest.yaml`, if present.
 */
export function readManifestCodeFactsProvider(root: string): CodeFactsProviderIdV1 | undefined {
  const manifestPath = join(root, ".archcontext/manifest.yaml");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const parsed = parseJsonOrStableYaml(readFileSync(manifestPath, "utf8"), ".archcontext/manifest.yaml");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const codeFacts = (parsed as Record<string, unknown>).codeFacts;
    if (!codeFacts || typeof codeFacts !== "object" || Array.isArray(codeFacts)) return undefined;
    const provider = (codeFacts as Record<string, unknown>).provider;
    if (provider === "builtin" || provider === "codegraph") return provider;
    return undefined;
  } catch {
    return undefined;
  }
}

export function builtinCodeFactsStorePresent(root: string, databasePath?: string): boolean {
  try {
    const repositoryRoot = safeRepositoryRoot(root);
    const dbPath = databasePath ?? defaultCodeFactsStorePath(repositoryRoot);
    return pathExistsNoFollow(dbPath);
  } catch {
    return false;
  }
}

export function legacyCodeGraphDirPresent(root: string): boolean {
  try {
    const repositoryRoot = safeRepositoryRoot(root);
    return pathExistsNoFollow(join(repositoryRoot, ".codegraph"));
  } catch {
    return pathExistsNoFollow(join(root, ".codegraph"));
  }
}

function safeRepositoryRoot(root: string): string {
  try {
    return findRepositoryRoot(root);
  } catch {
    return resolve(root);
  }
}

export interface EffectiveRepositoryProviderOptions {
  /** Force legacy CodeGraph when a test or caller explicitly injects a CodeGraph provider/session/binary. */
  forceCodeGraph?: boolean;
  /**
   * When true (default), falls back to reading an existing `<root>/.codegraph` directory if the
   * repository has not yet initialized `code-facts.sqlite`, preserving compatibility for pre-S5
   * fixtures that run `codegraph init` directly.
   */
  allowLegacyCodeGraphFallback?: boolean;
  databasePath?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Resolves the effective code-facts provider for `root` (`ADR-0059` §4 Slice S4):
 * 1. Explicit caller injection (`forceCodeGraph`) -> `"codegraph"`
 * 2. Explicit `ARCHCONTEXT_CODE_FACTS_PROVIDER` environment variable (`"builtin"` | `"codegraph"`)
 * 3. Explicit `.archcontext/manifest.yaml` `codeFacts.provider: "codegraph"` -> `"codegraph"`
 * 4. Legacy `<root>/.codegraph` fallback when `code-facts.sqlite` does not yet exist -> `"codegraph"`
 * 5. Default -> `"builtin"`
 */
export function resolveEffectiveRepositoryProvider(
  _root: string,
  _options: EffectiveRepositoryProviderOptions = {}
): CodeFactsProviderIdV1 {
  return "builtin";
}

export function effectiveCodeFactsAvailable(
  root: string,
  options: EffectiveRepositoryProviderOptions = {}
): boolean {
  const provider = resolveEffectiveRepositoryProvider(root, options);
  if (provider === "codegraph") {
    return legacyCodeGraphDirPresent(root);
  }
  return builtinCodeFactsStorePresent(root, options.databasePath);
}

export interface BuiltinRepositoryCodeFactsOptions {
  databasePath?: string;
  tier?: "compatibility" | "freshness";
}

/**
 * Inspects the built-in `code-facts.sqlite` store strictly read-only without creating any directory,
 * database, or worktree file (`ADR-0059` §2–§4).
 */
export function inspectBuiltinRepositoryCodeFactsReadiness(
  root: string,
  options: BuiltinRepositoryCodeFactsOptions = {}
): { facts: RepositoryCodeFactsV1; retryable: boolean } {
  const tier = options.tier ?? "freshness";
  let repositoryRoot: string;
  try {
    repositoryRoot = findRepositoryRoot(root);
  } catch {
    return {
      facts: {
        schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
        provider: "builtin",
        state: "index-missing",
        indexPresent: false,
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        codeGraphVersion: REQUIRED_CODEGRAPH_VERSION,
        issues: []
      },
      retryable: false
    };
  }

  let dbPath: string;
  try {
    dbPath = options.databasePath ?? defaultCodeFactsStorePath(repositoryRoot);
  } catch {
    return {
      facts: {
        schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
        provider: "builtin",
        state: "unavailable",
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        reasonCode: "index-open-failed",
        message: BUILTIN_OPEN_FAILED_MESSAGE
      },
      retryable: false
    };
  }

  if (!pathExistsNoFollow(dbPath)) {
    return {
      facts: {
        schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
        provider: "builtin",
        state: "index-missing",
        indexPresent: false,
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        codeGraphVersion: REQUIRED_CODEGRAPH_VERSION,
        issues: []
      },
      retryable: false
    };
  }

  if (!isRegularFileNoFollow(dbPath)) {
    return {
      facts: {
        schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
        provider: "builtin",
        state: "unavailable",
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        reasonCode: "index-open-failed",
        message: BUILTIN_OPEN_FAILED_MESSAGE
      },
      retryable: false
    };
  }

  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
    if (!store) {
      return {
        facts: {
          schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
          provider: "builtin",
          state: "index-missing",
          indexPresent: false,
          requiredVersion: REQUIRED_CODEGRAPH_VERSION,
          codeGraphVersion: REQUIRED_CODEGRAPH_VERSION,
          issues: []
        },
        retryable: false
      };
    }

    const builtWithVersion = store.readEngineMeta("built_with_version") ?? REQUIRED_CODEGRAPH_VERSION;
    const rawExtractor = store.readEngineMeta("extractor_version");
    const builtWithExtractor = rawExtractor !== undefined ? Number(rawExtractor) : EXTRACTION_VERSION;
    const indexState = store.readEngineMeta("index_state") === "indexing" ? "indexing" as const : "complete" as const;
    const pendingRefs = Math.max(0, Number(store.readEngineMeta("pending_refs") ?? 0) || 0);

    const compatIssues: RepositoryCodeFactsIssueV1[] = [];
    if (builtWithVersion !== REQUIRED_CODEGRAPH_VERSION) {
      compatIssues.push(makeIssue("version-mismatch"));
    }
    if (!Number.isSafeInteger(builtWithExtractor) || builtWithExtractor !== EXTRACTION_VERSION) {
      compatIssues.push(makeIssue("extraction-version-mismatch"));
    }
    if (indexState !== "complete" || pendingRefs > 0) {
      compatIssues.push(makeIssue("index-incomplete"));
    }
    const reindexRecommended = compatIssues.length > 0;

    if (tier === "compatibility") {
      return {
        facts: {
          schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
          provider: "builtin",
          state: compatIssues.length === 0 ? "ready" : "not-ready",
          indexPresent: true,
          requiredVersion: REQUIRED_CODEGRAPH_VERSION,
          codeGraphVersion: REQUIRED_CODEGRAPH_VERSION,
          indexBuiltWithVersion: builtWithVersion,
          extractionVersion: { builtWith: Number.isSafeInteger(builtWithExtractor) ? builtWithExtractor : 0, current: EXTRACTION_VERSION },
          indexState,
          reindexRecommended,
          pendingRefs,
          pendingChanges: null,
          issues: compatIssues
        },
        retryable: false
      };
    }

    const built = buildWorktreeTreeManifest(repositoryRoot, store);
    const keys: BlobFactKeyV1[] = built.manifest.entries.map((entry) => ({
      blobSha256: entry.blobSha256,
      language: entry.language,
      extractorVersion: EXTRACTION_VERSION
    }));
    const missingCount = store.missingBlobKeys(keys).length;
    const issues: RepositoryCodeFactsIssueV1[] = [
      ...compatIssues,
      ...(missingCount > 0 ? [makeIssue("pending-source-changes")] : [])
    ];

    return {
      facts: {
        schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
        provider: "builtin",
        state: issues.length === 0 ? "ready" : "not-ready",
        indexPresent: true,
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        codeGraphVersion: REQUIRED_CODEGRAPH_VERSION,
        indexBuiltWithVersion: builtWithVersion,
        extractionVersion: { builtWith: Number.isSafeInteger(builtWithExtractor) ? builtWithExtractor : 0, current: EXTRACTION_VERSION },
        indexState,
        reindexRecommended,
        pendingRefs,
        pendingChanges: { added: 0, modified: missingCount, removed: 0 },
        issues
      },
      retryable: compatIssues.length === 0
    };
  } catch {
    return {
      facts: {
        schemaVersion: REPOSITORY_CODE_FACTS_SCHEMA,
        provider: "builtin",
        state: "unavailable",
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        reasonCode: "index-open-failed",
        message: BUILTIN_OPEN_FAILED_MESSAGE
      },
      retryable: false
    };
  } finally {
    try { store?.close(); } catch { /* Ignore close errors on diagnostic path. */ }
  }
}

export function inspectBuiltinRepositoryCodeFacts(
  root: string,
  options: BuiltinRepositoryCodeFactsOptions = {}
): RepositoryCodeFactsV1 {
  return inspectBuiltinRepositoryCodeFactsReadiness(root, options).facts;
}

export function assertBuiltinRepositoryCodeFactsReady(
  root: string,
  options: BuiltinRepositoryCodeFactsOptions = {}
): void {
  const { facts, retryable } = inspectBuiltinRepositoryCodeFactsReadiness(root, {
    ...options,
    tier: options.tier ?? "compatibility"
  });
  if (facts.state === "index-missing") {
    throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-missing");
  }
  if (facts.state === "unavailable") {
    if (facts.reasonCode === "index-open-failed") {
      throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed");
    }
    throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "code-facts-unavailable", {}, {
      action: "inspect-diagnostics",
      retryable: false
    });
  }
  if (facts.state === "not-ready") {
    throw new FailureError("AC_CODE_FACTS_NOT_READY", "code-facts-not-ready", { issues: facts.issues }, {
      action: "rebuild-code-facts",
      ...(retryable ? { retryable: true } : {})
    });
  }
}

function readBuiltinGitWorktreeRole(repositoryRoot: string): "primary" | "linked" {
  const rawGitDir = stripGitLineTerminator(decodeUtf8(readOnlyGit(repositoryRoot, "rev-parse", ["--git-dir"])));
  const rawCommonDir = stripGitLineTerminator(decodeUtf8(readOnlyGit(repositoryRoot, "rev-parse", ["--git-common-dir"])));
  const resolvedGitDir = resolve(isAbsolute(rawGitDir) ? rawGitDir : resolve(repositoryRoot, rawGitDir));
  const resolvedCommonDir = resolve(isAbsolute(rawCommonDir) ? rawCommonDir : resolve(repositoryRoot, rawCommonDir));
  return resolvedGitDir === resolvedCommonDir ? "primary" : "linked";
}

/**
 * Built-in `archctx index seed` implementation (`ADR-0059` §4): populates the repository-scoped
 * content-addressed `code-facts.sqlite` store with zero `.codegraph` footprint in any worktree.
 */
export async function runBuiltinIndexSeed(
  root: string,
  options: { databasePath?: string; timeoutMs?: number } = {}
): Promise<IndexSeedResultV1> {
  const startedAt = Date.now();
  const repositoryRoot = findRepositoryRoot(root);
  const role = readBuiltinGitWorktreeRole(repositoryRoot);
  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(repositoryRoot);

  if (pathExistsNoFollow(dbPath) && !isRegularFileNoFollow(dbPath)) {
    throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed");
  }

  const before = inspectBuiltinRepositoryCodeFacts(repositoryRoot, {
    ...(options.databasePath ? { databasePath: options.databasePath } : {}),
    tier: "freshness"
  });
  if (before.state === "unavailable") {
    throw new FailureError(
      "AC_CODE_FACTS_UNAVAILABLE",
      before.reasonCode === "index-open-failed" ? "index-open-failed" : "code-facts-unavailable"
    );
  }

  if (role === "linked" && before.state === "ready") {
    let manifestDigest: `sha256:${string}` | undefined;
    const store = CodeFactsBlobStore.openReadOnly(dbPath);
    if (store) {
      try {
        manifestDigest = buildWorktreeTreeManifest(repositoryRoot, store).manifest.treeFactsDigest as `sha256:${string}`;
      } finally {
        store.close();
      }
    }
    return {
      schemaVersion: INDEX_SEED_SCHEMA_VERSION,
      mode: "already-present",
      worktreeRole: "linked",
      seededFromBase: false,
      hardlinkedFiles: 0,
      copiedFiles: 0,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ...(manifestDigest ? { indexDigest: manifestDigest } : {})
    };
  }

  await preloadCodeFactsGrammars();
  const synced = await syncBuiltinTreeFacts(repositoryRoot, {
    ...(options.databasePath ? { databasePath: options.databasePath } : {})
  });

  const indexDigest = synced.manifest.treeFactsDigest as `sha256:${string}`;
  return {
    schemaVersion: INDEX_SEED_SCHEMA_VERSION,
    mode: role === "primary" ? "primary-refresh" : "worktree-seed",
    worktreeRole: role,
    seededFromBase: role === "linked",
    hardlinkedFiles: 0,
    copiedFiles: 0,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    indexDigest
  };
}

/**
 * Built-in projection code-facts handshake (`ADR-0059` §4). Mirrors `prepareProjectionCodeFacts`
 * without starting any child `codegraph` binary or touching `<root>/.codegraph`.
 */
export function prepareBuiltinProjectionCodeFacts(
  root: string,
  model: NativeModel,
  options: {
    sourceTreeDigest: string;
    sourceFiles?: readonly string[];
    footprints?: readonly CapabilitySourceFootprint[];
    importNodeLimit?: number;
    importGraphs?: boolean;
    indexSynced?: boolean;
    databasePath?: string;
  }
): PreparedProjectionCodeFacts {
  const repositoryRoot = findRepositoryRoot(root);
  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(repositoryRoot);
  const actualVersion = REQUIRED_CODEGRAPH_VERSION;
  const binaryDigest = BUILTIN_CODE_FACTS_SCHEMA_DIGEST;

  if (!pathExistsNoFollow(dbPath)) {
    const graphDigest = digestJson({
      schemaVersion: "archcontext.codegraph-projection-handshake/v1",
      actualVersion,
      availability: "unavailable",
      reasonCode: "index-missing"
    } as unknown as Json);
    return {
      importGraphs: [],
      selectorEvidence: [],
      handshake: {
        schemaVersion: "archcontext.codegraph-projection-handshake/v1",
        packageName: REQUIRED_CODEGRAPH_PACKAGE,
        requiredVersion: REQUIRED_CODEGRAPH_VERSION,
        actualVersion,
        binaryDigest,
        availability: "unavailable",
        reasonCode: "index-missing",
        indexedWorktreeDigest: null,
        graphDigest
      }
    };
  }

  assertBuiltinRepositoryCodeFactsReady(repositoryRoot, { databasePath: dbPath, tier: "compatibility" });
  if (!options.indexSynced) {
    syncBuiltinTreeFactsSync(repositoryRoot, { databasePath: dbPath });
  }

  const store = CodeFactsBlobStore.openReadOnly(dbPath);
  if (!store) {
    throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed");
  }

  let treeFactsDigest: string;
  try {
    const builtBefore = buildWorktreeTreeManifest(repositoryRoot, store);
    const missingBefore = store.missingBlobKeys(
      builtBefore.manifest.entries.map((entry) => ({
        blobSha256: entry.blobSha256,
        language: entry.language,
        extractorVersion: EXTRACTION_VERSION
      }))
    );
    if (missingBefore.length > 0) {
      throw new Error("Code-facts post-query index still has pending source changes");
    }
    treeFactsDigest = builtBefore.manifest.treeFactsDigest;
  } finally {
    store.close();
  }

  const inputs = loadBuiltinCapabilityProjectionInputs(repositoryRoot, model, {
    ...(options.sourceFiles ? { sourceFiles: options.sourceFiles } : {}),
    ...(options.footprints ? { footprints: options.footprints } : {}),
    ...(options.importNodeLimit !== undefined ? { importNodeLimit: options.importNodeLimit } : {}),
    ...(options.importGraphs === false ? { importGraphs: false } : {}),
    databasePath: dbPath
  });

  const storeAfter = CodeFactsBlobStore.openReadOnly(dbPath);
  if (!storeAfter) {
    throw new Error("Code-facts post-query index is not ready: index-missing");
  }
  try {
    const builtAfter = buildWorktreeTreeManifest(repositoryRoot, storeAfter);
    if (builtAfter.manifest.treeFactsDigest !== treeFactsDigest) {
      throw new Error("Code-facts indexed snapshot changed during projection queries");
    }
    const missingAfter = storeAfter.missingBlobKeys(
      builtAfter.manifest.entries.map((entry) => ({
        blobSha256: entry.blobSha256,
        language: entry.language,
        extractorVersion: EXTRACTION_VERSION
      }))
    );
    if (missingAfter.length > 0) {
      throw new Error("Code-facts post-query index still has pending source changes");
    }
  } finally {
    storeAfter.close();
  }

  const indexDigest = digestJson({
    provider: "builtin",
    schemaDigest: BUILTIN_CODE_FACTS_SCHEMA_DIGEST,
    treeFactsDigest
  } as unknown as Json);
  const indexedWorktreeDigest = digestJson({
    sourceTreeDigest: options.sourceTreeDigest,
    statusDigest: indexDigest
  } as unknown as Json);
  const graphDigest = digestJson({
    actualVersion,
    importGraphs: inputs.importGraphs,
    selectorEvidence: inputs.selectorEvidence
  } as unknown as Json);

  return {
    ...inputs,
    handshake: {
      schemaVersion: "archcontext.codegraph-projection-handshake/v1",
      packageName: REQUIRED_CODEGRAPH_PACKAGE,
      requiredVersion: REQUIRED_CODEGRAPH_VERSION,
      actualVersion,
      binaryDigest,
      availability: "ready",
      indexedWorktreeDigest,
      graphDigest
    }
  };
}

function readBuiltinProjectionHeadSha(root: string): string {
  try {
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000
    }).trim();
    if (!/^[a-f0-9]{40}$/.test(headSha)) throw new Error("HEAD is not a full commit SHA");
    return headSha;
  } catch (error) {
    throw new Error(`Architecture projection HEAD is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function prepareBuiltinArchitectureDocumentationProjectionSnapshot(
  root: string,
  model: NativeModel,
  options: {
    importNodeLimit?: number;
    indexSynced?: boolean;
    sourceFiles?: string[];
    databasePath?: string;
  } = {}
): PreparedArchitectureDocumentationProjectionSnapshot {
  const baseHeadSha = readBuiltinProjectionHeadSha(root);
  const sourceFiles = options.sourceFiles ?? listGitVisibleFiles(root);
  const worktreeDigest = architectureDocumentationProjectionWorktreeDigest(root, model, sourceFiles);
  const footprints = loadCapabilitySourceFootprints(root, model, sourceFiles);
  const sourceTreeDigest = digestArchitectureDocumentationSourceTree(root, model, footprints);
  const modelDigest = digestJson(model as unknown as Json);
  const prepared = prepareBuiltinProjectionCodeFacts(root, model, {
    ...options,
    sourceTreeDigest,
    sourceFiles,
    footprints
  });
  if (architectureDocumentationProjectionWorktreeDigest(root, model, listGitVisibleFiles(root)) !== worktreeDigest) {
    throw new Error("architecture-docs-projection-worktree-changed-during-codegraph-sync");
  }
  const provenance = architectureDocumentationProjectionProvenance({
    sourceTreeDigest,
    modelDigest,
    rendererVersion: ARCHITECTURE_DOCS_RENDERER_VERSION,
    layoutVersion: ARCHITECTURE_DOCS_LAYOUT_VERSION,
    generatedFrom: {
      codeGraphPackage: prepared.handshake.packageName,
      codeGraphVersion: prepared.handshake.actualVersion
    }
  });
  return {
    ...prepared,
    provenance,
    runtimeSnapshot: {
      headSha: baseHeadSha,
      worktreeDigest,
      codeGraphDigest: prepared.handshake.graphDigest,
      indexedWorktreeDigest: prepared.handshake.indexedWorktreeDigest,
      codeGraphStatus: prepared.handshake.availability
    },
    sourceFiles,
    footprints
  };
}
