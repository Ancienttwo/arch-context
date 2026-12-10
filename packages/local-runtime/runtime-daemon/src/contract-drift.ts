import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  FailureError,
  isRepoRelativePosixPath,
  type ContractDriftPacketV1
} from "@archcontext/contracts";
import type { NativeModel } from "@archcontext/core/architecture-domain";
import {
  compileIntentProfiles,
  hasIntentConfiguration,
  type CompiledIntentCatalog
} from "@archcontext/core/practice-catalog";
import {
  evaluateContractDrift,
  parseUnifiedDiffHunks,
  type DiffHunkAttribution,
  type DriftAnalyzedFile,
  type DriftDeclarationFact,
  type DriftImportFact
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

export interface ReadIncrementalContractDriftOptions {
  changedPaths?: readonly string[];
  baseRef?: string;
  model?: NativeModel;
  files?: readonly string[];
  compiledIntents?: CompiledIntentCatalog;
  databasePath?: string;
}

interface CachedBlobDriftFacts {
  imports: DriftImportFact[];
  declarations: DriftDeclarationFact[];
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

const BLOB_DRIFT_CACHE_LIMIT = 512;
const blobDriftFactsCache = new Map<string, CachedBlobDriftFacts>();
const REPO_ARCHCONTEXT_CACHE_LIMIT = 32;
const repoArchContextCache = new Map<string, CachedRepoArchContext>();
const GIT_DIFF_CACHE_LIMIT = 128;
const gitDiffCache = new Map<string, CachedGitDiffHunks>();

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
  if (!options.compiledIntents && !hasIntentConfiguration(root)) return undefined;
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
  const repoState = options.compiledIntents && options.model ? undefined : loadCachedRepoArchContext(root);
  const compiledIntents = options.compiledIntents ?? repoState!.compiledIntents;
  if (!compiledIntents.configured || compiledIntents.activeProfiles.length === 0) {
    return undefined;
  }

  const model = options.model ?? repoState!.model;
  const explicitPaths = [...new Set(options.changedPaths ?? [])]
    .filter((filePath) => isRepoRelativePosixPath(filePath))
    .sort();

  let comparisonMode: "head-to-worktree" | "base-to-worktree" | "changed-paths";
  let scopeKind: "changed-paths" | "diff" | "repository";
  let effectiveBaseRef: string | null = null;
  let diffText = "";
  let headUnborn = false;

  if (options.baseRef !== undefined) {
    if (!isGitRevisionArgument(options.baseRef)) {
      throw new FailureError("AC_SCHEMA_INVALID", "cli-input-invalid");
    }
    effectiveBaseRef = options.baseRef;
    const diffAttempt = tryGitDiffU3(root, options.baseRef, explicitPaths);
    if (diffAttempt.ok) {
      diffText = diffAttempt.stdout;
      comparisonMode = "base-to-worktree";
      scopeKind = "diff";
    } else {
      comparisonMode = "head-to-worktree";
      scopeKind = "diff";
      const headSha = readHeadSha(root);
      headUnborn = headSha === "unborn";
      if (!headUnborn) diffText = tryGitDiffU3(root, "HEAD", explicitPaths).stdout;
    }
  } else if (explicitPaths.length > 0) {
    comparisonMode = "changed-paths";
    scopeKind = "changed-paths";
    const headAttempt = tryGitDiffU3Cached(root, "HEAD", explicitPaths);
    if (headAttempt.ok) {
      diffText = headAttempt.diffText;
    } else {
      headUnborn = readHeadSha(root) === "unborn";
    }
  } else {
    comparisonMode = "head-to-worktree";
    scopeKind = "diff";
    const headAttempt = tryGitDiffU3(root, "HEAD", []);
    if (headAttempt.ok) {
      diffText = headAttempt.stdout;
    } else {
      headUnborn = readHeadSha(root) === "unborn";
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
  const candidatePaths = new Set<string>(explicitPaths);
  for (const entry of parsedHunks) candidatePaths.add(entry.path);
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
          declarations: []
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
        declarations: cachedFacts?.declarations ?? []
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

  // Resolve target paths lazily on disk when `options.files` wasn't provided, avoiding a full-repo `git ls-files` scan.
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

  return evaluateContractDrift({
    compiledIntents,
    model,
    scope: {
      kind: scopeKind,
      paths: targetPaths,
      baseRef: effectiveBaseRef,
      comparisonMode
    },
    changedFiles,
    allVisiblePaths,
    workspacePackages
  });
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
