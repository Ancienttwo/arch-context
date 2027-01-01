import { type ArchitectureSelectorEvidenceV1 } from "@archcontext/core/architecture-domain";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  CAPABILITY_DEPENDENCIES_CALL_EDGE_LIMIT,
  CAPABILITY_DEPENDENCIES_CALL_LIMIT_REASON,
  parseRefactorKillListSymbolTarget,
  type CodeFactsLanguageV1,
  type EvidenceCoverageLevelV2,
  type ExtractedBlobFactsV1,
  type ExtractedDeclarationFactV1
} from "@archcontext/contracts";
import {
  loadCapabilitySourceFootprints,
  nativeNodeSource,
  type CapabilityImportEdge,
  type CapabilityImportGraph,
  type CapabilitySourceFootprint,
  type NativeModel
} from "@archcontext/core/projection-engine";
import {
  EXTRACTION_VERSION,
  extractDeclarationsInSourceSync,
  isNativeKernelAvailable,
  languageForPath,
  measureSourceBlob,
  nativeQueryCallees,
  nativeQuerySelectorEvidence,
  nativeQueryStructuralFacts,
  supportsPath,
  type NativeModuleIndexInput
} from "../../code-facts-extractor/src/index";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "../../code-facts-store/src/index";
import {
  CODEGRAPH_IMPORT_NODE_READ_LIMIT,
  RUNTIME_BUILTIN_CALL_NAMES,
  type CapabilityProjectionInputs,
  type BuiltinCallee,
  type BuiltinIndexedDeclaration,
  type BuiltinSymbolDeclaration,
  type BuiltinSymbolReaderResult,
  type FileSymbolStructureFactV1,
  type IndexedFileFactV1,
  type ProjectionImportPopulationV1,
  type RepositoryCallEdgeFactV1,
  type RepositoryImportPairV1,
  type RepositoryImportPairsV1,
  type RepositoryStructuralFactsV1,
  type SymbolKillListCheckV1
} from "./shared-contracts";
import { listGitVisibleFiles, normalizePackageExports, type WorkspacePackageV1 } from "../../../storage/git-adapter/src/index";
import {
  buildWorktreeTreeManifest,
  lastSyncedManifestKey,
  resolveManifestBlobFactsSync,
  type BuiltinTreeManifestV1
} from "./tree-manifest";

const TS_JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"] as const;
const MAX_REEXPORT_DEPTH = 8;
const SELF_RECEIVERS = new Set(["this", "self", "cls", "Self"]);

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface ModuleResolutionIndex {
  readonly visiblePaths: ReadonlySet<string>;
  readonly workspacePackages: readonly WorkspacePackageV1[];
  readonly goModules: readonly { modulePath: string; rootDir: string }[];
  readonly rustCrateRoots: readonly { crateDir: string; entryPath: string }[];
  readonly goFilesByDir: ReadonlyMap<string, readonly string[]>;
}

/**
 * Builds deterministic workspace, Go-module, and Rust-crate lookup tables strictly over the
 * manifest's `visiblePaths` and `readTextFile` (`ADR-0059` §3.2).
 */
export function buildModuleResolutionIndex(manifest: BuiltinTreeManifestV1): ModuleResolutionIndex {
  const visiblePaths = manifest.visiblePaths;

  // 1. Workspace packages via root `package.json`
  const workspacePackages: WorkspacePackageV1[] = [];
  const rootPkgRaw = manifest.readTextFile("package.json");
  if (rootPkgRaw) {
    try {
      const parsed = JSON.parse(rootPkgRaw) as { workspaces?: unknown };
      const rawWorkspaces = Array.isArray(parsed.workspaces)
        ? parsed.workspaces
        : parsed.workspaces && typeof parsed.workspaces === "object" && !Array.isArray(parsed.workspaces)
          ? (parsed.workspaces as { packages?: unknown }).packages
          : undefined;
      const patterns = Array.isArray(rawWorkspaces)
        ? rawWorkspaces.filter((item): item is string => typeof item === "string")
        : [];
      const candidateDirs = new Set<string>();
      for (const entry of patterns) {
        if (!entry.includes("*")) {
          if (visiblePaths.has(`${entry}/package.json`)) candidateDirs.add(entry);
          continue;
        }
        if (entry.endsWith("/*")) {
          const prefix = entry.slice(0, -1); // e.g. "packages/"
          for (const filePath of visiblePaths) {
            if (!filePath.startsWith(prefix) || !filePath.endsWith("/package.json")) continue;
            const remainder = filePath.slice(prefix.length, -"/package.json".length);
            if (remainder.length > 0 && !remainder.includes("/")) {
              candidateDirs.add(`${prefix}${remainder}`);
            }
          }
        }
      }
      for (const dir of [...candidateDirs].sort(compareText)) {
        const pkgPath = `${dir}/package.json`;
        const childRaw = manifest.readTextFile(pkgPath);
        if (!childRaw) continue;
        try {
          const child = JSON.parse(childRaw) as { name?: unknown; exports?: unknown };
          if (typeof child.name === "string" && child.name.length > 0) {
            workspacePackages.push({
              name: child.name,
              root: dir,
              exports: normalizePackageExports(child.exports, pkgPath)
            });
          }
        } catch {
          // Malformed workspace package manifest fails closed (unresolved).
        }
      }
      workspacePackages.sort((a, b) => compareText(b.name, a.name));
    } catch {
      // Malformed root package.json fails closed.
    }
  }

  // 2. Go modules (`go.mod`) and non-test Go package directories
  const goModules: { modulePath: string; rootDir: string }[] = [];
  const goFilesByDir = new Map<string, string[]>();
  for (const path of visiblePaths) {
    if (path === "go.mod" || path.endsWith("/go.mod")) {
      const raw = manifest.readTextFile(path);
      if (raw) {
        const match = /^\s*module\s+([^\s/]+(?:\/[^\s]+)*)\s*$/m.exec(raw);
        if (match?.[1]) {
          const dir = path === "go.mod" ? "" : path.slice(0, -"/go.mod".length);
          goModules.push({ modulePath: match[1].replace(/^"|"$/g, ""), rootDir: dir });
        }
      }
    }
    if (path.endsWith(".go") && !path.endsWith("_test.go")) {
      const dir = posix.dirname(path) === "." ? "" : posix.dirname(path);
      const list = goFilesByDir.get(dir);
      if (list) list.push(path);
      else goFilesByDir.set(dir, [path]);
    }
  }
  goModules.sort((a, b) => b.modulePath.length - a.modulePath.length || compareText(a.modulePath, b.modulePath));
  for (const list of goFilesByDir.values()) list.sort(compareText);

  // 3. Rust crate roots (`Cargo.toml` -> `src/lib.rs` / `src/main.rs`)
  const rustCrateRoots: { crateDir: string; entryPath: string }[] = [];
  for (const path of visiblePaths) {
    if (path !== "Cargo.toml" && !path.endsWith("/Cargo.toml")) continue;
    const crateDir = path === "Cargo.toml" ? "" : path.slice(0, -"/Cargo.toml".length);
    const libCandidate = crateDir ? `${crateDir}/src/lib.rs` : "src/lib.rs";
    const mainCandidate = crateDir ? `${crateDir}/src/main.rs` : "src/main.rs";
    if (visiblePaths.has(libCandidate)) {
      rustCrateRoots.push({ crateDir, entryPath: libCandidate });
    } else if (visiblePaths.has(mainCandidate)) {
      rustCrateRoots.push({ crateDir, entryPath: mainCandidate });
    }
  }
  rustCrateRoots.sort((a, b) => b.crateDir.length - a.crateDir.length || compareText(a.crateDir, b.crateDir));

  return {
    visiblePaths,
    workspacePackages,
    goModules,
    rustCrateRoots,
    goFilesByDir
  };
}

function resolveTsJsCandidateBase(visiblePaths: ReadonlySet<string>, rawBase: string): string | undefined {
  if (!rawBase || rawBase === "." || rawBase.startsWith("../") || posix.isAbsolute(rawBase)) {
    return undefined;
  }
  const candidates: string[] = [rawBase];
  if (/\.[cm]?js$/i.test(rawBase)) {
    const stem = rawBase.replace(/\.[cm]?js$/i, "");
    if (rawBase.endsWith(".mjs")) {
      candidates.push(`${stem}.mts`, `${stem}.mjs`);
    } else if (rawBase.endsWith(".cjs")) {
      candidates.push(`${stem}.cts`, `${stem}.cjs`);
    } else {
      candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.jsx`);
    }
  }
  for (const ext of TS_JS_EXTENSIONS) {
    candidates.push(`${rawBase}${ext}`);
  }
  for (const ext of TS_JS_EXTENSIONS) {
    candidates.push(posix.join(rawBase, `index${ext}`));
  }
  return candidates.find((candidate) => visiblePaths.has(candidate));
}

function resolveTsJsModuleTarget(
  index: ModuleResolutionIndex,
  fromPath: string,
  specifier: string
): readonly string[] {
  if (specifier.startsWith(".")) {
    const base = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
    const hit = resolveTsJsCandidateBase(index.visiblePaths, base);
    return hit ? [hit] : [];
  }
  for (const pkg of index.workspacePackages) {
    if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) continue;
    const subpath = specifier === pkg.name ? "." : `./${specifier.slice(pkg.name.length + 1)}`;
    const exportedTarget = pkg.exports[subpath];
    if (!exportedTarget) return [];
    const normalizedRel = exportedTarget.replace(/^\.\//, "");
    const base = posix.normalize(posix.join(pkg.root, normalizedRel));
    const hit = resolveTsJsCandidateBase(index.visiblePaths, base);
    return hit ? [hit] : [];
  }
  return [];
}

function resolvePythonModuleTarget(
  index: ModuleResolutionIndex,
  fromPath: string,
  specifier: string,
  importedName?: string | null
): readonly string[] {
  const tryPythonBase = (baseRel: string): string | undefined => {
    if (!baseRel || baseRel.startsWith("../") || posix.isAbsolute(baseRel)) return undefined;
    if (baseRel === ".") {
      return index.visiblePaths.has("__init__.py") ? "__init__.py" : undefined;
    }
    const candidates = [`${baseRel}.py`, `${baseRel}.pyi`, posix.join(baseRel, "__init__.py")];
    return candidates.find((c) => index.visiblePaths.has(c));
  };

  if (specifier.startsWith(".")) {
    const dotsMatch = /^(\.+)(.*)$/.exec(specifier);
    if (!dotsMatch) return [];
    const level = dotsMatch[1]!.length;
    const rest = dotsMatch[2]!;
    let currentDir = posix.dirname(fromPath);
    for (let step = 1; step < level; step += 1) {
      if (currentDir === "." || currentDir === "") return [];
      currentDir = posix.dirname(currentDir);
    }
    if (rest === "" && importedName && importedName !== "*") {
      const subCand = currentDir === "." ? importedName : posix.join(currentDir, importedName);
      const subHit = tryPythonBase(subCand);
      if (subHit) return [subHit];
    }
    const modRel = rest ? rest.replaceAll(".", "/") : "";
    const targetBase = modRel
      ? (currentDir === "." ? modRel : posix.join(currentDir, modRel))
      : currentDir;
    const hit = tryPythonBase(targetBase);
    return hit ? [hit] : [];
  }

  const modRel = specifier.replaceAll(".", "/");
  for (const prefix of ["", "src/"]) {
    const hit = tryPythonBase(`${prefix}${modRel}`);
    if (hit) return [hit];
    if (importedName && importedName !== "*") {
      const subHit = tryPythonBase(`${prefix}${modRel}/${importedName}`);
      if (subHit) return [subHit];
    }
  }
  return [];
}

function resolveGoModuleTargets(index: ModuleResolutionIndex, specifier: string): readonly string[] {
  for (const mod of index.goModules) {
    if (specifier !== mod.modulePath && !specifier.startsWith(`${mod.modulePath}/`)) continue;
    const relPkg = specifier === mod.modulePath ? "" : specifier.slice(mod.modulePath.length + 1);
    const pkgDir = mod.rootDir
      ? (relPkg ? `${mod.rootDir}/${relPkg}` : mod.rootDir)
      : relPkg;
    return index.goFilesByDir.get(pkgDir) ?? [];
  }
  return [];
}

function rustModuleChildDir(filePath: string): string {
  const dir = posix.dirname(filePath);
  const base = posix.basename(filePath, ".rs");
  if (base === "lib" || base === "main" || base === "mod") {
    return dir === "." ? "" : dir;
  }
  return dir === "." ? base : `${dir}/${base}`;
}

function resolveRustSegmentsFromDir(
  visiblePaths: ReadonlySet<string>,
  startDir: string,
  segments: readonly string[]
): string | undefined {
  let currentFile: string | undefined;
  let dir = startDir;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const fileCand = dir ? `${dir}/${seg}.rs` : `${seg}.rs`;
    const modCand = dir ? `${dir}/${seg}/mod.rs` : `${seg}/mod.rs`;
    if (visiblePaths.has(fileCand)) {
      currentFile = fileCand;
      dir = dir ? `${dir}/${seg}` : seg;
    } else if (visiblePaths.has(modCand)) {
      currentFile = modCand;
      dir = dir ? `${dir}/${seg}` : seg;
    } else {
      return currentFile;
    }
  }
  return currentFile;
}

function resolveRustModuleTarget(
  index: ModuleResolutionIndex,
  fromPath: string,
  specifier: string
): readonly string[] {
  // `mod foo;` captured by S2 as `mod::foo` (or `./foo` / bare `foo`)
  if (specifier.startsWith("mod::")) {
    const modName = specifier.slice("mod::".length);
    if (!modName || modName.includes("/")) return [];
    const childDir = rustModuleChildDir(fromPath);
    const hit = resolveRustSegmentsFromDir(index.visiblePaths, childDir, [modName]);
    return hit ? [hit] : [];
  }
  if (!specifier.includes("::")) {
    const clean = specifier.replace(/^\.\//, "");
    if (!clean || clean.includes("/")) return [];
    const childDir = rustModuleChildDir(fromPath);
    const hit = resolveRustSegmentsFromDir(index.visiblePaths, childDir, [clean]);
    return hit ? [hit] : [];
  }

  const parts = specifier.split("::").filter(Boolean);
  if (parts.length === 0) return [];
  const head = parts[0]!;
  if (head === "crate") {
    const crate = index.rustCrateRoots.find(
      (c) => c.crateDir === "" || fromPath.startsWith(`${c.crateDir}/`)
    );
    if (!crate) return [];
    if (parts.length === 1) return [crate.entryPath];
    const srcDir = posix.dirname(crate.entryPath) === "." ? "" : posix.dirname(crate.entryPath);
    const hit = resolveRustSegmentsFromDir(index.visiblePaths, srcDir, parts.slice(1));
    return hit ? [hit] : [crate.entryPath];
  }
  if (head === "self") {
    const dir = rustModuleChildDir(fromPath);
    const hit = resolveRustSegmentsFromDir(index.visiblePaths, dir, parts.slice(1));
    return hit ? [hit] : [];
  }
  if (head === "super") {
    let dir = rustModuleChildDir(fromPath);
    let idx = 0;
    while (idx < parts.length && parts[idx] === "super") {
      dir = dir.includes("/") ? posix.dirname(dir) : "";
      idx += 1;
    }
    const rest = parts.slice(idx);
    if (rest.length === 0) {
      const modRs = dir ? `${dir}/mod.rs` : "src/lib.rs";
      return index.visiblePaths.has(modRs) ? [modRs] : [];
    }
    const hit = resolveRustSegmentsFromDir(index.visiblePaths, dir, rest);
    return hit ? [hit] : [];
  }
  return [];
}

/**
 * Resolves a language-typed module `specifier` in `fromPath` to zero, one, or (for Go packages)
 * multiple repo-relative target paths strictly inside `index.visiblePaths`.
 */
export function resolveImportTargetForLanguage(
  index: ModuleResolutionIndex,
  fromPath: string,
  language: CodeFactsLanguageV1,
  specifier: string,
  importedName?: string | null
): readonly string[] {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      return resolveTsJsModuleTarget(index, fromPath, specifier);
    case "python":
      return resolvePythonModuleTarget(index, fromPath, specifier, importedName);
    case "go":
      return resolveGoModuleTargets(index, specifier);
    case "rust":
      return resolveRustModuleTarget(index, fromPath, specifier);
  }
}

export interface ResolvedDeclarationNodeV1 {
  readonly id: string;
  readonly path: string;
  readonly language: CodeFactsLanguageV1;
  readonly declOrd: number;
  readonly parentDeclOrd: number | null;
  readonly rootSymbolKey: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly isExported: boolean;
}

export interface ResolvedSymbolEdgeV1 {
  readonly fromId: string;
  readonly toId: string;
  readonly fromPath: string;
  readonly toPath: string;
  readonly fromRootSymbol: string;
  readonly toRootSymbol: string;
  readonly kind: "calls" | "references";
  readonly line: number;
}

export interface ResolvedL2GraphV1 {
  readonly moduleIndex: ModuleResolutionIndex;
  readonly blobsByPath: ReadonlyMap<string, ExtractedBlobFactsV1>;
  readonly declarationsByPath: ReadonlyMap<string, readonly ResolvedDeclarationNodeV1[]>;
  readonly declarationsById: ReadonlyMap<string, ResolvedDeclarationNodeV1>;
  readonly declarationsByName: ReadonlyMap<string, readonly ResolvedDeclarationNodeV1[]>;
  readonly topLevelByPath: ReadonlyMap<string, readonly ResolvedDeclarationNodeV1[]>;
  readonly intraFileEdgesByPath: ReadonlyMap<string, readonly { from: string; to: string }[]>;
  readonly outgoingSymbolEdges: ReadonlyMap<string, readonly ResolvedSymbolEdgeV1[]>;
  readonly unresolvedFieldCalls: ReadonlyMap<string, ReadonlySet<string>>;
  readonly crossFileCallEdges: readonly RepositoryCallEdgeFactV1[];
}

export function declarationSymbolId(path: string, decl: Pick<ExtractedDeclarationFactV1, "declOrd" | "qualifiedName">): string {
  return `sym:${path}#${decl.declOrd}:${decl.qualifiedName}`;
}

type ExportLookupOutcome =
  | { status: "resolved"; node: ResolvedDeclarationNodeV1 }
  | { status: "not-found" }
  | { status: "ambiguous" }
  | { status: "unknown" };

/**
 * Materializes the L2 symbol, export/re-export, intra-file, and cross-file call/reference graph
 * over `manifest` and its `blobsByPath` (`ADR-0059` §3.2).
 */
export function buildResolvedL2Graph(
  manifest: BuiltinTreeManifestV1,
  blobsByPath: ReadonlyMap<string, ExtractedBlobFactsV1>
): ResolvedL2GraphV1 {
  const moduleIndex = buildModuleResolutionIndex(manifest);
  const declarationsByPath = new Map<string, ResolvedDeclarationNodeV1[]>();
  const declarationsById = new Map<string, ResolvedDeclarationNodeV1>();
  const declarationsByName = new Map<string, ResolvedDeclarationNodeV1[]>();
  const topLevelByPath = new Map<string, ResolvedDeclarationNodeV1[]>();

  for (const entry of manifest.entries) {
    const blob = blobsByPath.get(entry.path);
    if (!blob) continue;

    const byOrd = new Map<number, ExtractedDeclarationFactV1>();
    for (const d of blob.declarations) byOrd.set(d.declOrd, d);

    const resolveRootDecl = (decl: ExtractedDeclarationFactV1): ExtractedDeclarationFactV1 => {
      let cur = decl;
      const seen = new Set<number>([cur.declOrd]);
      while (cur.parentDeclOrd !== null && !seen.has(cur.parentDeclOrd)) {
        const parent = byOrd.get(cur.parentDeclOrd);
        if (!parent) break;
        seen.add(parent.declOrd);
        cur = parent;
      }
      return cur;
    };

    const fileNodes: ResolvedDeclarationNodeV1[] = blob.declarations.map((decl) => {
      const rootDecl = resolveRootDecl(decl);
      const id = declarationSymbolId(entry.path, decl);
      const node: ResolvedDeclarationNodeV1 = {
        id,
        path: entry.path,
        language: entry.language,
        declOrd: decl.declOrd,
        parentDeclOrd: decl.parentDeclOrd,
        rootSymbolKey: rootDecl.qualifiedName || rootDecl.name,
        name: decl.name,
        qualifiedName: decl.qualifiedName,
        kind: decl.kind,
        startLine: decl.startLine,
        endLine: decl.endLine,
        isExported: decl.isExported
      };
      declarationsById.set(id, node);
      let named = declarationsByName.get(node.name);
      if (!named) {
        named = [];
        declarationsByName.set(node.name, named);
      }
      named.push(node);
      return node;
    });

    declarationsByPath.set(entry.path, fileNodes);
    const topNodes = fileNodes
      .filter((n) => n.parentDeclOrd === null)
      .sort((a, b) => (a.startLine - b.startLine) || compareText(a.rootSymbolKey, b.rootSymbolKey));
    topLevelByPath.set(entry.path, topNodes);
  }

  // Export + explicit/wildcard re-export lookup with depth & cycle guard.
  const lookupExportInFile = (
    filePath: string,
    exportedName: string,
    depth = 0,
    visited = new Set<string>()
  ): ExportLookupOutcome => {
    if (depth > MAX_REEXPORT_DEPTH) return { status: "unknown" };
    const visitKey = `${filePath}#${exportedName}`;
    if (visited.has(visitKey)) return { status: "not-found" };
    visited.add(visitKey);

    const blob = blobsByPath.get(filePath);
    if (!blob || blob.oversize || blob.parseErrors > 0) return { status: "unknown" };
    const decls = declarationsByPath.get(filePath) ?? [];

    const directMatches = decls.filter(
      (d) => d.parentDeclOrd === null && d.isExported && d.name === exportedName
    );
    if (directMatches.length > 1) return { status: "ambiguous" };
    if (directMatches.length === 1) return { status: "resolved", node: directMatches[0]! };

    // Explicit re-exports: explicit named re-export
    for (const imp of blob.imports) {
      if (!imp.isReexport) continue;
      if (!imp.isNamespace && imp.importedName !== "*") {
        const exposedAs = imp.localName ?? imp.importedName;
        if (exposedAs !== exportedName) continue;
        const targets = resolveImportTargetForLanguage(
          moduleIndex,
          filePath,
          blob.language,
          imp.specifier,
          imp.importedName
        );
        if (targets.length === 0) return { status: "unknown" };
        const results = targets
          .map((t) => lookupExportInFile(t, imp.importedName ?? exportedName, depth + 1, new Set(visited)))
          .filter((r) => r.status !== "not-found");
        if (results.some((r) => r.status === "ambiguous" || r.status === "unknown")) {
          return { status: results.some((r) => r.status === "ambiguous") ? "ambiguous" : "unknown" };
        }
        const resolvedNodes = results.flatMap((r) => (r.status === "resolved" ? [r.node] : []));
        if (resolvedNodes.length === 1) return { status: "resolved", node: resolvedNodes[0]! };
        if (resolvedNodes.length > 1) return { status: "ambiguous" };
      }
    }

    // Wildcard re-exports: wildcard re-export
    const wildcardCandidates = new Map<string, ResolvedDeclarationNodeV1>();
    for (const imp of blob.imports) {
      if (!imp.isReexport) continue;
      if (imp.importedName !== "*" && !(imp.isNamespace && (imp.localName === null || imp.localName === "*"))) {
        continue;
      }
      if (imp.isNamespace && imp.localName && imp.localName !== "*" && imp.localName === exportedName) {
        // namespace re-export -> namespace object
        continue;
      }
      const targets = resolveImportTargetForLanguage(moduleIndex, filePath, blob.language, imp.specifier, "*");
      for (const target of targets) {
        const res = lookupExportInFile(target, exportedName, depth + 1, new Set(visited));
        if (res.status === "ambiguous") return { status: "ambiguous" };
        if (res.status === "resolved") {
          wildcardCandidates.set(res.node.id, res.node);
        }
      }
    }
    if (wildcardCandidates.size > 1) return { status: "ambiguous" };
    if (wildcardCandidates.size === 1) {
      return { status: "resolved", node: [...wildcardCandidates.values()][0]! };
    }
    return { status: "not-found" };
  };

  const lookupAcrossModuleTargets = (
    targets: readonly string[],
    symbolName: string
  ): ResolvedDeclarationNodeV1 | undefined => {
    if (targets.length === 0) return undefined;
    const found = new Map<string, ResolvedDeclarationNodeV1>();
    for (const targetPath of targets) {
      const out = lookupExportInFile(targetPath, symbolName);
      if (out.status === "ambiguous" || out.status === "unknown") return undefined;
      if (out.status === "resolved") found.set(out.node.id, out.node);
    }
    return found.size === 1 ? [...found.values()][0] : undefined;
  };

  const intraFileEdgesByPath = new Map<string, { from: string; to: string }[]>();
  const outgoingSymbolEdges = new Map<string, ResolvedSymbolEdgeV1[]>();
  const unresolvedFieldCalls = new Map<string, Set<string>>();
  const crossEdgesRaw: RepositoryCallEdgeFactV1[] = [];
  const seenCrossEdgeKeys = new Set<string>();

  const recordSymbolEdge = (edge: ResolvedSymbolEdgeV1) => {
    let list = outgoingSymbolEdges.get(edge.fromId);
    if (!list) {
      list = [];
      outgoingSymbolEdges.set(edge.fromId, list);
    }
    list.push(edge);
  };

  for (const entry of manifest.entries) {
    const blob = blobsByPath.get(entry.path);
    const fileDecls = declarationsByPath.get(entry.path) ?? [];
    const intraMap = new Map<string, { from: string; to: string }>();

    if (!blob || blob.oversize || blob.parseErrors > 0 || fileDecls.length === 0) {
      intraFileEdgesByPath.set(entry.path, []);
      continue;
    }

    const declByOrd = new Map<number, ResolvedDeclarationNodeV1>();
    for (const d of fileDecls) declByOrd.set(d.declOrd, d);

    // Pre-index direct & namespace imports for this file
    const directImportByLocal = new Map<string, { specifier: string; importedName: string; isTypeOnly: boolean }[]>();
    const namespaceImportByLocal = new Map<string, string[]>();

    for (const imp of blob.imports) {
      if (imp.isReexport && blob.language !== "rust") continue;
      if (imp.isNamespace || (imp.importedName === null && imp.localName !== null)) {
        const alias = imp.localName;
        if (alias) {
          const list = namespaceImportByLocal.get(alias) ?? [];
          list.push(imp.specifier);
          namespaceImportByLocal.set(alias, list);
        }
        continue;
      }
      if (blob.language === "go" && imp.importedName === null && imp.localName === null) {
        const defaultPkgAlias = posix.basename(imp.specifier);
        if (defaultPkgAlias && defaultPkgAlias !== "." && defaultPkgAlias !== "_") {
          const list = namespaceImportByLocal.get(defaultPkgAlias) ?? [];
          list.push(imp.specifier);
          namespaceImportByLocal.set(defaultPkgAlias, list);
        }
        continue;
      }
      if (imp.localName) {
        const list = directImportByLocal.get(imp.localName) ?? [];
        list.push({ specifier: imp.specifier, importedName: imp.importedName ?? imp.localName, isTypeOnly: imp.isTypeOnly });
        directImportByLocal.set(imp.localName, list);
      }
    }

    for (const occ of blob.occurrences) {
      if (occ.enclosingDeclOrd === null) continue;
      const sourceDecl = declByOrd.get(occ.enclosingDeclOrd);
      if (!sourceDecl) continue;
      if (occ.kind === "calls" && occ.receiverName?.startsWith("this.")) {
        const names = unresolvedFieldCalls.get(sourceDecl.id) ?? new Set<string>();
        names.add(occ.calleeName);
        unresolvedFieldCalls.set(sourceDecl.id, names);
        continue;
      }

      let resolvedTarget: ResolvedDeclarationNodeV1 | undefined;

      // 1. Intra-file resolution
      if (occ.receiverName === null) {
        // Walk enclosing lexical scopes upward (`sourceDecl` -> ancestors -> file top-level) so
        // nested closures resolve sibling helpers declared in their enclosing function before
        // falling through to module imports, while preserving shadowing.
        let scopeOrd: number | null = sourceDecl.declOrd;
        const visitedScopes = new Set<number>();
        while (true) {
          const matches = fileDecls.filter(
            (d) => d.parentDeclOrd === scopeOrd && d.name === occ.calleeName
          );
          if (matches.length === 1) {
            resolvedTarget = matches[0];
            break;
          }
          if (matches.length > 1 || scopeOrd === null) break;
          if (visitedScopes.has(scopeOrd)) break;
          visitedScopes.add(scopeOrd);
          scopeOrd = declByOrd.get(scopeOrd)?.parentDeclOrd ?? null;
        }
      } else if (
        SELF_RECEIVERS.has(occ.receiverName) ||
        occ.receiverName === sourceDecl.rootSymbolKey
      ) {
        // Method/member on `this` / `self` / enclosing class or impl
        const sameContainer = fileDecls.filter(
          (d) => d.rootSymbolKey === sourceDecl.rootSymbolKey && d.name === occ.calleeName
        );
        if (sameContainer.length === 1) resolvedTarget = sameContainer[0];
      } else {
        // Intra-file class/interface/namespace receiver (`const x = new LocalClass(); x.method()`)
        const localOwners = fileDecls.filter(
          (d) => d.parentDeclOrd === null && d.name === occ.receiverName
        );
        if (localOwners.length === 1) {
          const owner = localOwners[0]!;
          const directMembers = fileDecls.filter(
            (d) => d.parentDeclOrd === owner.declOrd && d.name === occ.calleeName
          );
          if (directMembers.length === 1) {
            resolvedTarget = directMembers[0];
          } else if (directMembers.length === 0) {
            const containerMembers = fileDecls.filter(
              (d) =>
                d.rootSymbolKey === owner.rootSymbolKey &&
                d.name === occ.calleeName &&
                d.declOrd !== owner.declOrd
            );
            if (containerMembers.length === 1) resolvedTarget = containerMembers[0];
          }
        }
      }

      // 2. Cross-file direct import or Go sibling package resolution
      if (!resolvedTarget && occ.receiverName === null) {
        const bindings = directImportByLocal.get(occ.calleeName);
        if (bindings && bindings.length === 1) {
          const b = bindings[0]!;
          const targetPaths = resolveImportTargetForLanguage(
            moduleIndex,
            entry.path,
            blob.language,
            b.specifier,
            b.importedName
          );
          resolvedTarget = lookupAcrossModuleTargets(targetPaths, b.importedName);
        } else if (!bindings && blob.language === "go") {
          const pkgDir = posix.dirname(entry.path) === "." ? "" : posix.dirname(entry.path);
          const siblingFiles = (moduleIndex.goFilesByDir.get(pkgDir) ?? []).filter((p) => p !== entry.path);
          const siblingMatches: ResolvedDeclarationNodeV1[] = [];
          for (const sib of siblingFiles) {
            const sibBlob = blobsByPath.get(sib);
            if (!sibBlob || sibBlob.oversize || sibBlob.parseErrors > 0) continue;
            for (const d of declarationsByPath.get(sib) ?? []) {
              if (d.parentDeclOrd === null && d.name === occ.calleeName) {
                siblingMatches.push(d);
              }
            }
          }
          if (siblingMatches.length === 1) {
            resolvedTarget = siblingMatches[0];
          }
        }
      }

      // 3. Cross-file namespace / module / Go package / Rust path receiver resolution
      if (!resolvedTarget && occ.receiverName !== null && !SELF_RECEIVERS.has(occ.receiverName)) {
        const nsSpecs = namespaceImportByLocal.get(occ.receiverName);
        if (nsSpecs && nsSpecs.length === 1) {
          const targetPaths = resolveImportTargetForLanguage(
            moduleIndex,
            entry.path,
            blob.language,
            nsSpecs[0]!,
            occ.calleeName
          );
          resolvedTarget = lookupAcrossModuleTargets(targetPaths, occ.calleeName);
        } else if (!nsSpecs && blob.language === "rust" && occ.receiverName.includes("::")) {
          const targetPaths = resolveRustModuleTarget(moduleIndex, entry.path, occ.receiverName);
          resolvedTarget = lookupAcrossModuleTargets(targetPaths, occ.calleeName);
        } else {
          // Also check if `receiverName` was imported directly as a class/interface/struct/submodule
          const directRecv = directImportByLocal.get(occ.receiverName);
          if (directRecv && directRecv.length === 1) {
            const b = directRecv[0]!;
            const targetPaths = resolveImportTargetForLanguage(
              moduleIndex,
              entry.path,
              blob.language,
              b.specifier,
              b.importedName
            );
            // First resolve the imported class/interface/namespace (following re-export barrels)
            // and look up its member `occ.calleeName`.
            const ownerDecl = lookupAcrossModuleTargets(targetPaths, b.importedName);
            if (ownerDecl) {
              const ownerFileDecls = declarationsByPath.get(ownerDecl.path) ?? [];
              const directMembers = ownerFileDecls.filter(
                (d) => d.parentDeclOrd === ownerDecl.declOrd && d.name === occ.calleeName
              );
              if (directMembers.length === 1) {
                resolvedTarget = directMembers[0];
              } else if (directMembers.length === 0) {
                const containerMembers = ownerFileDecls.filter(
                  (d) =>
                    d.rootSymbolKey === ownerDecl.rootSymbolKey &&
                    d.name === occ.calleeName &&
                    d.declOrd !== ownerDecl.declOrd
                );
                if (containerMembers.length === 1) resolvedTarget = containerMembers[0];
              }
            }
            const tsJs = blob.language === "typescript" || blob.language === "tsx" || blob.language === "javascript";
            if (!resolvedTarget && tsJs && occ.kind === "calls" && !b.isTypeOnly &&
              (ownerDecl?.kind === "constant" || ownerDecl?.kind === "variable")) {
              // A value such as an imported schema is the binding invoked through its API.
              resolvedTarget = ownerDecl;
            }
            if (!resolvedTarget && !tsJs) {
              // Fallback for submodules (e.g. Python `from pkg import sub; sub.fn()`) or direct target container matches
              const subHit = lookupAcrossModuleTargets(targetPaths, occ.calleeName);
              if (subHit) {
                resolvedTarget = subHit;
              } else if (targetPaths.length === 1) {
                const targetDecls = declarationsByPath.get(targetPaths[0]!) ?? [];
                const staticMatches = targetDecls.filter(
                  (d) =>
                    d.rootSymbolKey === b.importedName &&
                    d.name === occ.calleeName
                );
                if (staticMatches.length === 1) resolvedTarget = staticMatches[0];
              }
            }
          }
        }
      }

      if (!resolvedTarget) continue;

      recordSymbolEdge({
        fromId: sourceDecl.id,
        toId: resolvedTarget.id,
        fromPath: entry.path,
        toPath: resolvedTarget.path,
        fromRootSymbol: sourceDecl.rootSymbolKey,
        toRootSymbol: resolvedTarget.rootSymbolKey,
        kind: occ.kind,
        line: occ.line
      });

      if (resolvedTarget.path === entry.path) {
        if (sourceDecl.rootSymbolKey !== resolvedTarget.rootSymbolKey) {
          const left = compareText(sourceDecl.rootSymbolKey, resolvedTarget.rootSymbolKey) <= 0
            ? sourceDecl.rootSymbolKey
            : resolvedTarget.rootSymbolKey;
          const right = left === sourceDecl.rootSymbolKey
            ? resolvedTarget.rootSymbolKey
            : sourceDecl.rootSymbolKey;
          intraMap.set(`${left}\0${right}`, { from: left, to: right });
        }
      } else {
        // Guard against false runtime built-in names without an explicit import binding
        if (
          RUNTIME_BUILTIN_CALL_NAMES.has(resolvedTarget.name) &&
          !directImportByLocal.has(occ.calleeName) &&
          !(occ.receiverName && (namespaceImportByLocal.has(occ.receiverName) || directImportByLocal.has(occ.receiverName)))
        ) {
          continue;
        }
        const fromSymbol = sourceDecl.qualifiedName || sourceDecl.name;
        const toSymbol = resolvedTarget.qualifiedName || resolvedTarget.name;
        const crossKey = `${entry.path}\0${resolvedTarget.path}\0${fromSymbol}\0${toSymbol}\0${occ.kind}`;
        if (!seenCrossEdgeKeys.has(crossKey)) {
          seenCrossEdgeKeys.add(crossKey);
          crossEdgesRaw.push({
            fromPath: entry.path,
            toPath: resolvedTarget.path,
            fromSymbol,
            toSymbol,
            kind: occ.kind
          });
        }
      }
    }

    intraFileEdgesByPath.set(
      entry.path,
      [...intraMap.values()].sort((a, b) => compareText(a.from, b.from) || compareText(a.to, b.to))
    );
  }

  crossEdgesRaw.sort(
    (left, right) =>
      compareText(left.fromPath, right.fromPath) ||
      compareText(left.toPath, right.toPath) ||
      compareText(left.fromSymbol, right.fromSymbol) ||
      compareText(left.toSymbol, right.toSymbol) ||
      compareText(left.kind, right.kind)
  );

  return {
    moduleIndex,
    blobsByPath,
    declarationsByPath,
    declarationsById,
    declarationsByName,
    topLevelByPath,
    intraFileEdgesByPath,
    outgoingSymbolEdges,
    unresolvedFieldCalls,
    crossFileCallEdges: crossEdgesRaw
  };
}

function serializeModuleIndex(index: ModuleResolutionIndex): NativeModuleIndexInput {
  const goFilesByDir: Record<string, readonly string[]> = {};
  for (const [dir, files] of index.goFilesByDir) goFilesByDir[dir] = files;
  return {
    visiblePaths: [...index.visiblePaths],
    workspacePackages: index.workspacePackages,
    goModules: index.goModules,
    rustCrateRoots: index.rustCrateRoots,
    goFilesByDir
  };
}

function loadReadyWorktreeManifest(
  root: string,
  databasePath?: string
): { dbPath: string; manifest: BuiltinTreeManifestV1 } | undefined {
  const dbPath = databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    return undefined;
  }
  if (!store) return undefined;
  try {
    const built = buildWorktreeTreeManifest(root, store);
    return { dbPath, manifest: built.manifest };
  } finally {
    store.close();
  }
}

function loadReadyWorktreeImports(
  root: string,
  databasePath?: string
): {
  manifest: BuiltinTreeManifestV1;
  importsByPath: Map<string, readonly import("@archcontext/contracts").ExtractedImportFactV1[]>;
  complete: boolean;
} | undefined {
  const dbPath = databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    return undefined;
  }
  if (!store) return undefined;

  try {
    const built = buildWorktreeTreeManifest(root, store);
    const importsByPath = new Map<string, readonly import("@archcontext/contracts").ExtractedImportFactV1[]>();
    let complete = built.manifest.unindexedSupportedPaths.size === 0;

    for (const entry of built.manifest.entries) {
      const facts = store.readBlobImportsOnly({
        blobSha256: entry.blobSha256,
        language: entry.language,
        extractorVersion: EXTRACTION_VERSION
      });
      if (!facts) {
        complete = false;
        continue;
      }
      importsByPath.set(entry.path, facts.imports);
    }

    return { manifest: built.manifest, importsByPath, complete };
  } finally {
    store.close();
  }
}

function loadReadyWorktreeFacts(
  root: string,
  databasePath?: string
): { manifest: BuiltinTreeManifestV1; blobsByPath: Map<string, ExtractedBlobFactsV1>; complete: boolean } | undefined {
  const dbPath = databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    return undefined;
  }
  if (!store) return undefined;

  try {
    const built = buildWorktreeTreeManifest(root, store);
    const blobsByPath = new Map<string, ExtractedBlobFactsV1>();
    let complete = built.manifest.unindexedSupportedPaths.size === 0;

    for (const entry of built.manifest.entries) {
      const facts = store.readBlobFacts({
        blobSha256: entry.blobSha256,
        language: entry.language,
        extractorVersion: EXTRACTION_VERSION
      });
      if (!facts) {
        complete = false;
        continue;
      }
      blobsByPath.set(entry.path, facts);
    }

    // Strict freshness attestation: any supported file missing from `code-facts.sqlite` leaves `complete = false`.

    return { manifest: built.manifest, blobsByPath, complete };
  } finally {
    store.close();
  }
}

interface RawImportRecord {
  filePath: string;
  specifier: string;
  line: number;
  language: CodeFactsLanguageV1;
  importedName: string | null;
}

function compareRawImports(a: RawImportRecord, b: RawImportRecord): number {
  return compareText(a.filePath, b.filePath) || compareText(a.specifier, b.specifier) || a.line - b.line;
}

/**
 * Built-in counterpart to `repositoryImportPairs` (`import-population.ts`).
 */
export function builtinRepositoryImportPairs(
  root: string,
  limit: number,
  worktreeDigest: string,
  sourceFiles: readonly string[],
  options: {
    databasePath?: string;
    scope?: {
      paths: ReadonlySet<string>;
      incomingWorkspaceSpecifiers: readonly string[];
      resolveWorkspaceTarget(specifier: string): string | null;
    };
  } = {}
): RepositoryImportPairsV1 {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`import node limit must be a positive integer, got ${limit}`);
  }
  const loaded = loadReadyWorktreeImports(root, options.databasePath);
  if (!loaded) {
    return {
      pairs: [],
      truncated: true,
      availability: "unavailable",
      indexedWorktreeDigest: null,
      importNodeCount: null,
      importNodeLimit: limit,
      importNodeLimitExceeded: false
    };
  }

  const visibleSet = new Set(sourceFiles);
  const resolutionVisibleSet = new Set(sourceFiles);
  for (const p of loaded.manifest.visiblePaths) {
    if (p === "package.json" || p.endsWith("/package.json") || p === "go.mod" || p.endsWith("/go.mod") || p === "Cargo.toml" || p.endsWith("/Cargo.toml")) {
      resolutionVisibleSet.add(p);
    }
  }
  const effectiveManifest: BuiltinTreeManifestV1 = {
    ...loaded.manifest,
    visiblePaths: resolutionVisibleSet
  };
  const modIndex = buildModuleResolutionIndex(effectiveManifest);

  const resolveSingleTarget = (rec: RawImportRecord): string | null => {
    // Relative or language-local resolution first, then caller-supplied workspace resolver
    if (rec.specifier.startsWith(".") || rec.language === "python" || rec.language === "go" || rec.language === "rust") {
      const hits = resolveImportTargetForLanguage(
        modIndex,
        rec.filePath,
        rec.language,
        rec.specifier,
        rec.importedName
      );
      if (hits.length === 1 && visibleSet.has(hits[0]!)) return hits[0]!;
    }
    if (options.scope) {
      return options.scope.resolveWorkspaceTarget(rec.specifier);
    }
    return null;
  };

  const allImports: RawImportRecord[] = [];
  const seenStatement = new Set<string>();
  for (const entry of loaded.manifest.entries) {
    if (!visibleSet.has(entry.path)) continue;
    const blobImports = loaded.importsByPath.get(entry.path);
    if (!blobImports) continue;
    for (const imp of blobImports) {
      // Collapse multi-binding statements (multiple named bindings from one specifier on one line)
      // to one import-statement observation before counting and enforcing `limit`. Keep Python's
      // `importedName` distinct because `from pkg import sub1, sub2` can resolve to submodules.
      const statementKey = entry.language === "python"
        ? `${entry.path}\0${imp.specifier}\0${imp.line}\0${imp.importedName ?? ""}`
        : `${entry.path}\0${imp.specifier}\0${imp.line}`;
      if (seenStatement.has(statementKey)) continue;
      seenStatement.add(statementKey);
      allImports.push({
        filePath: entry.path,
        specifier: imp.specifier,
        line: imp.line,
        language: entry.language,
        importedName: imp.importedName
      });
    }
  }

  const filteredImports = options.scope === undefined
    ? allImports
    : allImports.filter((rec) => {
        if (options.scope!.paths.has(rec.filePath)) return true;
        const to = resolveSingleTarget(rec);
        return to !== null && options.scope!.paths.has(to);
      });

  filteredImports.sort(compareRawImports);
  const totalCount = filteredImports.length;
  const limitExceeded = totalCount > limit;
  const kept = filteredImports.slice(0, limit);

  const pairsMap = new Map<string, RepositoryImportPairV1>();
  for (const rec of kept) {
    const to = resolveSingleTarget(rec);
    const key = JSON.stringify([rec.filePath, rec.specifier]);
    const prevEntry = pairsMap.get(key);
    const firstLine = prevEntry?.line === undefined ? rec.line : Math.min(prevEntry.line, rec.line);
    const resolvedTo = to ?? prevEntry?.to ?? null;
    pairsMap.set(key, {
      from: rec.filePath,
      specifier: rec.specifier,
      to: resolvedTo,
      ...(firstLine >= 1 ? { line: firstLine } : {})
    });
  }

  const pairs = [...pairsMap.keys()].sort().map((k) => pairsMap.get(k)!);
  return {
    pairs,
    truncated: false,
    availability: loaded.complete ? "ready" : "unavailable",
    indexedWorktreeDigest: loaded.complete ? worktreeDigest : null,
    importNodeCount: totalCount,
    importNodeLimit: limit,
    importNodeLimitExceeded: limitExceeded
  };
}

/**
 * Built-in counterpart to `readRepositoryStructuralFacts` (`structural-facts.ts`).
 */
export function readBuiltinRepositoryStructuralFacts(
  root: string,
  trackedPaths: readonly string[],
  options: {
    callEdgeLimit?: number;
    readFileLineCount?: (repoPath: string) => number | null;
    databasePath?: string;
  } = {}
): RepositoryStructuralFactsV1 {
  const callEdgeLimit = Math.max(1, Math.trunc(options.callEdgeLimit ?? CAPABILITY_DEPENDENCIES_CALL_EDGE_LIMIT));
  const sortedTracked = [...new Set(trackedPaths)].sort(compareText);

  if (isNativeKernelAvailable() && options.databasePath !== ":memory:") {
    const ready = loadReadyWorktreeManifest(root, options.databasePath);
    if (!ready) {
      return {
        coverage: "unknown",
        reasonCodes: ["code-facts-unavailable"],
        callEdges: [],
        callEdgeCount: 0,
        callEdgeLimit,
        callEdgeLimitExceeded: false,
        fileStructures: [],
        indexedFiles: new Map()
      };
    }
    const modIndex = buildModuleResolutionIndex(ready.manifest);
    const native = nativeQueryStructuralFacts({
      op: "structural_facts",
      databasePath: ready.dbPath,
      entries: ready.manifest.entries.map((entry) => ({
        path: entry.path,
        blobSha256: entry.blobSha256,
        language: entry.language
      })),
      moduleIndex: serializeModuleIndex(modIndex),
      trackedPaths: sortedTracked,
      callEdgeLimit,
      runtimeBuiltinCallNames: [...RUNTIME_BUILTIN_CALL_NAMES]
    });
    if (native) {
      const complete = native.complete && ready.manifest.unindexedSupportedPaths.size === 0;
      const indexedFiles = new Map<string, IndexedFileFactV1>();
      for (const item of native.indexedFiles) {
        indexedFiles.set(item.path, {
          contentHash: item.contentHash,
          nodeCount: item.nodeCount,
          errors: item.errors
        });
      }
      const fileStructures: FileSymbolStructureFactV1[] = native.fileStructures.map((fs) => ({
        path: fs.path,
        lineCount: Math.max(fs.lineCount, options.readFileLineCount?.(fs.path) ?? 0),
        topLevelSymbols: fs.topLevelSymbols.map((s) => ({ ...s })),
        intraFileEdges: fs.intraFileEdges.map((e) => ({ ...e }))
      }));
      const reasonCodes: string[] = [];
      let coverage: EvidenceCoverageLevelV2 = complete ? "complete" : "partial";
      if (native.callEdgeLimitExceeded) {
        coverage = "partial";
        reasonCodes.push(CAPABILITY_DEPENDENCIES_CALL_LIMIT_REASON);
      }
      if (!complete) {
        reasonCodes.push("code-facts-incomplete");
      }
      return {
        coverage,
        reasonCodes: reasonCodes.sort(compareText),
        callEdges: native.callEdges.map((e) => ({ ...e })),
        callEdgeCount: native.callEdgeCount,
        callEdgeLimit: native.callEdgeLimit,
        callEdgeLimitExceeded: native.callEdgeLimitExceeded,
        fileStructures,
        indexedFiles
      };
    }
  }

  const loaded = loadReadyWorktreeFacts(root, options.databasePath);

  if (!loaded) {
    return {
      coverage: "unknown",
      reasonCodes: ["code-facts-unavailable"],
      callEdges: [],
      callEdgeCount: 0,
      callEdgeLimit,
      callEdgeLimitExceeded: false,
      fileStructures: [],
      indexedFiles: new Map()
    };
  }

  const graph = buildResolvedL2Graph(loaded.manifest, loaded.blobsByPath);
  const indexedFiles = new Map<string, IndexedFileFactV1>();
  for (const [path, blob] of loaded.blobsByPath) {
    if (blob.oversize) continue;
    indexedFiles.set(path, {
      contentHash: blob.blobSha256,
      nodeCount: blob.declarations.length + blob.imports.length,
      errors: blob.parseErrors
    });
  }

  const querySet = new Set(sortedTracked.filter((p) => indexedFiles.has(p)));
  const scopedCrossEdges = graph.crossFileCallEdges.filter(
    (edge) => querySet.has(edge.fromPath) && querySet.has(edge.toPath)
  );
  const callEdgeLimitExceeded = scopedCrossEdges.length > callEdgeLimit;
  const callEdges = callEdgeLimitExceeded ? scopedCrossEdges.slice(0, callEdgeLimit) : scopedCrossEdges;

  const fileStructures: FileSymbolStructureFactV1[] = [...querySet].sort(compareText).map((path) => {
    const blob = loaded.blobsByPath.get(path)!;
    const topNodes = graph.topLevelByPath.get(path) ?? [];
    const maxEndLine = topNodes.reduce((max, n) => Math.max(max, n.endLine), 0);
    const lineCount = Math.max(blob.lineCount, maxEndLine, options.readFileLineCount?.(path) ?? 0);
    return {
      path,
      lineCount,
      topLevelSymbols: topNodes.map((node) => ({
        name: node.name,
        qualifiedName: node.qualifiedName || node.name,
        kind: node.kind,
        startLine: node.startLine,
        endLine: node.endLine,
        isExported: node.isExported
      })),
      intraFileEdges: [...(graph.intraFileEdgesByPath.get(path) ?? [])]
    };
  });

  const reasonCodes: string[] = [];
  let coverage: EvidenceCoverageLevelV2 = loaded.complete ? "complete" : "partial";
  if (callEdgeLimitExceeded) {
    coverage = "partial";
    reasonCodes.push(CAPABILITY_DEPENDENCIES_CALL_LIMIT_REASON);
  }
  if (!loaded.complete) {
    reasonCodes.push("code-facts-incomplete");
  }

  return {
    coverage,
    reasonCodes: reasonCodes.sort(compareText),
    callEdges,
    callEdgeCount: callEdges.length,
    callEdgeLimit,
    callEdgeLimitExceeded,
    fileStructures,
    indexedFiles
  };
}

function declMatchesKillTarget(decl: ExtractedDeclarationFactV1, symbol: string): boolean {
  if (decl.name === symbol || decl.qualifiedName === symbol) return true;
  if (decl.qualifiedName.replaceAll("::", ".") === symbol) return true;
  if (decl.qualifiedName.endsWith(`::${symbol}`)) return true;
  if (decl.qualifiedName.endsWith(`.${symbol}`)) return true;
  return false;
}

/**
 * Built-in fail-closed 3-state verification for `kind: "symbol"` kill-list targets (`structural-facts.ts`).
 */
export function verifyBuiltinSymbolKillList(
  root: string,
  targets: readonly string[],
  options: {
    codeFactsReady: boolean;
    trackedFiles?: ReadonlySet<string>;
    caseInsensitive?: boolean;
    caseAliasedUnknownPaths?: ReadonlySet<string>;
    databasePath?: string;
  }
): SymbolKillListCheckV1[] {
  if (targets.length === 0) return [];
  if (!options.codeFactsReady) {
    return targets.map((target) => ({ target, status: "unknown", reasonCode: "code-facts-unavailable" }));
  }

  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    return targets.map((target) => ({ target, status: "unknown", reasonCode: "code-facts-unavailable" }));
  }
  if (!store) {
    return targets.map((target) => ({ target, status: "unknown", reasonCode: "code-facts-unavailable" }));
  }

  try {
    const built = buildWorktreeTreeManifest(root, store);
    const entryByPath = new Map(built.manifest.entries.map((e) => [e.path, e]));

    const trackedByLower = new Map<string, string[]>();
    if (options.caseInsensitive && options.trackedFiles) {
      for (const trackedPath of options.trackedFiles) {
        const key = trackedPath.toLowerCase();
        const group = trackedByLower.get(key);
        if (group) group.push(trackedPath);
        else trackedByLower.set(key, [trackedPath]);
      }
    }

    return targets.map((target): SymbolKillListCheckV1 => {
      const parsed = parseRefactorKillListSymbolTarget(target);
      if (!parsed) {
        return { target, status: "unknown", reasonCode: "kill-list-symbol-ambiguous" };
      }
      if (options.caseAliasedUnknownPaths?.has(parsed.path)) {
        return { target, status: "unknown", reasonCode: "code-facts-file-unindexed" };
      }
      const matchedTracked = options.trackedFiles === undefined
        ? []
        : options.trackedFiles.has(parsed.path)
          ? [parsed.path]
          : options.caseInsensitive
            ? (trackedByLower.get(parsed.path.toLowerCase()) ?? [])
            : [];
      const onDiskRequested = existsSync(join(root, parsed.path));
      if (options.trackedFiles !== undefined && matchedTracked.length === 0 && !onDiskRequested) {
        return { target, status: "absent" };
      }
      if (options.trackedFiles === undefined && !onDiskRequested) {
        return { target, status: "absent" };
      }

      const candidatePaths = matchedTracked.length > 0 ? matchedTracked : [parsed.path];
      let firstUnknownReason: string | undefined;
      for (const candidatePath of candidatePaths) {
        if (!languageForPath(candidatePath) || built.manifest.unindexedSupportedPaths.has(candidatePath)) {
          firstUnknownReason ??= "code-facts-file-unindexed";
          continue;
        }
        const entry = entryByPath.get(candidatePath);
        if (!entry || entry.oversize) {
          firstUnknownReason ??= "code-facts-file-unindexed";
          continue;
        }
        const diskPath = join(root, candidatePath);
        if (existsSync(diskPath)) {
          try {
            if (!worktreeBytesMatchBlob(readFileSync(diskPath), entry.blobSha256)) {
              firstUnknownReason ??= "code-facts-digest-mismatch";
              continue;
            }
          } catch {
            firstUnknownReason ??= "code-facts-digest-mismatch";
            continue;
          }
        }
        const blobFacts = store!.readBlobFacts({
          blobSha256: entry.blobSha256,
          language: entry.language,
          extractorVersion: EXTRACTION_VERSION
        });
        if (!blobFacts) {
          firstUnknownReason ??= "code-facts-file-unindexed";
          continue;
        }
        if (blobFacts.parseErrors > 0) {
          firstUnknownReason ??= "code-facts-parse-errors";
          continue;
        }
        if (blobFacts.declarations.some((decl) => declMatchesKillTarget(decl, parsed.symbol))) {
          return { target, status: "present" };
        }
      }
      if (firstUnknownReason !== undefined) {
        return { target, status: "unknown", reasonCode: firstUnknownReason };
      }
      return { target, status: "absent" };
    });
  } finally {
    store.close();
  }
}

function collectContainedDeclarationIds(
  fileDecls: readonly ResolvedDeclarationNodeV1[],
  rootDeclOrd: number
): Set<string> {
  const childrenByParent = new Map<number, ResolvedDeclarationNodeV1[]>();
  for (const d of fileDecls) {
    if (d.parentDeclOrd === null) continue;
    const list = childrenByParent.get(d.parentDeclOrd) ?? [];
    list.push(d);
    childrenByParent.set(d.parentDeclOrd, list);
  }
  const dest = new Set<string>();
  const stack = [...(childrenByParent.get(rootDeclOrd) ?? [])];
  while (stack.length > 0) {
    const child = stack.pop()!;
    if (dest.has(child.id)) continue;
    dest.add(child.id);
    for (const grand of childrenByParent.get(child.declOrd) ?? []) {
      stack.push(grand);
    }
  }
  return dest;
}

/**
 * Opens a zero-copy read-only `BuiltinSymbolReader` backed by `code-facts.sqlite` and preloaded
 * `web-tree-sitter` grammars (`#298`).
 */
export function openBuiltinSymbolReader(
  workspaceRoot: string,
  options: { databasePath?: string } = {}
): BuiltinSymbolReaderResult {
  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(workspaceRoot);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    return { availability: "unavailable", reasonCode: "index-open-failed" };
  }
  if (!store) {
    return { availability: "unavailable", reasonCode: "index-missing" };
  }

  let manifest!: BuiltinTreeManifestV1;
  let complete = true;
  const declsByPath = new Map<string, readonly ResolvedDeclarationNodeV1[]>();
  const declsById = new Map<string, ResolvedDeclarationNodeV1>();
  const declsByName = new Map<string, ResolvedDeclarationNodeV1[]>();
  const blobMetaByPath = new Map<string, { blobSha256: string; oversize: boolean }>();
  let lazyGraph: ResolvedL2GraphV1 | undefined;

  try {
    let resolvedManifest: BuiltinTreeManifestV1 | undefined;
    const rawSynced = store.readEngineMeta(lastSyncedManifestKey(workspaceRoot));
    if (rawSynced) {
      try {
        const parsed = JSON.parse(rawSynced) as {
          commitSha: string;
          visiblePaths: string[];
          entries: BuiltinTreeManifestV1["entries"];
          unindexedSupportedPaths: string[];
          treeFactsDigest: string;
        };
        if (parsed && Array.isArray(parsed.entries) && Array.isArray(parsed.visiblePaths)) {
          const manifestVisiblePaths = new Set(parsed.visiblePaths);
          resolvedManifest = {
            root: workspaceRoot,
            commitSha: parsed.commitSha,
            visiblePaths: manifestVisiblePaths,
            entries: parsed.entries,
            unindexedSupportedPaths: new Set(parsed.unindexedSupportedPaths ?? []),
            treeFactsDigest: parsed.treeFactsDigest,
            readTextFile: (repoPath: string) => {
              if (!manifestVisiblePaths.has(repoPath)) return undefined;
              try {
                const abs = join(workspaceRoot, repoPath);
                return lstatSync(abs).isFile() ? readFileSync(abs, "utf8") : undefined;
              } catch { return undefined; }
            }
          };
        }
      } catch {
        resolvedManifest = undefined;
      }
    }
    manifest = resolvedManifest ?? buildWorktreeTreeManifest(workspaceRoot, store).manifest;
    for (const entry of manifest.entries) {
      const facts = store.readBlobDeclarationsOnly({
        blobSha256: entry.blobSha256,
        language: entry.language,
        extractorVersion: EXTRACTION_VERSION
      });
      if (!facts) {
        complete = false;
        continue;
      }
      blobMetaByPath.set(entry.path, { blobSha256: facts.blobSha256, oversize: facts.oversize });
      const byOrd = new Map<number, ExtractedDeclarationFactV1>();
      for (const d of facts.declarations) byOrd.set(d.declOrd, d);
      const fileNodes: ResolvedDeclarationNodeV1[] = facts.declarations.map((decl) => {
        let cur = decl;
        const seen = new Set<number>([cur.declOrd]);
        while (cur.parentDeclOrd !== null && !seen.has(cur.parentDeclOrd)) {
          const parent = byOrd.get(cur.parentDeclOrd);
          if (!parent) break;
          seen.add(parent.declOrd);
          cur = parent;
        }
        const id = declarationSymbolId(entry.path, decl);
        const node: ResolvedDeclarationNodeV1 = {
          id,
          path: entry.path,
          language: entry.language,
          declOrd: decl.declOrd,
          parentDeclOrd: decl.parentDeclOrd,
          rootSymbolKey: cur.qualifiedName || cur.name,
          name: decl.name,
          qualifiedName: decl.qualifiedName,
          kind: decl.kind,
          startLine: decl.startLine,
          endLine: decl.endLine,
          isExported: decl.isExported
        };
        declsById.set(id, node);
        let named = declsByName.get(node.name);
        if (!named) {
          named = [];
          declsByName.set(node.name, named);
        }
        named.push(node);
        return node;
      });
      declsByPath.set(entry.path, fileNodes);
    }
  } catch {
    return { availability: "unavailable", reasonCode: "index-open-failed" };
  } finally {
    store.close();
  }

  const ensureGraph = (): ResolvedL2GraphV1 => {
    if (lazyGraph) return lazyGraph;
    const reopen = CodeFactsBlobStore.openReadOnly(dbPath);
    const blobsByPath = new Map<string, ExtractedBlobFactsV1>();
    try {
      if (reopen) {
        for (const entry of manifest.entries) {
          const facts = reopen.readBlobFacts({
            blobSha256: entry.blobSha256,
            language: entry.language,
            extractorVersion: EXTRACTION_VERSION
          });
          if (facts) blobsByPath.set(entry.path, facts);
        }
      }
    } finally {
      reopen?.close();
    }
    lazyGraph = buildResolvedL2Graph(manifest, blobsByPath);
    return lazyGraph;
  };

  const toSymbolDecl = (d: Pick<ExtractedDeclarationFactV1, "name" | "qualifiedName" | "startLine" | "endLine">): BuiltinSymbolDeclaration => ({
    name: d.name,
    qualifiedName: d.qualifiedName,
    startLine: d.startLine,
    endLine: d.endLine
  });

  const toIndexedDecl = (d: ResolvedDeclarationNodeV1): BuiltinIndexedDeclaration => ({
    id: d.id,
    kind: d.kind,
    path: d.path,
    name: d.name,
    qualifiedName: d.qualifiedName,
    startLine: d.startLine,
    endLine: d.endLine
  });

  return {
    availability: "ready",
    reader: {
      supportsPath: (path) => supportsPath(path),
      declarationsInSource: (path, content) => {
        try {
          const decls = extractDeclarationsInSourceSync(path, content);
          if (!decls) return undefined;
          return decls
            .map(toSymbolDecl)
            .sort((a, b) => (a.startLine - b.startLine) || a.qualifiedName.localeCompare(b.qualifiedName));
        } catch {
          return undefined;
        }
      },
      declarationsNamed: (name) =>
        (declsByName.get(name) ?? [])
          .map(toSymbolDecl)
          .sort((a, b) => (a.startLine - b.startLine) || a.qualifiedName.localeCompare(b.qualifiedName)),
      indexedDeclarations: (path, bytes) => {
        const meta = blobMetaByPath.get(path);
        if (!meta || meta.oversize) return undefined;
        try {
          if (!worktreeBytesMatchBlob(bytes, meta.blobSha256)) return undefined;
        } catch {
          return undefined;
        }
        return (declsByPath.get(path) ?? []).map(toIndexedDecl);
      },
      complete,
      callees: (ids) => {
        if (ids.length === 0) return new Map<string, BuiltinCallee[]>();
        if (isNativeKernelAvailable() && dbPath !== ":memory:") {
          const modIndex = buildModuleResolutionIndex(manifest);
          const native = nativeQueryCallees({
            op: "callees",
            databasePath: dbPath,
            entries: manifest.entries.map((entry) => ({
              path: entry.path,
              blobSha256: entry.blobSha256,
              language: entry.language
            })),
            moduleIndex: serializeModuleIndex(modIndex),
            ids,
            runtimeBuiltinCallNames: [...RUNTIME_BUILTIN_CALL_NAMES]
          });
          if (native) {
            const out = new Map<string, BuiltinCallee[]>();
            for (const [id, list] of Object.entries(native.callees)) {
              if (list.length > 0) out.set(id, list.map((c) => ({ ...c, containerKinds: [...c.containerKinds] })));
            }
            return out;
          }
        }
        const graph = ensureGraph();
        const out = new Map<string, BuiltinCallee[]>();
        for (const id of ids) {
          const edges = graph.outgoingSymbolEdges.get(id) ?? [];
          if (edges.length === 0) continue;
          const byTarget = new Map<string, BuiltinCallee>();
          for (const edge of edges) {
            const target = graph.declarationsById.get(edge.toId);
            if (!target) continue;
            const containerKinds: string[] = [];
            let parentOrd = target.parentDeclOrd;
            const targetFileDecls = graph.declarationsByPath.get(target.path) ?? [];
            const seen = new Set<number>();
            while (parentOrd !== null && !seen.has(parentOrd)) {
              seen.add(parentOrd);
              const parent = targetFileDecls.find((d) => d.declOrd === parentOrd);
              if (!parent) break;
              containerKinds.push(parent.kind);
              parentOrd = parent.parentDeclOrd;
            }
            byTarget.set(target.id, { ...toIndexedDecl(target), containerKinds });
          }
          if (byTarget.size > 0) out.set(id, [...byTarget.values()]);
        }
        return out;
      },
      contained: (ids) => {
        const result = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]));
        for (const rootId of ids) {
          const rootDecl = declsById.get(rootId);
          if (!rootDecl) continue;
          const fileDecls = declsByPath.get(rootDecl.path) ?? [];
          result.set(rootId, collectContainedDeclarationIds(fileDecls, rootDecl.declOrd));
        }
        return result;
      },
      close: () => store?.close()
    }
  };
}

/**
 * Resolves built-in import graphs and selector call-site evidence for capability projections.
 */
export function loadBuiltinCapabilityProjectionInputs(
  root: string,
  model: NativeModel,
  options: {
    sourceFiles?: readonly string[];
    footprints?: readonly CapabilitySourceFootprint[];
    importNodeLimit?: number;
    importGraphs?: boolean;
    databasePath?: string;
  } = {}
): CapabilityProjectionInputs {
  let visibleFiles: readonly string[] | undefined = options.sourceFiles;
  const sourceFiles = () => (visibleFiles ??= listGitVisibleFiles(root));
  const declaresFootprint =
    options.importGraphs !== false &&
    model.nodes.some((node) => (nativeNodeSource(node)?.include ?? []).length > 0);
  const footprints = declaresFootprint
    ? options.footprints ?? loadCapabilitySourceFootprints(root, model, sourceFiles())
    : [];
  const entrypointNodes = model.nodes
    .map((node) => ({ nodeId: node.id, entrypoints: nativeNodeSource(node)?.entrypoints ?? [] }))
    .filter((entry) => entry.entrypoints.length > 0)
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId));

  if (footprints.length === 0 && entrypointNodes.length === 0) {
    return { importGraphs: [], selectorEvidence: [] };
  }

  const limit = options.importNodeLimit ?? CODEGRAPH_IMPORT_NODE_READ_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`import node limit must be a positive integer, got ${limit}`);
  }

  const ready = loadReadyWorktreeManifest(root, options.databasePath);
  if (!ready) {
    return { importGraphs: [], selectorEvidence: [] };
  }

  let importGraphs: CapabilityImportGraph[] = [];
  let importPopulation: ProjectionImportPopulationV1 | undefined;

  if (footprints.length > 0) {
    const pop = builtinRepositoryImportPairs(root, limit, ready.manifest.treeFactsDigest, sourceFiles(), {
      ...(options.databasePath ? { databasePath: options.databasePath } : {})
    });
    const resolved = pop.pairs.flatMap((p) => (p.to === null ? [] : [{ from: p.from, to: p.to }]));
    importGraphs = footprints.map((footprint) => {
      const scope = new Set(footprint.files);
      const edges = new Map<string, CapabilityImportEdge>();
      for (const pair of resolved) {
        if (!scope.has(pair.from)) continue;
        edges.set(`${pair.from} ${pair.to}`, pair);
      }
      return {
        nodeId: footprint.nodeId,
        files: footprint.files,
        edges: [...edges.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
        truncated: pop.truncated,
        ...(pop.importNodeLimitExceeded ? { importNodeLimitExceeded: true as const } : {})
      };
    });
    importPopulation = {
      pairs: pop.pairs,
      truncated: pop.truncated,
      importNodeCount: pop.importNodeCount,
      importNodeLimit: pop.importNodeLimit,
      importNodeLimitExceeded: pop.importNodeLimitExceeded
    };
  }

  if (entrypointNodes.length === 0) {
    return {
      importGraphs,
      selectorEvidence: [],
      ...(importPopulation ? { importPopulation } : {})
    };
  }

  const visibleSet = new Set(sourceFiles());
  const resolutionVisibleSet = new Set(visibleSet);
  for (const p of ready.manifest.visiblePaths) {
    if (p === "package.json" || p.endsWith("/package.json") || p === "go.mod" || p.endsWith("/go.mod") || p === "Cargo.toml" || p.endsWith("/Cargo.toml")) {
      resolutionVisibleSet.add(p);
    }
  }
  const effectiveManifest: BuiltinTreeManifestV1 = {
    ...ready.manifest,
    visiblePaths: resolutionVisibleSet
  };

  if (isNativeKernelAvailable() && options.databasePath !== ":memory:") {
    const modIndex = buildModuleResolutionIndex(effectiveManifest);
    const selectors = entrypointNodes.flatMap((entry) =>
      entry.entrypoints.flatMap((entrypoint) =>
        entrypoint.symbols.flatMap((source) =>
          source.sinks.map((sink) => ({
            nodeId: entry.nodeId,
            entrypointId: entrypoint.id,
            sourcePath: entrypoint.path,
            sourceSymbol: source.name,
            sinkId: sink.id,
            sinkPath: sink.path,
            sinkSymbol: sink.symbol
          }))
        )
      )
    );
    const native = nativeQuerySelectorEvidence({
      op: "selector_evidence",
      databasePath: ready.dbPath,
      entries: ready.manifest.entries.map((entry) => ({
        path: entry.path,
        blobSha256: entry.blobSha256,
        language: entry.language
      })),
      moduleIndex: serializeModuleIndex(modIndex),
      selectors,
      runtimeBuiltinCallNames: [...RUNTIME_BUILTIN_CALL_NAMES]
    });
    if (native) {
      return {
        importGraphs,
        selectorEvidence: native.selectorEvidence.map((item) => ({
          nodeId: item.nodeId,
          entrypointId: item.entrypointId,
          sourcePath: item.sourcePath,
          sourceSymbol: item.sourceSymbol,
          sinkId: item.sinkId,
          sinkPath: item.sinkPath,
          sinkSymbol: item.sinkSymbol,
          matched: item.matched,
          ambiguous: item.ambiguous,
          truncated: item.truncated,
          callSites: item.callSites.map((s) => ({ path: s.path, ...(s.line !== undefined ? { line: s.line } : {}) })),
          ...(item.referenceSites && item.referenceSites.length > 0
            ? { referenceSites: item.referenceSites.map((s) => ({ path: s.path, ...(s.line !== undefined ? { line: s.line } : {}) })) }
            : {})
        })),
        ...(importPopulation ? { importPopulation } : {})
      };
    }
  }

  const loaded = loadReadyWorktreeFacts(root, options.databasePath);
  if (!loaded) {
    return {
      importGraphs,
      selectorEvidence: [],
      ...(importPopulation ? { importPopulation } : {})
    };
  }
  const l2 = buildResolvedL2Graph(effectiveManifest, loaded.blobsByPath);

  const selectorEvidence: ArchitectureSelectorEvidenceV1[] = entrypointNodes.flatMap((entry) =>
    entry.entrypoints.flatMap((entrypoint) =>
      entrypoint.symbols.flatMap((source) =>
        source.sinks.map((sink) => {
          const entrypointDecls = l2.declarationsByPath.get(entrypoint.path) ?? [];
          const sources = entrypointDecls.filter((d) => d.name === source.name);
          const sinkDecls = (l2.declarationsByPath.get(sink.path) ?? []).filter(
            (d) => d.name === sink.symbol
          );
          const bodyIds = sources.flatMap((src) => [src.id, ...collectContainedDeclarationIds(entrypointDecls, src.declOrd)]);
          const exactEdges = bodyIds.flatMap((bodyId) =>
            (l2.outgoingSymbolEdges.get(bodyId) ?? []).flatMap((edge) => {
              const target = l2.declarationsById.get(edge.toId);
              return target && target.path === sink.path && target.name === sink.symbol
                ? [{ edge, target }]
                : [];
            })
          );
          const calls = exactEdges.filter(({ edge }) => edge.kind === "calls");
          const references = calls.length === 0 ? exactEdges.filter(({ edge }) => edge.kind === "references") : [];
          const sinkIdentities = new Set(calls.map(({ target }) => target.id));
          const ambiguous = sources.length > 1 || sinkDecls.length > 1 || sinkIdentities.size > 1;
          const toSites = (items: { edge: ResolvedSymbolEdgeV1 }[]) =>
            [...new Map(
              items.map(({ edge }) => [`${entrypoint.path}\0${edge.line}`, { path: entrypoint.path, line: edge.line }] as const)
            ).values()].sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));

          return {
            nodeId: entry.nodeId,
            entrypointId: entrypoint.id,
            sourcePath: entrypoint.path,
            sourceSymbol: source.name,
            sinkId: sink.id,
            sinkPath: sink.path,
            sinkSymbol: sink.symbol,
            matched: !ambiguous && sinkIdentities.size === 1,
            ambiguous,
            truncated: calls.length === 0 && bodyIds.some((id) => l2.unresolvedFieldCalls.get(id)?.has(sink.symbol)),
            callSites: toSites(calls),
            ...(references.length > 0 ? { referenceSites: toSites(references) } : {})
          };
        })
      )
    )
  );

  return {
    importGraphs,
    selectorEvidence,
    ...(importPopulation ? { importPopulation } : {})
  };
}

/**
 * Whether worktree bytes are the indexed blob. A clean tracked file is indexed from its Git blob, so
 * with `core.autocrlf` (the Windows default) its checkout differs from the blob only by CRLF line
 * endings; line numbers are the same, so that checkout still counts as the indexed content.
 */
export function worktreeBytesMatchBlob(bytes: Uint8Array, blobSha256: string): boolean {
  if (measureSourceBlob(bytes).blobSha256 === blobSha256) return true;
  if (!bytes.includes(0x0d)) return false;
  const normalized = new Uint8Array(bytes.length);
  let length = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a) continue;
    normalized[length++] = bytes[index]!;
  }
  return measureSourceBlob(normalized.subarray(0, length)).blobSha256 === blobSha256;
}
