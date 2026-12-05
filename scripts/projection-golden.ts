#!/usr/bin/env bun
/**
 * Behavior-pin harness for @archcontext/core/projection-engine.
 *
 * Capture from a base checkout and a candidate checkout against the same git ref, then compare:
 *   (base)      bun run pin:projection -- capture --input-ref <git-ref> --out /tmp/proj-base.json
 *   (candidate) bun run pin:projection -- capture --input-ref <git-ref> --out /tmp/proj-cand.json
 *   (compare)   bun run pin:projection -- compare /tmp/proj-base.json /tmp/proj-cand.json
 *
 * Direct invocation:
 *   bun scripts/projection-golden.ts capture --input-ref <git-ref> --out <file.json>
 *   bun scripts/projection-golden.ts compare <a.json> <b.json> [--limit <N>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH,
  digestJson,
  productVersionManifest,
  type Json
} from "@archcontext/contracts";
import {
  ARCHITECTURE_DOCS_LAYOUT_VERSION,
  ARCHITECTURE_DOCS_RENDERER_VERSION,
  REPO_HARNESS_PROJECTION_PROFILE,
  analyzeNativeDocument,
  architectureDocumentationProjectionProvenance,
  architectureDocumentationSourceDigest,
  architectureDocumentationSourceTreeDigest,
  architectureLayerGroups,
  architectureProjectionFilePreviews,
  architectureProjectionFreshnessWithoutBaseline,
  buildArchitectureDocumentationAdoptionPlan,
  checkProseAnchors,
  classifyArchitectureMajorChange,
  digestCapabilitySourceFootprints,
  exportDocumentationLikeC4Model,
  exportDocumentationStructurizrWorkspace,
  exportMermaidModel,
  exportRuntimeTopologyMermaid,
  humanOwnedMarkdownLines,
  loadArchitectureDocumentationInputs,
  loadArchitectureDocumentationProfile,
  loadCapabilitySourceFootprints,
  loadCapabilitySourceScaleSignals,
  loadNativeModelFromArchContext,
  modelSelectorIds,
  nativeNodeSource,
  projectHistoryMermaid,
  projectionOwnedPaths,
  readCommittedArchitectureDocsProjectionManifest,
  renderAgentContextProjection,
  renderArchitectureDocumentationProjection,
  renderArchitectureProjectionSlice,
  renderHistoryMarkdown,
  renderRuntimeTopologySummary,
  resolveArchitectureDocumentationLayout,
  runtimeTopologyView,
  scanDocumentRegions,
  type ArchitectureDocsLanguage,
  type ArchitectureDocumentationProjectionPlan,
  type ArchitectureProjectionProfile,
  type ArchitectureSelectorEvidenceV1,
  type CapabilityImportGraph,
  type ProseAnchorNodeInput,
  type ProseAnchorSymbols,
  type ProseAnchorTree
} from "@archcontext/core/projection-engine";
import { loadStateMachinesFromArchContext } from "@archcontext/core/state-machine-engine";
import { readArchitectureHistory } from "@archcontext/local-runtime/model-store-yaml";

const DEFAULT_MAX_DIFFS = 30;

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toStableJson(value: unknown, normalizeString: (text: string) => string): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return normalizeString(value);
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined || typeof item === "function" || typeof item === "symbol"
        ? null
        : toStableJson(item, normalizeString)
    );
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([key, entry]) => [normalizeString(String(key)), toStableJson(entry, normalizeString)] as const)
      .sort(([left], [right]) => codeUnitCompare(left, right));
    return Object.fromEntries(entries);
  }
  if (value instanceof Set) {
    return [...value]
      .map((item) => toStableJson(item, normalizeString))
      .sort((left, right) =>
        typeof left === "number" && typeof right === "number"
          ? left - right
          : codeUnitCompare(JSON.stringify(left), JSON.stringify(right))
      );
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort(codeUnitCompare)) {
      const field = (value as Record<string, unknown>)[key];
      if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
      out[key] = toStableJson(field, normalizeString);
    }
    return out;
  }
  return null;
}

function walkFiles(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort(codeUnitCompare);
}

function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function makePathNormalizer(replacements: ReadonlyArray<readonly [string, string]>): (text: string) => string {
  const entries = [...new Map(
    replacements
      .filter(([from]) => from.length > 0)
      .map(([from, to]) => [from, to] as const)
  ).entries()].sort(([left], [right]) => right.length - left.length || codeUnitCompare(left, right));

  return (text: string) => {
    let out = text;
    for (const [from, to] of entries) {
      if (out.includes(from)) out = out.replaceAll(from, to);
    }
    return out;
  };
}

function usage(message?: string): never {
  if (message) console.error(`Error: ${message}`);
  console.error([
    "Usage:",
    "  bun scripts/projection-golden.ts capture --input-ref <git-ref> --out <file.json>",
    "  bun scripts/projection-golden.ts compare <a.json> <b.json> [--limit <N>]"
  ].join("\n"));
  process.exit(1);
}

function parseCaptureArgs(args: string[]): { inputRef: string; outPath: string } {
  let inputRef: string | undefined;
  let outPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--input-ref") {
      inputRef = args[++index];
    } else if (token.startsWith("--input-ref=")) {
      inputRef = token.slice("--input-ref=".length);
    } else if (token === "--out") {
      outPath = args[++index];
    } else if (token.startsWith("--out=")) {
      outPath = token.slice("--out=".length);
    } else {
      usage(`unexpected argument: ${token}`);
    }
  }
  if (!inputRef) usage("capture requires --input-ref <git-ref>");
  if (!outPath) usage("capture requires --out <file.json>");
  return { inputRef, outPath };
}

function parseCompareArgs(args: string[]): { pathA: string; pathB: string; limit: number } {
  const positional: string[] = [];
  let limit = DEFAULT_MAX_DIFFS;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--limit") {
      const raw = args[++index];
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed) || parsed < 1) usage(`invalid --limit value: ${raw ?? ""}`);
      limit = parsed;
    } else if (token.startsWith("--limit=")) {
      const raw = token.slice("--limit=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) usage(`invalid --limit value: ${raw}`);
      limit = parsed;
    } else if (token.startsWith("-")) {
      usage(`unexpected flag: ${token}`);
    } else {
      positional.push(token);
    }
  }
  if (positional.length !== 2) usage("compare requires <a.json> <b.json>");
  return { pathA: positional[0]!, pathB: positional[1]!, limit };
}

function collectDiffPaths(left: unknown, right: unknown, prefix: string, out: string[]): void {
  if (Object.is(left, right)) return;
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(codeUnitCompare);
    for (const key of keys) {
      const next = prefix === "" ? key : prefix.includes(" -> ") ? `${prefix}.${key}` : `${prefix} -> ${key}`;
      if (!Object.hasOwn(left, key)) out.push(`${next} (missing in a)`);
      else if (!Object.hasOwn(right, key)) out.push(`${next} (missing in b)`);
      else collectDiffPaths(left[key], right[key], next, out);
    }
    return;
  }
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    out.push(prefix || "<root>");
  }
}

function runCompare(pathA: string, pathB: string, limit: number): void {
  const rawA = readFileSync(resolve(pathA), "utf8");
  const rawB = readFileSync(resolve(pathB), "utf8");
  if (rawA === rawB) {
    const parsed = JSON.parse(rawA);
    const keyCount = isPlainObject(parsed) ? Object.keys(parsed).length : 0;
    console.log(`IDENTICAL (${keyCount} top-level keys, ${Buffer.byteLength(rawA, "utf8")} bytes)`);
    return;
  }
  const parsedA: unknown = JSON.parse(rawA);
  const parsedB: unknown = JSON.parse(rawB);
  const diffs: string[] = [];
  collectDiffPaths(parsedA, parsedB, "", diffs);
  if (diffs.length === 0) diffs.push("<formatting differs; parsed JSON is equal>");
  const shown = diffs.slice(0, limit);
  console.error(`DIFF: ${diffs.length} differing key(s) (showing first ${shown.length}):`);
  for (const item of shown) console.error(`- ${item}`);
  if (diffs.length > shown.length) console.error(`... and ${diffs.length - shown.length} more`);
  process.exit(1);
}

function runCapture(inputRef: string, outPath: string): void {
  const cwd = process.cwd();
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  const commitSha = execFileSync("git", ["rev-parse", "--verify", `${inputRef}^{commit}`], { cwd: repoRoot, encoding: "utf8" }).trim();

  const tempContainer = mkdtempSync(join(tmpdir(), "archctx-projection-golden-"));
  const archivePath = join(tempContainer, "archive.tar");
  const archiveRoot = join(tempContainer, "tree");

  try {
    mkdirSync(archiveRoot, { recursive: true });
    execFileSync("git", ["archive", "--format=tar", `--output=${archivePath}`, commitSha], { cwd: repoRoot });
    execFileSync("tar", ["-xf", archivePath, "-C", archiveRoot]);

    const results: Record<string, unknown> = {};
    const record = <T>(name: string, fn: () => T): T | undefined => {
      try {
        const value = fn();
        results[name] = { ok: value };
        return value;
      } catch (error) {
        const err = error as Error & { code?: unknown; reasonCode?: unknown };
        results[name] = {
          error: {
            name: err?.constructor?.name,
            message: err?.message ?? String(error),
            ...(err?.code !== undefined ? { code: err.code } : {}),
            ...(err?.reasonCode !== undefined ? { reasonCode: err.reasonCode } : {})
          }
        };
        return undefined;
      }
    };

    const sourceFiles = walkFiles(archiveRoot);
    const model = loadNativeModelFromArchContext(archiveRoot);
    const stateMachines = loadStateMachinesFromArchContext(archiveRoot, model.nodes);
    // Read complete git history at commitSha so history.md windows match production renders.
    const history = readArchitectureHistory(repoRoot, { ref: commitSha, limit: Number.MAX_SAFE_INTEGER });
    const profile = loadArchitectureDocumentationProfile(archiveRoot);
    const inputs = loadArchitectureDocumentationInputs(archiveRoot, profile, { model });
    const scale = loadCapabilitySourceScaleSignals(archiveRoot, model, sourceFiles);
    const footprints = loadCapabilitySourceFootprints(archiveRoot, model, sourceFiles);
    const sourceDigest = architectureDocumentationSourceTreeDigest(archiveRoot, model, sourceFiles);
    const codeGraph = productVersionManifest().runtime.codeGraph;
    const provenance = architectureDocumentationProjectionProvenance({
      sourceTreeDigest: sourceDigest,
      modelDigest: digestJson(model as unknown as Json),
      rendererVersion: ARCHITECTURE_DOCS_RENDERER_VERSION,
      layoutVersion: ARCHITECTURE_DOCS_LAYOUT_VERSION,
      generatedFrom: {
        codeGraphPackage: codeGraph.packageName,
        codeGraphVersion: codeGraph.requiredVersion
      }
    });

    const evidenceFor = (matched: (index: number) => boolean): ArchitectureSelectorEvidenceV1[] => {
      const out: ArchitectureSelectorEvidenceV1[] = [];
      let index = 0;
      for (const node of model.nodes) {
        for (const entrypoint of nativeNodeSource(node)?.entrypoints ?? []) {
          for (const symbol of entrypoint.symbols ?? []) {
            for (const sink of symbol.sinks ?? []) {
              const ok = matched(index++);
              out.push({
                nodeId: node.id,
                entrypointId: entrypoint.id,
                sourcePath: entrypoint.path,
                sourceSymbol: symbol.name,
                sinkId: sink.id,
                sinkPath: sink.path,
                sinkSymbol: sink.symbol,
                matched: ok,
                truncated: false,
                callSites: ok ? [{ path: entrypoint.path, line: 10 + index }] : []
              });
            }
          }
        }
      }
      return out;
    };

    const importGraphs: CapabilityImportGraph[] = footprints.slice(0, 12).map((footprint) => {
      const files = [...footprint.files].slice(0, 6).sort(codeUnitCompare);
      return {
        nodeId: footprint.nodeId,
        files,
        edges: files.slice(1).map((to, index) => ({ from: files[index]!, to })),
        truncated: false
      };
    });

    type RenderVariant = {
      selectorEvidence: ArchitectureSelectorEvidenceV1[];
      existingFiles: typeof inputs.existingFiles;
      architectureHistory?: typeof history;
      docsLanguage?: ArchitectureDocsLanguage;
      profile?: ArchitectureProjectionProfile;
      isolateBlockedCapabilities?: boolean;
      includeInstructions?: boolean;
    };

    const variants: Record<string, RenderVariant> = {
      fresh_allProven: { selectorEvidence: evidenceFor(() => true), existingFiles: [], architectureHistory: history },
      fresh_noEvidence: { selectorEvidence: [], existingFiles: [], architectureHistory: history },
      fresh_mixed_lang: {
        selectorEvidence: evidenceFor((index) => index % 3 !== 0),
        existingFiles: [],
        architectureHistory: history,
        docsLanguage: "zh-Hans"
      },
      committed_allProven: { selectorEvidence: evidenceFor(() => true), existingFiles: inputs.existingFiles },
      committed_history: { selectorEvidence: evidenceFor(() => true), existingFiles: inputs.existingFiles, architectureHistory: history },
      committed_isolate: {
        selectorEvidence: evidenceFor((index) => index % 2 === 0),
        existingFiles: inputs.existingFiles,
        isolateBlockedCapabilities: true
      },
      committed_noInstructions: {
        selectorEvidence: evidenceFor(() => true),
        existingFiles: inputs.existingFiles,
        includeInstructions: false
      },
      default_profile: {
        selectorEvidence: evidenceFor(() => true),
        existingFiles: [],
        profile: "default",
        architectureHistory: history
      }
    };

    const plans: Record<string, ArchitectureDocumentationProjectionPlan | undefined> = {};
    for (const [name, variant] of Object.entries(variants)) {
      plans[name] = record(`render.${name}`, () =>
        renderArchitectureDocumentationProjection({
          model,
          stateMachines,
          profile,
          sourceDigest,
          provenance,
          sourceScaleSignals: scale,
          importGraphs,
          decisions: inputs.decisions,
          docsLanguage: inputs.docsLanguage,
          ...variant
        })
      );
    }

    record("inputs", () => ({
      profile,
      decisions: inputs.decisions,
      language: inputs.docsLanguage,
      existing: inputs.existingFiles
    }));
    record("scale", () => scale);
    record("footprints", () => footprints);
    record("footprintDigests", () => digestCapabilitySourceFootprints(archiveRoot, model, footprints));
    record("sourceDigest", () => sourceDigest);
    record("docSourceDigest", () => architectureDocumentationSourceDigest({ model, profile, decisions: inputs.decisions }));
    record("ownedPaths", () => projectionOwnedPaths(model));
    record("mermaid", () => exportMermaidModel(model));
    record("likec4", () => exportDocumentationLikeC4Model(model));
    record("structurizr", () => exportDocumentationStructurizrWorkspace(model));
    record("layerGroups", () => architectureLayerGroups(model));
    record("runtimeTopologyView", () => runtimeTopologyView(model));
    record("runtimeTopologyMermaid", () => exportRuntimeTopologyMermaid(model));
    record("runtimeTopologySummary", () => renderRuntimeTopologySummary(model, "docs/architecture/runtime-topology.md"));
    record("agentContext", () => renderAgentContextProjection({ model, existingFiles: inputs.existingFiles }));
    record("historyMarkdown", () => renderHistoryMarkdown(history));
    record("historyMermaid", () => projectHistoryMermaid(history));
    for (const profileName of ["default", REPO_HARNESS_PROJECTION_PROFILE] as const) {
      record(`layout.${profileName}`, () =>
        resolveArchitectureDocumentationLayout({ nodes: model.nodes, relations: model.relations, profile: profileName })
      );
    }

    const plan = plans.committed_allProven ?? plans.committed_history ?? plans.fresh_allProven;
    if (plan) {
      record("adoption", () =>
        buildArchitectureDocumentationAdoptionPlan({
          profile: REPO_HARNESS_PROJECTION_PROFILE,
          expectedWorktreeDigest: sourceDigest,
          candidates: plan.files
            .filter((file) => file.path.endsWith(".md"))
            .map((file) => ({
              path: file.path,
              existingBody: `# Preface\n\nHuman text.\n\n${file.body}\n## Tail\n`,
              renderedBody: file.body,
              target: file.target
            }))
        })
      );
      record("adoption.raw", () =>
        buildArchitectureDocumentationAdoptionPlan({
          profile: REPO_HARNESS_PROJECTION_PROFILE,
          expectedWorktreeDigest: sourceDigest,
          candidates: plan.files.slice(0, 30).map((file) => ({
            path: file.path,
            existingBody: inputs.existingFiles.find((existing) => existing.path === file.path)?.body ?? "plain\n",
            renderedBody: file.body,
            target: file.target
          }))
        })
      );

      const fileSet = new Set(sourceFiles);
      const dirSet = new Set(
        sourceFiles.flatMap((file) =>
          file
            .split("/")
            .slice(0, -1)
            .map((_, index, parts) => parts.slice(0, index + 1).join("/"))
        )
      );
      const tree: ProseAnchorTree = {
        kind: (path) => (fileSet.has(path) ? "file" : dirSet.has(path.replace(/\/$/, "")) ? "directory" : undefined),
        hasTopLevelEntry: (segment) => fileSet.has(segment) || dirSet.has(segment),
        filesEndingWith: (suffix) => sourceFiles.filter((file) => file === suffix || file.endsWith(`/${suffix}`)),
        lineCount: (path) => (fileSet.has(path) ? readFileSync(join(archiveRoot, path), "utf8").split("\n").length : 0),
        isIgnored: (path) => path.startsWith("node_modules") || path.startsWith("_ops")
      };
      const symbols: ProseAnchorSymbols = {
        supportsPath: (path) => /\.(ts|mjs|js)$/.test(path),
        declarationsInFile: (path, name) => {
          if (!fileSet.has(path)) return [];
          const lines = readFileSync(join(archiveRoot, path), "utf8").split("\n");
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const pattern = new RegExp(`(function|const|class|interface|type) ${escaped}\\b`);
          const at = lines.findIndex((line) => pattern.test(line));
          return at < 0 ? [] : [{ qualifiedName: name, startLine: at + 1, endLine: at + 3 }];
        },
        declarationsNamed: (name) => (name.length % 2 === 0 ? [{ qualifiedName: name, startLine: 1, endLine: 2 }] : []),
        appearsInSource: (name) => name.length % 3 !== 0
      };
      const selectorIds = modelSelectorIds(model);
      const proseNodes: ProseAnchorNodeInput[] = model.nodes.map((node) => {
        const file = plan.files.find((entry) => entry.target.scope.kind === "entity" && entry.target.scope.id === node.id && entry.path.endsWith(".md"));
        const existing = file ? inputs.existingFiles.find((entry) => entry.path === file.path) : undefined;
        const responsibilities = Array.isArray(node.responsibilities)
          ? node.responsibilities.filter((item): item is string => typeof item === "string")
          : undefined;
        return {
          nodeId: node.id,
          summary: node.summary,
          responsibilities,
          footprint: nativeNodeSource(node)?.include,
          document: existing ? { path: existing.path, body: existing.body } : undefined
        };
      });
      record("proseAnchors.ready", () =>
        checkProseAnchors({
          profile,
          selectorIds,
          nodes: proseNodes,
          tree,
          codeGraph: { availability: "ready", symbols }
        })
      );
      record("proseAnchors.unavailable", () =>
        checkProseAnchors({
          profile,
          selectorIds,
          nodes: proseNodes,
          tree,
          codeGraph: { availability: "unavailable", reasonCode: "index-missing" }
        })
      );

      const trimmed = { ...model, nodes: model.nodes.slice(0, -3), relations: model.relations.slice(1) };
      record("slice.changed", () =>
        renderArchitectureProjectionSlice({
          before: { model, profile },
          after: { model: trimmed, profile },
          changedPaths: sourceFiles.filter((file) => file.startsWith("packages/core/p"))
        })
      );
      record("slice.same", () =>
        renderArchitectureProjectionSlice({
          before: { model, profile },
          after: { model, profile },
          changedPaths: ["packages/core/projection-engine/src/index.ts"]
        })
      );
      record("majorChange", () => classifyArchitectureMajorChange({ base: undefined, resulting: plan.semanticState }));
      record("previews", () =>
        architectureProjectionFilePreviews(
          plan.files.slice(0, 20).map((file) => {
            const existing = inputs.existingFiles.find((entry) => entry.path === file.path);
            return existing !== undefined
              ? { path: file.path, action: "update" as const, before: existing.body, after: file.body }
              : { path: file.path, action: "create" as const, after: file.body };
          })
        )
      );
      record("regions", () => plan.files.map((file) => [file.path, scanDocumentRegions(file.body)]));
      record("analyze", () =>
        plan.files
          .filter((file) => file.path.endsWith(".md"))
          .map((file) => [file.path, analyzeNativeDocument(file.body, file.path, file.target.targetId)])
      );
      record("humanLines", () => inputs.existingFiles.map((file) => [file.path, humanOwnedMarkdownLines(file.body)]));
    }

    const manifestBody =
      inputs.existingFiles.find((file) => file.path === ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH)?.body ??
      (existsSync(resolve(archiveRoot, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH))
        ? readFileSync(resolve(archiveRoot, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH), "utf8")
        : undefined);
    record("manifest.parse", () =>
      manifestBody !== undefined ? readCommittedArchitectureDocsProjectionManifest(manifestBody) : undefined
    );
    record("freshness.noBaseline", () => architectureProjectionFreshnessWithoutBaseline(manifestBody));

    const normalizePath = makePathNormalizer([
      [archiveRoot, "<ARCHIVE_ROOT>"],
      [tryRealpath(archiveRoot), "<ARCHIVE_ROOT>"],
      [tempContainer, "<TEMP_DIR>"],
      [tryRealpath(tempContainer), "<TEMP_DIR>"],
      [repoRoot, "<REPO_ROOT>"],
      [tryRealpath(repoRoot), "<REPO_ROOT>"]
    ]);

    const stable = toStableJson(results, normalizePath) as Record<string, unknown>;
    const resolvedOut = resolve(outPath);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    const serialized = `${JSON.stringify(stable, null, 2)}\n`;
    writeFileSync(resolvedOut, serialized, "utf8");

    const keys = Object.keys(stable);
    const errors = keys.filter((key) => isPlainObject(stable[key]) && Object.hasOwn(stable[key] as Record<string, unknown>, "error"));
    console.log(
      `Captured ${keys.length} top-level keys (${errors.length} recorded errors, ${Buffer.byteLength(serialized, "utf8")} bytes) for ${inputRef} (${commitSha.slice(0, 12)}) -> ${outPath}`
    );
    for (const key of errors) {
      const err = (stable[key] as { error: { message?: string } }).error;
      console.log(`  recorded error ${key}: ${(err.message ?? "").slice(0, 100)}`);
    }
  } finally {
    rmSync(tempContainer, { recursive: true, force: true });
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "capture") {
  const { inputRef, outPath } = parseCaptureArgs(rest);
  runCapture(inputRef, outPath);
} else if (mode === "compare") {
  const { pathA, pathB, limit } = parseCompareArgs(rest);
  runCompare(pathA, pathB, limit);
} else {
  usage(mode ? `unknown mode: ${mode}` : "missing mode (capture | compare)");
}
