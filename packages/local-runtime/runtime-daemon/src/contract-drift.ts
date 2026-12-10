import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH,
  FailureError,
  isRepoRelativePosixPath,
  type ContractDriftPacketV1,
  type DriftComparisonScope
} from "@archcontext/contracts";
import { locateYamlParseFailure, type NativeModel } from "@archcontext/core/architecture-domain";
import {
  compileIntentProfiles,
  hasIntentConfiguration,
  type CompiledIntentCatalog
} from "@archcontext/core/practice-catalog";
import {
  createModelParseFailureDriftPacket,
  evaluateContractDrift,
  parseUnifiedDiffHunks,
  type DiffHunkAttribution,
  type DriftAnalyzedFile,
  type DriftDeclarationFact,
  type DriftImportFact,
  type DriftOccurrenceFact
} from "@archcontext/core/practice-engine";
import { loadNativeModelFromArchContext } from "@archcontext/core/projection-engine";
import {
  EXTRACTION_VERSION,
  extractBlobFactsForLanguageSync,
  isCodeFactsGrammarLoaded,
  languageForPath,
  measureSourceBlob,
  preloadCodeFactsGrammars
} from "@archcontext/local-runtime/code-facts-extractor";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import {
  isGitRevisionArgument,
  listGitVisibleFiles,
  localGitEnv,
  readHeadSha,
  readWorkspacePackages
} from "@archcontext/local-runtime/git-adapter";
import { listModelFiles } from "@archcontext/local-runtime/model-store-yaml";
import { runtimeStatePaths } from "@archcontext/local-runtime/runtime-state-paths";
import { runSyncCheckCommand } from "./projection-check";

export interface ReadIncrementalContractDriftOptions {
  changedPaths?: readonly string[];
  baseRef?: string;
  model?: NativeModel;
  files?: readonly string[];
  compiledIntents?: CompiledIntentCatalog;
  databasePath?: string;
  allowUnconfigured?: boolean;
  checkProjectionFreshness?: boolean;
}

interface CachedBlobDriftFacts {
  imports: DriftImportFact[];
  declarations: DriftDeclarationFact[];
  occurrences: DriftOccurrenceFact[];
}

interface CachedRepoArchContext {
  signature: string;
  compiledIntents: CompiledIntentCatalog;
  model: NativeModel;
}

interface CachedGitDiffHunks {
  signature: string;
  diffText: string;
  ok: boolean;
}

interface CachedContractDriftPacket {
  archSignature: string;
  gitSignature: string;
  extraPaths: readonly string[];
  extraSignature: string;
  packet: ContractDriftPacketV1;
}

const BLOB_DRIFT_CACHE_LIMIT = 512;
const blobDriftFactsCache = new Map<string, CachedBlobDriftFacts>();
const REPO_ARCHCONTEXT_CACHE_LIMIT = 32;
const repoArchContextCache = new Map<string, CachedRepoArchContext>();
const GIT_DIFF_CACHE_LIMIT = 128;
const gitDiffCache = new Map<string, CachedGitDiffHunks>();
const PACKET_CACHE_LIMIT = 64;
const warmPacketCache = new Map<string, CachedContractDriftPacket>();

function readCachedDriftFacts(key: string): CachedBlobDriftFacts | undefined {
  const hit = blobDriftFactsCache.get(key);
  if (hit === undefined) return undefined;
  blobDriftFactsCache.delete(key);
  blobDriftFactsCache.set(key, hit);
  return hit;
}

function writeCachedDriftFacts(key: string, value: CachedBlobDriftFacts): void {
  if (blobDriftFactsCache.has(key)) blobDriftFactsCache.delete(key);
  else if (blobDriftFactsCache.size >= BLOB_DRIFT_CACHE_LIMIT) {
    const oldest = blobDriftFactsCache.keys().next().value;
    if (oldest !== undefined) blobDriftFactsCache.delete(oldest);
  }
  blobDriftFactsCache.set(key, value);
}

function resolveGitDirFast(root: string): string | undefined {
  const dotGit = join(root, ".git");
  try {
    const stat = lstatSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const content = readFileSync(dotGit, "utf8").trim();
      if (content.startsWith("gitdir:")) {
        const target = content.slice("gitdir:".length).trim();
        return target.startsWith("/") ? target : join(root, target);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function statToken(absPath: string): string {
  try {
    const stat = lstatSync(absPath, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return "missing";
  }
}

function gitWorktreeStateSignature(root: string, ref: string, paths: readonly string[]): string | undefined {
  const gitDir = resolveGitDirFast(root);
  if (!gitDir) return undefined;
  let headValue = "";
  let refToken = "";
  try {
    headValue = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (headValue.startsWith("ref: ")) {
      refToken = statToken(join(gitDir, headValue.slice(5).trim()));
    }
  } catch {
    return undefined;
  }
  const indexToken = statToken(join(gitDir, "index"));
  const packedToken = statToken(join(gitDir, "packed-refs"));
  const fileTokens = paths.map((relPath) => `${relPath}=${statToken(join(root, relPath))}`).join(";");
  return `${ref}|${headValue}|${refToken}|${packedToken}|${indexToken}|${fileTokens}`;
}

function resolveHeadShaFast(root: string): string {
  const gitDir = resolveGitDirFast(root);
  if (gitDir) {
    try {
      const headValue = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
      if (/^[a-f0-9]{40}$/.test(headValue)) return headValue;
      if (headValue.startsWith("ref: ")) {
        const refPath = join(gitDir, headValue.slice(5).trim());
        if (existsSync(refPath)) {
          const sha = readFileSync(refPath, "utf8").trim();
          if (/^[a-f0-9]{40}$/.test(sha)) return sha;
        }
      }
    } catch {
      // Fall back to git rev-parse HEAD
    }
  }
  return readHeadSha(root);
}

function archContextTreeSignature(root: string): string {
  const entries: string[] = [];
  const collect = (relDir: string) => {
    const abs = join(root, relDir);
    if (!existsSync(abs)) return;
    let stat;
    try {
      stat = lstatSync(abs, { bigint: true });
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      entries.push(`${relDir}:symlink`);
      return;
    }
    if (!stat.isDirectory()) {
      entries.push(`${relDir}:${stat.ino}:${stat.size}:${stat.mtimeNs}`);
      return;
    }
    const children = readdirSync(abs).sort();
    for (const child of children) collect(`${relDir}/${child}`);
  };
  collect(".archcontext/manifest.yaml");
  collect(".archcontext/intents");
  collect(".archcontext/practices");
  collect(".archcontext/model");
  return entries.join("\n");
}

function loadCachedRepoArchContext(root: string): { compiledIntents: CompiledIntentCatalog; model: NativeModel } {
  const signature = archContextTreeSignature(root);
  const cached = repoArchContextCache.get(root);
  if (cached && cached.signature === signature) {
    return { compiledIntents: cached.compiledIntents, model: cached.model };
  }
  const compiledIntents = compileIntentProfiles(root);
  const model = loadNativeModelFromArchContext(root);
  if (repoArchContextCache.has(root)) repoArchContextCache.delete(root);
  else if (repoArchContextCache.size >= REPO_ARCHCONTEXT_CACHE_LIMIT) {
    const oldest = repoArchContextCache.keys().next().value;
    if (oldest !== undefined) repoArchContextCache.delete(oldest);
  }
  repoArchContextCache.set(root, { signature, compiledIntents, model });
  return { compiledIntents, model };
}

export async function readIncrementalContractDriftAsync(
  root: string,
  options: ReadIncrementalContractDriftOptions = {}
): Promise<ContractDriftPacketV1 | undefined> {
  if (!options.allowUnconfigured && !options.compiledIntents && !hasIntentConfiguration(root)) return undefined;
  await preloadCodeFactsGrammars();
  return readIncrementalContractDrift(root, options);
}

/**
 * Computes incremental `ContractDriftPacketV1` over changed or dirty files using `git diff -U3`
 * line/hunk attribution plus in-memory `web-tree-sitter` AST extraction (with process-local
 * `blob_sha256` memoization and read-only SQLite blob cache hits when available).
 * Never creates SQLite files or mutates the worktree.
 */
export function readIncrementalContractDrift(
  root: string,
  options: ReadIncrementalContractDriftOptions = {}
): ContractDriftPacketV1 | undefined {
  const changedPaths = options.changedPaths ?? [];
  if (changedPaths.some((filePath) => !isRepoRelativePosixPath(filePath))) {
    throw new FailureError("AC_SCHEMA_INVALID", "changed-path-invalid");
  }
  const explicitPaths = [...new Set(changedPaths)].sort();
  const canUseWarmPacketCache =
    explicitPaths.length > 0 &&
    options.baseRef === undefined &&
    options.model === undefined &&
    options.files === undefined &&
    options.compiledIntents === undefined &&
    options.databasePath === undefined &&
    (!options.checkProjectionFreshness || !existsSync(join(root, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH)));

  const warmCacheKey = canUseWarmPacketCache
    ? `${root}\0${options.allowUnconfigured === true ? "1" : "0"}\0${explicitPaths.join("\0")}`
    : undefined;
  let warmArchSig: string | undefined;
  let warmGitSig: string | undefined;
  if (warmCacheKey) {
    warmArchSig = archContextTreeSignature(root);
    warmGitSig = gitWorktreeStateSignature(root, "HEAD", explicitPaths);
    const cached = warmPacketCache.get(warmCacheKey);
    if (cached && cached.archSignature === warmArchSig && warmGitSig !== undefined && cached.gitSignature === warmGitSig) {
      const currentExtraSig = cached.extraPaths.map((p) => `${p}=${statToken(join(root, p))}`).join(";");
      if (currentExtraSig === cached.extraSignature) {
        return cached.packet;
      }
    }
  }

  const pathsInfo = runtimeStatePaths(root);
  const repositoryId = pathsInfo.storageRepositoryId;
  const worktreePath = pathsInfo.workspaceAnchor;

  let compiledIntents: CompiledIntentCatalog;
  let model: NativeModel;
  try {
    if (options.compiledIntents && options.model) {
      compiledIntents = options.compiledIntents;
      model = options.model;
    } else if (options.compiledIntents) {
      compiledIntents = options.compiledIntents;
      model = loadNativeModelFromArchContext(root);
    } else if (options.model) {
      compiledIntents = compileIntentProfiles(root);
      model = options.model;
    } else {
      const repoState = loadCachedRepoArchContext(root);
      compiledIntents = repoState.compiledIntents;
      model = repoState.model;
    }
  } catch (error) {
    if (error instanceof FailureError) throw error;
    let activeIntents: { id: string; title: string }[] = [];
    try {
      const fallbackCompiled = options.compiledIntents ?? compileIntentProfiles(root);
      if (!fallbackCompiled.configured && !options.allowUnconfigured) return undefined;
      activeIntents = fallbackCompiled.activeProfiles.map((p) => ({ id: p.id, title: p.title }));
    } catch (intentError) {
      if (intentError instanceof FailureError) throw intentError;
    }
    const located = locateModelParseFailure(root, error);
    const headCommit = resolveHeadShaFast(root);
    return createModelParseFailureDriftPacket({
      repositoryId,
      worktreePath,
      baseSha: headCommit,
      headSha: "working-tree",
      comparisonScope: "head-to-worktree",
      activeIntents,
      file: located.file,
      line: located.line,
      reason: located.reason
    });
  }

  if (!options.allowUnconfigured && (!compiledIntents.configured || compiledIntents.activeProfiles.length === 0)) {
    return undefined;
  }

  const headCommitSha = resolveHeadShaFast(root);
  let baseSha = headCommitSha;
  let comparisonScope: DriftComparisonScope = "head-to-worktree";
  let diffText = "";
  let headUnborn = headCommitSha === "unborn";
  // Set only when diffText is not relative to HEAD and cannot tell whether the worktree is dirty.
  let trackedChangesSinceHead: boolean | undefined;

  if (options.baseRef !== undefined) {
    if (!isGitRevisionArgument(options.baseRef)) {
      throw new FailureError("AC_SCHEMA_INVALID", "cli-input-invalid");
    }
    const resolvedBase = tryGitRevParseCommit(root, options.baseRef);
    const diffAttempt = resolvedBase ? tryGitDiffU3(root, options.baseRef, explicitPaths) : { ok: false, stdout: "" };
    if (diffAttempt.ok && resolvedBase) {
      diffText = diffAttempt.stdout;
      baseSha = resolvedBase;
      comparisonScope = "base-to-worktree";
    } else {
      comparisonScope = "head-to-worktree";
      if (!headUnborn) diffText = tryGitDiffU3(root, "HEAD", explicitPaths).stdout;
    }
  } else if (explicitPaths.length > 0) {
    comparisonScope = "changed-paths";
    if (!headUnborn) {
      const headAttempt = tryGitDiffU3Cached(root, "HEAD", explicitPaths);
      if (headAttempt.ok) diffText = headAttempt.diffText;
      else headUnborn = readHeadSha(root) === "unborn";
    }
  } else if (!headUnborn) {
    // Default scope (PRD Module 3): merge-base with main/master -> worktree whenever a merge-base
    // exists, so drift committed earlier on the branch stays visible while the worktree is dirty.
    const mergeBase = tryDefaultMergeBase(root, headCommitSha);
    const baseAttempt = mergeBase !== undefined && mergeBase !== headCommitSha
      ? tryGitDiffU3(root, mergeBase, [])
      : undefined;
    if (mergeBase !== undefined && baseAttempt?.ok) {
      diffText = baseAttempt.stdout;
      baseSha = mergeBase;
      comparisonScope = "base-to-worktree";
      trackedChangesSinceHead = hasTrackedChangesSinceHead(root);
    } else {
      diffText = tryGitDiffU3(root, "HEAD", []).stdout;
    }
  }

  const parsedHunks = parseUnifiedDiffHunks(diffText);
  const hunksByPath = new Map<string, DiffHunkAttribution[]>(parsedHunks.map((entry) => [entry.path, entry.hunks]));
  const missingHunkPaths = explicitPaths.filter((filePath) => !hunksByPath.has(filePath));
  const untrackedSet = new Set(
    headUnborn
      ? explicitPaths
      : explicitPaths.length === 0 || missingHunkPaths.length > 0
        ? readUntrackedPaths(root, explicitPaths.length === 0 ? [] : missingHunkPaths)
        : []
  );

  const hasWorkingTreeDirty =
    (trackedChangesSinceHead ?? parsedHunks.length > 0) ||
    untrackedSet.size > 0 ||
    headUnborn;
  const headSha = hasWorkingTreeDirty ? "working-tree" : headCommitSha;

  const candidatePaths = new Set<string>(explicitPaths);
  for (const entry of hunksByPath.keys()) candidatePaths.add(entry);
  let allVisiblePaths: string[] | undefined = options.files ? [...options.files] : undefined;
  if (explicitPaths.length === 0) {
    if (headUnborn) {
      allVisiblePaths ??= listGitVisibleFiles(root);
      for (const filePath of allVisiblePaths) candidatePaths.add(filePath);
    } else {
      for (const filePath of untrackedSet) candidatePaths.add(filePath);
    }
  }

  const targetPaths = [...candidatePaths].filter((filePath) => isRepoRelativePosixPath(filePath)).sort();
  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  const openStore = () => {
    if (store !== undefined || !existsSync(dbPath)) return store;
    try {
      store = CodeFactsBlobStore.openReadOnly(dbPath);
    } catch {
      store = undefined;
    }
    return store;
  };

  const changedFiles: DriftAnalyzedFile[] = [];
  const relativeImportsNeedResolution: { from: string; specifier: string }[] = [];
  try {
    for (const relPath of targetPaths) {
      const absPath = join(root, relPath);
      let isFile = false;
      try {
        const stat = lstatSync(absPath);
        isFile = !stat.isSymbolicLink() && stat.isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) {
        changedFiles.push({
          path: relPath,
          exists: false,
          untracked: false,
          hunks: hunksByPath.get(relPath) ?? [],
          imports: [],
          declarations: [],
          occurrences: []
        });
        continue;
      }

      const bytes = readFileSync(absPath);
      const measured = measureSourceBlob(bytes);
      const isUntracked = untrackedSet.has(relPath) || headUnborn;
      let hunks = hunksByPath.get(relPath) ?? [];
      if (hunks.length === 0 && isUntracked && measured.lineCount > 0) {
        hunks = [
          {
            hunkHeader: `@@ -0,0 +1,${measured.lineCount} @@`,
            oldStart: 0,
            oldCount: 0,
            newStart: 1,
            newCount: measured.lineCount,
            addedLines: Array.from({ length: measured.lineCount }, (_, idx) => idx + 1),
            removedLines: []
          }
        ];
      }

      const language = languageForPath(relPath);
      let cachedFacts: CachedBlobDriftFacts | undefined;
      if (language && !measured.oversize && measured.utf8Text !== null) {
        const memKey = `${measured.blobSha256}:${language}:${EXTRACTION_VERSION}`;
        cachedFacts = readCachedDriftFacts(memKey);
        if (!cachedFacts) {
          const fromDb = openStore()?.readBlobFacts({
            blobSha256: measured.blobSha256,
            language,
            extractorVersion: EXTRACTION_VERSION
          });
          const extracted = fromDb ?? (() => {
            if (!isCodeFactsGrammarLoaded(language)) {
              throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "code-facts-unavailable");
            }
            return extractBlobFactsForLanguageSync(language, bytes);
          })();
          cachedFacts = {
            imports: extracted.imports.map((imp) => ({
              specifier: imp.specifier,
              line: imp.line,
              importedName: imp.importedName,
              localName: imp.localName,
              isTypeOnly: imp.isTypeOnly
            })),
            declarations: extracted.declarations.map((decl) => ({
              name: decl.name,
              qualifiedName: decl.qualifiedName,
              kind: decl.kind,
              startLine: decl.startLine,
              endLine: decl.endLine,
              isExported: decl.isExported
            })),
            occurrences: extracted.occurrences.map((occ) => ({
              calleeName: occ.calleeName,
              receiverName: occ.receiverName,
              kind: occ.kind,
              line: occ.line
            }))
          };
          writeCachedDriftFacts(memKey, cachedFacts);
        }
      }

      const fileImports = cachedFacts?.imports ?? [];
      for (const imp of fileImports) {
        if (imp.specifier.startsWith(".")) relativeImportsNeedResolution.push({ from: relPath, specifier: imp.specifier });
      }
      changedFiles.push({
        path: relPath,
        exists: true,
        untracked: isUntracked,
        hunks,
        imports: fileImports,
        declarations: cachedFacts?.declarations ?? [],
        occurrences: cachedFacts?.occurrences ?? []
      });
    }
  } finally {
    store?.close();
  }

  let workspacePackages: ReturnType<typeof readWorkspacePackages> = [];
  if (existsSync(join(root, "package.json"))) {
    try {
      workspacePackages = readWorkspacePackages(root);
    } catch {
      workspacePackages = [];
    }
  }

  if (allVisiblePaths === undefined) {
    if (workspacePackages.length > 0) {
      allVisiblePaths = listGitVisibleFiles(root);
    } else {
      const resolved = new Set<string>(targetPaths);
      for (const { from, specifier } of relativeImportsNeedResolution) {
        const base = posix.normalize(posix.join(posix.dirname(from), specifier));
        const candidates = [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.js`,
          `${base}.jsx`,
          `${base}.mts`,
          `${base}.cts`,
          `${base}/index.ts`,
          `${base}/index.tsx`,
          `${base}/index.js`
        ];
        if (/\.(?:mjs|cjs|js|jsx)$/.test(base)) {
          const stem = base.replace(/\.(?:mjs|cjs|js|jsx)$/, "");
          candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
        }
        for (const candidate of candidates) {
          if (!isRepoRelativePosixPath(candidate)) continue;
          if (existsSync(join(root, candidate))) {
            resolved.add(candidate);
            break;
          }
        }
      }
      allVisiblePaths = [...resolved];
    }
  }

  let projectionFresh = true;
  let staleProjectionPaths: string[] = [];
  if (
    options.checkProjectionFreshness &&
    existsSync(join(root, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH))
  ) {
    const syncResult = runSyncCheckCommand(root);
    if (syncResult.ok && syncResult.data) {
      const data = syncResult.data as { fresh?: boolean; pendingGeneratedPaths?: string[] };
      if (data.fresh === false) {
        projectionFresh = false;
        staleProjectionPaths = Array.isArray(data.pendingGeneratedPaths) ? data.pendingGeneratedPaths : [];
      }
    }
  }

  const packet = evaluateContractDrift({
    compiledIntents,
    model,
    repositoryId,
    worktreePath,
    baseSha,
    headSha,
    comparisonScope,
    projectionFresh,
    staleProjectionPaths,
    changedFiles,
    allVisiblePaths,
    workspacePackages
  });

  if (warmCacheKey && warmArchSig !== undefined && warmGitSig !== undefined) {
    const extraPaths = [...new Set(["package.json", ...allVisiblePaths.filter((p) => !explicitPaths.includes(p))])].sort();
    const extraSignature = extraPaths.map((p) => `${p}=${statToken(join(root, p))}`).join(";");
    if (warmPacketCache.has(warmCacheKey)) warmPacketCache.delete(warmCacheKey);
    else if (warmPacketCache.size >= PACKET_CACHE_LIMIT) {
      const oldest = warmPacketCache.keys().next().value;
      if (oldest !== undefined) warmPacketCache.delete(oldest);
    }
    warmPacketCache.set(warmCacheKey, {
      archSignature: warmArchSig,
      gitSignature: warmGitSig,
      extraPaths,
      extraSignature,
      packet
    });
  }

  return packet;
}

function locateModelParseFailure(root: string, error: unknown): { file: string; line: number; reason: string } {
  const modelFiles = (() => {
    try {
      return listModelFiles(root).filter(
        (file) =>
          (file.path === ".archcontext/manifest.yaml" || file.path.startsWith(".archcontext/model/")) &&
          /\.(?:ya?ml|json)$/.test(file.path)
      );
    } catch {
      return [];
    }
  })();

  for (const file of modelFiles) {
    const found = locateYamlParseFailure(file.body, file.path);
    if (found) {
      return {
        file: file.path,
        line: found.line,
        reason: found.reason
      };
    }
  }

  const msg = error instanceof Error ? error.message : String(error);
  for (const file of modelFiles) {
    const stem = file.path.replace(/^.*\//, "").replace(/\.(?:ya?ml|json)$/, "");
    if (msg.includes(file.path) || (stem.length > 0 && msg.includes(stem))) {
      return {
        file: file.path,
        line: 1,
        reason: msg.slice(0, 160)
      };
    }
  }

  return {
    file: modelFiles[0]?.path ?? ".archcontext/manifest.yaml",
    line: 1,
    reason: msg.slice(0, 160) || "model-parse-failure"
  };
}

function tryGitRevParseCommit(root: string, ref: string): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: root,
      env: localGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    return /^[a-f0-9]{40}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

function tryDefaultMergeBase(root: string, headSha: string): string | undefined {
  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    const commit = tryGitRevParseCommit(root, candidate);
    if (!commit) continue;
    try {
      const base = execFileSync("git", ["merge-base", candidate, headSha], {
        cwd: root,
        env: localGitEnv(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
      if (/^[a-f0-9]{40}$/.test(base)) return base;
    } catch {
      continue;
    }
  }
  return undefined;
}

function tryGitDiffU3Cached(
  root: string,
  ref: string,
  paths: readonly string[]
): { ok: boolean; diffText: string } {
  const signature = gitWorktreeStateSignature(root, ref, paths);
  const cacheKey = `${root}\0${ref}\0${paths.join("\0")}`;
  if (signature !== undefined) {
    const hit = gitDiffCache.get(cacheKey);
    if (hit && hit.signature === signature) {
      return { ok: hit.ok, diffText: hit.diffText };
    }
  }
  const fresh = tryGitDiffU3(root, ref, paths);
  if (signature !== undefined) {
    if (gitDiffCache.has(cacheKey)) gitDiffCache.delete(cacheKey);
    else if (gitDiffCache.size >= GIT_DIFF_CACHE_LIMIT) {
      const oldest = gitDiffCache.keys().next().value;
      if (oldest !== undefined) gitDiffCache.delete(oldest);
    }
    gitDiffCache.set(cacheKey, { signature, ok: fresh.ok, diffText: fresh.stdout });
  }
  return { ok: fresh.ok, diffText: fresh.stdout };
}

function tryGitDiffU3(root: string, ref: string, paths: readonly string[]): { ok: boolean; stdout: string } {
  try {
    const args = ["diff", "-U3", "--no-ext-diff", "--no-textconv", ref, ...(paths.length > 0 ? ["--", ...paths] : [])];
    const stdout = execFileSync("git", args, {
      cwd: root,
      env: localGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function hasTrackedChangesSinceHead(root: string): boolean {
  try {
    execFileSync("git", ["diff", "--quiet", "--no-ext-diff", "HEAD", "--"], {
      cwd: root,
      env: localGitEnv(),
      stdio: ["ignore", "ignore", "ignore"]
    });
    return false;
  } catch {
    return true;
  }
}

function readUntrackedPaths(root: string, paths: readonly string[]): string[] {
  try {
    const args = ["ls-files", "--others", "--exclude-standard", "-z", ...(paths.length > 0 ? ["--", ...paths] : [])];
    const stdout = execFileSync("git", args, {
      cwd: root,
      env: localGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024
    });
    return stdout.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}
