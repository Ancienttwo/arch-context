import { resolveDeclaredSourceFootprints } from "@archcontext/core/architecture-domain";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH, docsAnchorsReportIssues, FailureError, okEnvelope, type Json, type JsonEnvelope } from "@archcontext/contracts";
import {
  checkProseAnchors,
  loadArchitectureFilesForLayout,
  loadArchitectureProjectionInstructionsEnabled,
  loadNativeModelFromArchContext,
  modelSelectorIds,
  resolveArchitectureDocumentationLayout,
  readRetiredHumanDocsManifest,
  type ArchitectureProjectionProfile,
  type NativeModel,
  type ProseAnchorCodeFacts,
  type ProseAnchorSymbols,
  type ProseAnchorTree
} from "@archcontext/core/projection-engine";
import { memoizedSourceDeclarations, openBuiltinSymbolReader, type BuiltinSymbolReader } from "@archcontext/local-runtime/builtin-code-facts";
import { findRepositoryRoot, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { committedArchitectureDocsProfile } from "./projection-service";
import { selectedProducerFailureEnvelope } from "./producer-failure";

/** Caller-owned discovery from this invocation only; never retained between reads. */
export interface DocsAnchorsReadInputs {
  readonly model: NativeModel;
  readonly files: readonly string[];
  readonly symbols?: ReturnType<typeof openBuiltinSymbolReader>;
}

/**
 * `archctx docs anchors` (#298): checks the citations in human-owned module document regions and
 * node prose. It runs in-process, before any runtime client exists: it starts no daemon, opens no
 * local store and writes no runtime state. Without `profile` it uses the committed manifest
 * profile, like the other `docs` commands. Findings are a signal; the envelope stays `ok`.
 */
export function runDocsAnchorsCommand(cwd: string, options: { profile?: ArchitectureProjectionProfile } = {}, inputs?: DocsAnchorsReadInputs): JsonEnvelope {
  let opened: ReturnType<typeof openBuiltinSymbolReader> | undefined;
  let primaryFailure: JsonEnvelope | undefined;
  try {
    let root: string;
    try { root = findRepositoryRoot(cwd); }
    catch { throw new FailureError("AC_REPO_NOT_FOUND", "git-worktree-required"); }
    const profile = options.profile ?? committedArchitectureDocsProfile(root);
    const includeInstructions = loadArchitectureProjectionInstructionsEnabled(root);
    const model = inputs?.model ?? loadNativeModelFromArchContext(root);
    const manifestPath = resolve(root, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH);
    const retired = existsSync(manifestPath) && readRetiredHumanDocsManifest(readFileSync(manifestPath, "utf8"));
    const layout = retired ? undefined : resolveArchitectureDocumentationLayout({ nodes: model.nodes, relations: model.relations, profile, includeInstructions });
    const documents = new Map(layout ? loadArchitectureFilesForLayout(root, layout).map((file) => [file.path, file.body]) : []);
    const files = inputs?.files ?? listGitVisibleFiles(root);
    const footprints = new Map(resolveDeclaredSourceFootprints(model, files).map((footprint) => [footprint.nodeId, footprint.files]));
    const contents = fileContentReader(root);
    const tree = gitVisibleTree(root, files, contents);
    opened = inputs?.symbols ?? (
      openBuiltinSymbolReader(root)
    );
    const codeFacts: ProseAnchorCodeFacts = opened.availability === "ready"
      ? { availability: "ready", symbols: proseAnchorSymbols(opened.reader, files, contents) }
      : { availability: "unavailable", reasonCode: opened.reasonCode };
    const report = checkProseAnchors({
      profile,
      selectorIds: modelSelectorIds(model),
      codeFacts,
      tree,
      nodes: model.nodes.map((node) => {
        const documentPath = layout?.entityPathByNodeId.get(node.id);
        const body = documentPath === undefined ? undefined : documents.get(documentPath);
        const responsibilities = Array.isArray(node.responsibilities)
          ? node.responsibilities.filter((entry): entry is string => typeof entry === "string")
          : undefined;
        return {
          nodeId: node.id,
          ...(typeof node.summary === "string" ? { summary: node.summary } : {}),
          ...(responsibilities ? { responsibilities } : {}),
          ...(footprints.has(node.id) ? { footprint: footprints.get(node.id)! } : {}),
          ...(documentPath !== undefined && body !== undefined ? { document: { path: documentPath, body } } : {})
        };
      })
    });
    const issues = docsAnchorsReportIssues(report);
    if (issues.length > 0) throw new Error(`docs-anchors-report-invalid: ${issues.join("; ")}`);
    return okEnvelope("docs.anchors", report as unknown as Json);
  } catch (error) {
    primaryFailure = selectedProducerFailureEnvelope("docs.anchors", error, "docs-anchors");
    return primaryFailure;
  } finally {
    try { if (opened?.availability === "ready") opened.reader.close(); }
    catch {
      // Cleanup must not erase a producer refusal or leak diagnostics after an otherwise valid read.
      if (!primaryFailure) return selectedProducerFailureEnvelope("docs.anchors", undefined, "docs-anchors");
    }
  }
}

/** File contents with CRLF normalized to LF, read once per path. */
function fileContentReader(root: string): (path: string) => string {
  const cache = new Map<string, string>();
  return (path) => {
    let content = cache.get(path);
    if (content === undefined) {
      content = readFileSync(resolve(root, path), "utf8").replace(/\r\n/g, "\n");
      cache.set(path, content);
    }
    return content;
  };
}

function gitVisibleTree(root: string, files: readonly string[], contents: (path: string) => string): ProseAnchorTree {
  const fileSet = new Set(files);
  const directories = new Set<string>();
  const topLevel = new Set<string>();
  const ignored = new Map<string, boolean>();
  for (const file of files) {
    const segments = file.split("/");
    topLevel.add(segments[0]!);
    for (let index = 1; index < segments.length; index += 1) directories.add(segments.slice(0, index).join("/"));
  }
  return {
    kind: (path) => fileSet.has(path) ? "file" : directories.has(path) ? "directory" : undefined,
    hasTopLevelEntry: (segment) => topLevel.has(segment),
    filesEndingWith: (suffix) => files.filter((file) => file === suffix || file.endsWith(`/${suffix}`)),
    lineCount: (path) => {
      const content = contents(path);
      if (content === "") return 0;
      return content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    },
    isIgnored: (path) => {
      let found = ignored.get(path);
      if (found === undefined) {
        // Exit status 0 means one of the paths is ignored; the trailing slash matches directory patterns.
        found = spawnSync("git", ["check-ignore", "--", path, `${path}/`], { cwd: root, stdio: "ignore" }).status === 0;
        ignored.set(path, found);
      }
      return found;
    }
  };
}

/**
 * Files never searched by `appearsInSource`: the model itself holds the node prose, so a cited name
 * always appears there.
 */
const SOURCE_SEARCH_EXCLUDED_PREFIXES = [".archcontext/"];

function proseAnchorSymbols(reader: BuiltinSymbolReader, files: readonly string[], contents: (path: string) => string): ProseAnchorSymbols {
  const sourceFiles = files.filter((file) => !SOURCE_SEARCH_EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix)) && reader.supportsPath(file));
  const appears = new Map<string, boolean>();
  const declarationsIn = memoizedSourceDeclarations(reader, contents);
  return {
    // A file the extractor cannot parse is unsupported, so its symbol checks are unchecked, not missing.
    supportsPath: (path) => declarationsIn(path) !== undefined,
    declarationsInFile: (path, name) => (declarationsIn(path) ?? []).filter((declaration) => declaration.name === name),
    declarationsNamed: (name) => reader.declarationsNamed(name),
    appearsInSource: (name) => {
      let found = appears.get(name);
      if (found === undefined) {
        const word = new RegExp(`(?<![A-Za-z0-9_$])${name.replace(/[$]/g, "\\$")}(?![A-Za-z0-9_$])`);
        found = sourceFiles.some((file) => word.test(contents(file)));
        appears.set(name, found);
      }
      return found;
    }
  };
}
