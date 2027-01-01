import { existsSync, lstatSync, readFileSync } from "node:fs";
import {
  ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH,
  architectureDocsProjectionManifestIssues,
  digestJson,
  okEnvelope,
  serializeArchitectureDocsProjectionManifest,
  type ArchitectureDocsProjectionManifestV5,
  type Json
} from "@archcontext/contracts";
import { computeWorktreeDigest } from "@archcontext/core/architecture-domain";
import { assertPathHasNoSymlinkSegments, type ChangeOperation } from "@archcontext/core/changeset-engine";
import { retireHumanProjectionBody } from "@archcontext/core/projection-engine";
import { decodeUtf8, listGitVisibleFiles, readGitBlobTree, readGitBlobs, readOnlyGit, resolveNativeGitSnapshot, type GitBlobTreeEntry } from "@archcontext/local-runtime/git-adapter";
import type { ProjectionServiceHost } from "./projection-agent-context";
import { publicFailureEnvelope } from "./public-operation-failure";
import type { RuntimeDocsProjectionInput } from "./runtime-types";

const path = ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH;
function readRegular(root: string, relative: string): Buffer | undefined {
  const absolute = assertPathHasNoSymlinkSegments(root, relative);
  if (!existsSync(absolute)) return undefined;
  const stat = lstatSync(absolute);
  // Git tracks executability, not other permission bits. Windows cannot observe a Git executable bit.
  if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o111) !== 0)) return undefined;
  return readFileSync(absolute);
}
/** Match the precise stage-0 blob/mode; missing, conflicted and sparse entries are not owned. */
function indexEntries(root: string): Map<string, string[]> {
  const raw = readOnlyGit(root, "ls-files", ["--cached", "--stage", "-t", "-z", "--"], { maxBytes: 256 * 1024 * 1024 });
  const byPath = new Map<string, string[]>();
  if (raw.length && raw[raw.length - 1] !== 0) throw new Error("incomplete Git index listing");
  for (const entry of decodeUtf8(raw).split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) throw new Error("invalid Git index entry");
    const path = entry.slice(tab + 1);
    const rows = byPath.get(path) ?? [];
    rows.push(entry.slice(0, tab));
    byPath.set(path, rows);
  }
  return byPath;
}
function exactIndexEntry(index: Map<string, string[]>, entry: GitBlobTreeEntry): boolean {
  const rows = index.get(entry.path);
  return entry.type === "blob" && entry.mode === "100644" && rows?.length === 1
    && rows[0] === `H ${entry.mode} ${entry.objectId} 0`;
}
function exactUtf8(bytes: Buffer): string | undefined {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
}

/** Retirement is one ordinary ChangeSet: exact preimages and the existing rollback journal. */
export async function retireHumanDocsProjection(root: string, input: RuntimeDocsProjectionInput, daemon: ProjectionServiceHost) {
  const requestId = "docs.retire";
  if (input.profile || input.acceptedChange || input.adoptionPlanId || input.includeInstructions !== undefined) {
    return publicFailureEnvelope(requestId, "AC_SCHEMA_INVALID", "projection-input-invalid");
  }
  const snapshot = resolveNativeGitSnapshot(root, "HEAD");
  const tree = new Map(readGitBlobTree(root, snapshot.treeOid, { sizes: false, trees: false }).map(entry => [entry.path, entry]));
  const index = indexEntries(root);
  const manifestEntry = tree.get(path);
  if (!manifestEntry || !exactIndexEntry(index, manifestEntry)) {
    return publicFailureEnvelope(requestId, "AC_PRECONDITION_FAILED", "projection-manifest-incompatible");
  }
  const committed = readGitBlobs(root, [manifestEntry])[0]!;
  const manifestBody = exactUtf8(committed);
  if (manifestBody === undefined || !readRegular(root, path)?.equals(committed)) {
    return publicFailureEnvelope(requestId, "AC_PRECONDITION_FAILED", "projection-manifest-incompatible");
  }
  const manifest = JSON.parse(manifestBody) as ArchitectureDocsProjectionManifestV5;
  if (architectureDocsProjectionManifestIssues(manifest).length) return publicFailureEnvelope(requestId, "AC_PRECONDITION_FAILED", "projection-manifest-incompatible");
  if (manifest.humanDocsRetired) return okEnvelope(requestId, { status: "noop", files: [] });
  const operations: NonNullable<ChangeOperation["projectionFiles"]> = [];
  const files: { path: string; action: string }[] = [];
  const retainedTargets: ArchitectureDocsProjectionManifestV5["targets"] = Object.create(null);
  for (const [targetId, row] of Object.entries(manifest.targets)) {
    if (row.type === "agent-context") { retainedTargets[targetId] = row; continue; }
    // Manifest rows cannot grant authority over source, ADRs, model, or other user paths.
    if (!row.path.startsWith("docs/architecture/") || row.path === path) {
      files.push({ path: row.path, action: "preserved" }); continue;
    }
    const entry = tree.get(row.path);
    let bytes: Buffer | undefined;
    try {
      if (entry && exactIndexEntry(index, entry)) bytes = readRegular(root, row.path);
    } catch { /* Symlinks, unsupported paths and other unowned objects are never touched. */ }
    if (!bytes || !entry || !bytes.equals(readGitBlobs(root, [entry])[0]!)) {
      files.push({ path: row.path, action: "preserved" }); continue;
    }
    const body = exactUtf8(bytes);
    if (body === undefined) { files.push({ path: row.path, action: "preserved" }); continue; }
    const retired = retireHumanProjectionBody(targetId, row, manifest.rendererVersion, body);
    const expectedHash = digestJson({ body });
    if (retired.action === "delete") operations.push({ path: row.path, expectedHash, delete: true });
    if (retired.action === "strip") operations.push({ path: row.path, expectedHash, body: retired.body! });
    files.push({ path: row.path, action: retired.action === "preserve" ? "preserved" : retired.action });
  }
  const retiredManifest = { ...manifest, humanDocsRetired: true as const, targets: retainedTargets };
  operations.push({ path, expectedHash: digestJson({ body: manifestBody }), body: serializeArchitectureDocsProjectionManifest(retiredManifest) });
  const worktreeDigest = computeWorktreeDigest(root, listGitVisibleFiles(root));
  const id = input.id ?? `changeset.retire-human-docs-${digestJson({ head: snapshot.commitSha, operations } as unknown as Json).slice(7, 23)}`;
  const summary = { schemaVersion: "archcontext.docs-retirement/v1", worktreeDigest, files, retainedContractTargetCount: Object.keys(retainedTargets).length };
  if (input.approved !== true) return okEnvelope(requestId, { ...summary, status: "planned" } as unknown as Json);
  if (input.expectedWorktreeDigest !== undefined && input.expectedWorktreeDigest !== worktreeDigest) {
    return publicFailureEnvelope(requestId, "AC_PRECONDITION_FAILED", "projection-manifest-incompatible");
  }
  const plan = await daemon.planUpdate(root, { id, reason: { taskSessionId: input.taskSessionId ?? "task_docs_retirement" }, operations: [{ op: "render_projection", expectedHash: "missing", projectionFiles: operations }] });
  if (!plan.ok) return plan;
  // Revalidate Git index/mode after async planning, immediately before the writer.
  // ChangeSet separately checks exact content preimages, HEAD, and worktree digest.
  const currentIndex = indexEntries(root);
  if (operations.some(operation => {
    const entry = tree.get(operation.path);
    try { return !entry || !exactIndexEntry(currentIndex, entry) || !readRegular(root, operation.path); }
    catch { return true; }
  })) return publicFailureEnvelope(requestId, "AC_PRECONDITION_FAILED", "projection-manifest-incompatible");
  const applied = await daemon.applyUpdate(root, { id, approved: true, expectedWorktreeDigest: worktreeDigest });
  if (!applied.ok) return applied;
  return okEnvelope(requestId, { ...summary, status: "applied", receipt: applied.data } as unknown as Json);
}
