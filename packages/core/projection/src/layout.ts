import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { FailureError } from "@archcontext/contracts";
import { ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_SCHEMA_VERSION, architectureDocsProjectionManifestIssues, architectureDocsProjectionManifestSchemaVersion, isSupersededArchitectureDocsProjectionManifestSchemaVersion, digestJson, isRepoRelativePosixPath, type ArchitectureHistoryReadReason, isRuntimeTopologyNodeKind, stableId, type ArchitectureDocsProjectionManifestV5, type Json, type ProjectionTargetV1 } from "@archcontext/contracts";
import { ARCHITECTURE_HISTORY_PATH } from "./architecture-history";
export { sourceIncludeAnchors as repoHarnessIncludeAnchors } from "@archcontext/core/architecture-domain";

export const REPO_HARNESS_PROJECTION_PROFILE = "repo-harness/v1" as const;
export const ARCHITECTURE_DOCS_LAYOUT_VERSION = "archcontext.docs-layout/v1" as const;
export type ArchitectureProjectionProfile = "default" | typeof REPO_HARNESS_PROJECTION_PROFILE;

export interface ProjectionLayoutNode extends Record<string, Json | undefined> {
  id: string;
  kind: string;
  name: string;
  source?: Json;
  extensions?: Record<string, Json>;
}

export interface ProjectionLayoutRelation extends Record<string, Json> {
  id: string;
}

export interface RepoHarnessNodeProfileV1 {
  schemaVersion: "archcontext.repo-harness-node-profile/v1";
  nodeId: string;
  domain: string;
  name: string;
  modulePath: string;
  contractFiles: { agents: string; claude: string };
  projectionOwnedPaths: string[];
}

export interface ProjectionLayoutTargetDraft {
  targetId: string;
  type: ProjectionTargetV1["type"];
  scope: ProjectionTargetV1["scope"];
  path: string;
  ownership: ProjectionTargetV1["ownership"];
  format: ProjectionTargetV1["format"];
}

export interface ArchitectureDocumentationLayout {
  profile: ArchitectureProjectionProfile;
  targets: ProjectionLayoutTargetDraft[];
  expectedPaths: string[];
  /** Paths a former profile rendered that this one does not; an intact committed file there is removed on apply. */
  retiredTargetPaths: string[];
  orphanRoots: string[];
  entityPathByNodeId: ReadonlyMap<string, string>;
}

/**
 * The changelog the `default` layout rendered before 0.14.0 (ADR-0057). Its only intended source was
 * the ledger, which is not Git-visible, so the target is gone and only the re-baseline of a
 * superseded manifest reads a file left at this path.
 */
export const RETIRED_ARCHITECTURE_CHANGELOG = {
  targetId: "projection_target.architecture.changelog",
  path: "docs/architecture/changelog.md",
  /** The region body every earlier render wrote: no production caller ever passed it a timeline. */
  placeholderBody: "# Architecture Changelog\n\n- No accepted architecture ledger events selected for this projection.\n"
} as const;

const FIXED_TARGETS: ProjectionLayoutTargetDraft[] = [
  layoutTarget("projection_target.architecture.index", "architecture-index", { kind: "repository" }, "docs/architecture/index.md", "mixed", "markdown"),
  layoutTarget("projection_target.decision.index", "decision-index", { kind: "decision" }, "docs/architecture/decisions/index.md", "mixed", "markdown"),
  layoutTarget("projection_target.diagram.mermaid", "diagram-mermaid", { kind: "diagram", id: "architecture" }, "docs/architecture/diagrams/architecture.mmd", "generated", "mermaid"),
  layoutTarget("projection_target.diagram.structurizr", "diagram-structurizr", { kind: "diagram", id: "architecture" }, "docs/architecture/diagrams/architecture.structurizr.json", "generated", "structurizr-json"),
  layoutTarget("projection_target.diagram.likec4", "diagram-likec4", { kind: "diagram", id: "architecture" }, "docs/architecture/diagrams/architecture.likec4", "generated", "likec4")
];

/**
 * `history.md` (ADR-0056 §8): rendered from the Git history of the model, not from the model, so
 * only a render that is given that history writes it; every other render carries its committed
 * row and bytes forward.
 */
export const ARCHITECTURE_HISTORY_TARGET: ProjectionLayoutTargetDraft = layoutTarget("projection_target.architecture.history", "architecture-history", { kind: "repository" }, ARCHITECTURE_HISTORY_PATH, "generated", "markdown");

/**
 * The runtime topology view (ADR-0049). Whole-model, generated targets that the layout includes only
 * when the model has a `process`, `namespace` or `mount` node, so every other model keeps its
 * target set, manifest and index byte-identical.
 */
export const RUNTIME_TOPOLOGY_DIAGRAM_PATH = "docs/architecture/diagrams/runtime-topology.mmd";
export const RUNTIME_TOPOLOGY_SUMMARY_PATH = "docs/architecture/runtime-topology.md";
/** The scope id of both topology targets. It has no `.`, so it never equals a node id. */
export const RUNTIME_TOPOLOGY_SCOPE_ID = "runtime-topology";
const RUNTIME_TOPOLOGY_TARGETS: ProjectionLayoutTargetDraft[] = [
  layoutTarget("projection_target.diagram.runtime-topology", "diagram-runtime-topology", { kind: "diagram", id: RUNTIME_TOPOLOGY_SCOPE_ID }, RUNTIME_TOPOLOGY_DIAGRAM_PATH, "generated", "mermaid"),
  layoutTarget("projection_target.runtime-topology.summary", "runtime-topology-summary", { kind: "diagram", id: RUNTIME_TOPOLOGY_SCOPE_ID }, RUNTIME_TOPOLOGY_SUMMARY_PATH, "generated", "markdown")
];

/** Whether the model has runtime topology data, which is what adds the topology targets to a layout. */
export function hasRuntimeTopologyNodes(nodes: readonly { kind: string }[]): boolean {
  return nodes.some((node) => isRuntimeTopologyNodeKind(node.kind));
}

export function parseRepoHarnessNodeProfile(node: ProjectionLayoutNode): RepoHarnessNodeProfileV1 {
  const match = /^capability\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(node.id);
  if (!match || node.kind !== "capability") {
    throw new FailureError("AC_SCHEMA_INVALID", "repo-harness-profile-node-identity-invalid", { nodeId: node.id, field: !match ? "id" : "kind" });
  }
  const extensions = record(node.extensions);
  const contractFiles = record(extensions.contractFiles);
  const agents = requiredPath(contractFiles.agents, "extensions.contractFiles.agents", node.id);
  const claude = requiredPath(contractFiles.claude, "extensions.contractFiles.claude", node.id);
  if (!agents.endsWith("AGENTS.md") || (agents !== "AGENTS.md" && !agents.endsWith("/AGENTS.md"))) {
    throw new FailureError("AC_SCHEMA_INVALID", "repo-harness-profile-contract-file-invalid", { nodeId: node.id, field: "extensions.contractFiles.agents" });
  }
  if (!claude.endsWith("CLAUDE.md") || (claude !== "CLAUDE.md" && !claude.endsWith("/CLAUDE.md"))) {
    throw new FailureError("AC_SCHEMA_INVALID", "repo-harness-profile-contract-file-invalid", { nodeId: node.id, field: "extensions.contractFiles.claude" });
  }
  const modulePath = requiredPath(`docs/architecture/modules/${match[1]}/${match[2]}.md`, "modulePath", node.id);
  return {
    schemaVersion: "archcontext.repo-harness-node-profile/v1",
    nodeId: node.id,
    domain: match[1],
    name: match[2],
    modulePath,
    contractFiles: { agents, claude },
    projectionOwnedPaths: [agents, claude, modulePath].sort()
  };
}

/**
 * The nodes that get an entity-summary target under `profile`. The layout and the source-footprint
 * freshness check both read this one predicate, so freshness never probes a node that has no document.
 */
export function entitySummaryTargetNodes<T extends { kind: string }>(nodes: readonly T[], profile: ArchitectureProjectionProfile): T[] {
  // The repo-harness profile owns one nested document per capability. Child semantic
  // nodes and relations are inputs to the capability's P1/P2 compiler, not additional
  // documentation targets; attempting to parse them as capability identities both
  // rejects valid semantic models and creates an unintended second document set.
  //
  // Runtime topology nodes (process, namespace, mount) get no document of their own: the runtime
  // topology summary covers them (ADR-0049).
  return profile === REPO_HARNESS_PROJECTION_PROFILE
    ? nodes.filter((node) => node.kind === "capability")
    : nodes.filter((node) => !isRuntimeTopologyNodeKind(node.kind));
}

export function resolveArchitectureDocumentationLayout(input: {
  nodes: ProjectionLayoutNode[];
  relations: ProjectionLayoutRelation[];
  profile?: ArchitectureProjectionProfile;
  includeInstructions?: boolean;
}): ArchitectureDocumentationLayout {
  const profile = input.profile ?? "default";
  const includeInstructions = input.includeInstructions ?? true;
  const targetNodes = entitySummaryTargetNodes(input.nodes, profile);
  const entityTargets = targetNodes.map((node) => {
    const path = profile === REPO_HARNESS_PROJECTION_PROFILE
      ? parseRepoHarnessNodeProfile(node).modulePath
      : requiredPath(`docs/architecture/modules/${pathSegment(node.id)}.md`, `${node.id}.modulePath`);
    return layoutTarget(
      `projection_target.entity.${stableId(node.id)}`,
      "entity-summary",
      { kind: "entity", id: node.id, entityKind: node.kind },
      path,
      "mixed",
      "markdown"
    );
  });
  const relationTargets = (profile === REPO_HARNESS_PROJECTION_PROFILE ? [] : input.relations).map((relation) => layoutTarget(
    `projection_target.relation.${stableId(relation.id)}`,
    "relation-summary",
    { kind: "relation", id: relation.id },
    `docs/architecture/relations/${pathSegment(relation.id)}.md`,
    "mixed",
    "markdown"
  ));
  const topologyTargets = hasRuntimeTopologyNodes(input.nodes) ? RUNTIME_TOPOLOGY_TARGETS : [];
  // repo-harness/v1 requires `contractFiles` on every capability, so each contract file it
  // designates outside the repository root is a row the projection writes (ADR-0056 §9), unless
  // host-ownership isolation disables instruction-file projection (`includeInstructions: false`, #642).
  // The default profile keeps `archctx agent-context` as their writer.
  const agentContextTargets = profile === REPO_HARNESS_PROJECTION_PROFILE && includeInstructions ? agentContextLayoutTargets(targetNodes) : [];
  // repo-harness/v1 publishes one projection per fact class (repo-harness#1222 D9): the capability
  // documents, the runtime topology pair (its only projection, ADR-0049 §4), the architecture
  // history, and the manifest. The
  // default profile keeps the other whole-model views. The retired paths stay listed so an apply can
  // remove the intact global files an earlier repo-harness/v1 manifest recorded.
  const targets = (profile === REPO_HARNESS_PROJECTION_PROFILE
    ? [...entityTargets, ...topologyTargets, ARCHITECTURE_HISTORY_TARGET, ...agentContextTargets]
    : [FIXED_TARGETS[0]!, ...entityTargets, ...relationTargets, ...FIXED_TARGETS.slice(1), ...topologyTargets])
    .map((target) => ({ ...target, path: requiredPath(target.path, target.targetId) }));
  assertUniqueTargets(targets);
  return {
    profile,
    targets,
    expectedPaths: [...new Set([...targets.map((target) => target.path), "docs/architecture/.projection-manifest.json"])].sort(),
    retiredTargetPaths: profile === REPO_HARNESS_PROJECTION_PROFILE
      ? [...FIXED_TARGETS.map((target) => target.path), RETIRED_ARCHITECTURE_CHANGELOG.path]
      : [RETIRED_ARCHITECTURE_CHANGELOG.path],
    orphanRoots: ["docs/architecture/modules", "docs/architecture/relations"],
    entityPathByNodeId: new Map(entityTargets.map((target, index) => [targetNodes[index]!.id, target.path]))
  };
}

/** The target id of one contract file of one node; the agent-context renderer gives its targets the same id. */
export function agentContextTargetId(path: string, nodeId: string): string {
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  const slug = fileName === "AGENTS.md" ? "agents" : fileName === "CLAUDE.md" ? "claude" : undefined;
  if (slug === undefined) throw new Error(`agent-context-unknown-target-file: ${path}`);
  return `projection_target.agent-context.${slug}.${stableId(nodeId)}`;
}

function agentContextLayoutTargets(capabilities: readonly ProjectionLayoutNode[]): ProjectionLayoutTargetDraft[] {
  const kindById = new Map(capabilities.map((node) => [node.id, node.kind]));
  return agentContextTargetPaths([...capabilities], REPO_HARNESS_PROJECTION_PROFILE).map(({ nodeId, path }) => layoutTarget(
    agentContextTargetId(path, nodeId),
    "agent-context",
    { kind: "entity", id: nodeId, entityKind: kindById.get(nodeId)! },
    path,
    "mixed",
    "markdown"
  ));
}

/**
 * The contract files that carry each capability's agent-context region. Under `repo-harness/v1` a
 * repository-root `AGENTS.md` or `CLAUDE.md` carries none: every session loads it, so it stays
 * human routing text, though `contractFiles` still names it (ADR-0056 §9, #580). The `default`
 * derivation keeps the root, where `archctx agent-context` writes an existing root contract.
 */
export function agentContextTargetPaths(nodes: ProjectionLayoutNode[], profile: ArchitectureProjectionProfile): { nodeId: string; path: string }[] {
  const targets: { nodeId: string; path: string }[] = [];
  for (const node of [...nodes].sort((left, right) => left.id.localeCompare(right.id))) {
    if (node.kind !== "capability") continue;
    const extensions = record(node.extensions);
    if ("contractFiles" in extensions) {
      const { contractFiles } = parseRepoHarnessNodeProfile(node);
      for (const path of [contractFiles.agents, contractFiles.claude]) {
        if (profile === REPO_HARNESS_PROJECTION_PROFILE && (path === "AGENTS.md" || path === "CLAUDE.md")) continue;
        targets.push({ nodeId: node.id, path });
      }
      continue;
    }
    const include = projectionNodeSource(node)?.include?.[0];
    if (!include) continue;
    const directory = primarySourceDirectory(include);
    if (directory === ".") throw new Error(`agent-context-primary-source-dir-is-repository-root: ${node.id}`);
    targets.push(
      { nodeId: node.id, path: `${directory}/AGENTS.md` },
      { nodeId: node.id, path: `${directory}/CLAUDE.md` }
    );
  }
  return targets.sort((left, right) => left.path.localeCompare(right.path) || left.nodeId.localeCompare(right.nodeId));
}

export function contractFilesForNode(node: ProjectionLayoutNode): string[] {
  const extensions = record(node.extensions);
  if ("contractFiles" in extensions) {
    const profile = parseRepoHarnessNodeProfile(node);
    return [profile.contractFiles.agents, profile.contractFiles.claude];
  }
  const localContracts = extensions.localContracts;
  return Array.isArray(localContracts)
    ? localContracts.filter((value): value is string => typeof value === "string" && value.trim() !== "")
    : [];
}

export function loadArchitectureFilesForLayout(
  root: string,
  layout: ArchitectureDocumentationLayout,
  options: { rebaselineSupersededManifest?: boolean } = {}
): ProjectionOwnedFile[] {
  const paths = new Set<string>();
  for (const path of layout.expectedPaths) {
    const absolute = resolveSafeRegularPath(root, path, false);
    if (absolute) paths.add(path);
  }
  for (const orphanRoot of layout.orphanRoots) {
    for (const path of recursiveMarkdownPaths(root, orphanRoot)) paths.add(path);
  }
  // A whole-file output carries no marker to scan for, so the committed manifest is what names the
  // generated files a projection wrote. A mixed output does carry a marker, but its committed row is
  // what proves the projection owned the path; a path this layout retired is read back for the same
  // reason. One the current layout no longer renders is an orphan.
  if (paths.has(ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH)) {
    const manifest = readProjectionOwnedFile(resolve(root, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH), ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH);
    const retired = new Set(layout.retiredTargetPaths);
    const committed = currentFormatManifest(manifest.body);
    // The re-baseline of a superseded manifest has no committed row to name a retired file, so it
    // reads the `default` retired paths from disk (ADR-0057 Decision 3). No other run does: after
    // it, the v4 manifest is the only record of what the projection owns. repo-harness/v1 keeps
    // reading its retired paths only through committed rows.
    if (options.rebaselineSupersededManifest === true && layout.profile !== REPO_HARNESS_PROJECTION_PROFILE
      && isSupersededArchitectureDocsProjectionManifestSchemaVersion(architectureDocsProjectionManifestSchemaVersion(manifest.body))) {
      for (const path of layout.retiredTargetPaths) if (resolveSafeRegularPath(root, path, false)) paths.add(path);
    }
    for (const output of committedProjectionOutputs(committed)) {
      if (output.ownership !== "generated" && !retired.has(output.path)) continue;
      if (resolveSafeRegularPath(root, output.path, false)) paths.add(output.path);
    }
    // A contract file an agent-context row names is read even when the current model no longer
    // designates it, so a region left there is found as an orphan (ADR-0056 §9).
    for (const output of committedAgentContextOutputs(committed)) {
      if (resolveSafeRegularPath(root, output.path, false)) paths.add(output.path);
    }
  }
  return [...paths].sort().map((path) => readProjectionOwnedFile(resolve(root, path), path));
}

/** One `generated` row of the committed projection manifest: the whole file it records as projection output. */
export interface CommittedGeneratedOutput {
  targetId: string;
  path: string;
  /** `digestJson({ targetId, body })` of the body the projection wrote to `path`. */
  outputDigest: string;
}

/** One file a committed manifest row records as projection output, whatever its ownership. */
interface CommittedProjectionOutput extends CommittedGeneratedOutput {
  ownership: ProjectionTargetV1["ownership"];
}

const OUTPUT_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

/**
 * The files the committed projection manifest records under `docs/architecture/`. A generated file
 * carries no ownership marker, so its row is the one record that the file is projection output and
 * of the bytes that were committed there; a mixed file is recorded by its region, and its row is
 * what proves the projection owned that path. A row that names a path outside `docs/architecture/`
 * records nothing. No current-format manifest records nothing either; the render reads and refuses
 * the manifest itself.
 */
function committedProjectionOutputs(manifest: ArchitectureDocsProjectionManifestV5 | undefined): CommittedProjectionOutput[] {
  if (manifest === undefined) return [];
  const outputs: CommittedProjectionOutput[] = [];
  for (const [targetId, row] of Object.entries(manifest.targets)) {
    if (!OUTPUT_DIGEST_PATTERN.test(row.outputDigest) || !isRepoRelativePosixPath(row.path)
      || !row.path.startsWith("docs/architecture/") || row.path === ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH) continue;
    outputs.push({ targetId, path: row.path, ownership: row.ownership, outputDigest: row.outputDigest });
  }
  return outputs;
}

/**
 * Why a render under a layout with the `architecture-history` target that does not name it cannot
 * carry the committed row forward, so it must be given the architecture history (ADR-0056 §8): the
 * committed manifest has no current-format row for the target (adoption, the v4 re-baseline), or
 * the committed file is missing or does not digest to the row ("the file must still match its
 * row"). Undefined when the row and its file are intact: the render carries them forward and reads
 * no Git history. `historyBody` is the LF-normalized file body, as a render reads it.
 */
export function architectureHistoryCarryForwardBlocker(committedManifestBody: string | undefined, historyBody: string | undefined): Exclude<ArchitectureHistoryReadReason, "target-named"> | undefined {
  const row = committedManifestBody === undefined ? undefined : currentFormatManifest(committedManifestBody)?.targets[ARCHITECTURE_HISTORY_TARGET.targetId];
  if (row === undefined
    || row.type !== ARCHITECTURE_HISTORY_TARGET.type
    || row.path !== ARCHITECTURE_HISTORY_TARGET.path
    || row.ownership !== ARCHITECTURE_HISTORY_TARGET.ownership
    || row.format !== ARCHITECTURE_HISTORY_TARGET.format) return "history-row-missing";
  if (historyBody === undefined) return "history-file-missing";
  return digestJson({ targetId: ARCHITECTURE_HISTORY_TARGET.targetId, body: historyBody }) === row.outputDigest ? undefined : "history-file-mismatch";
}

/** One `agent-context` row of the committed projection manifest: the node whose region it owns in a contract file. */
export interface CommittedAgentContextOutput {
  targetId: string;
  path: string;
  nodeId: string;
  /** `digestJson({ id: nodeId, body })` of the region body the projection wrote. */
  outputDigest: string;
}

/**
 * The `agent-context` rows of the committed manifest. Contract files live anywhere in the
 * repository, so these rows are the one record outside `docs/architecture/` that is read back.
 */
export function committedAgentContextOutputs(manifest: ArchitectureDocsProjectionManifestV5 | undefined): CommittedAgentContextOutput[] {
  if (manifest === undefined) return [];
  return Object.entries(manifest.targets).flatMap(([targetId, row]) =>
    row.type === "agent-context" && row.scope.id !== undefined && isRepoRelativePosixPath(row.path)
      ? [{ targetId, path: row.path, nodeId: row.scope.id, outputDigest: row.outputDigest }]
      : []);
}

/** The `generated` (whole-file) rows of `committedProjectionOutputs`. */
export function committedGeneratedOutputs(manifest: ArchitectureDocsProjectionManifestV5 | undefined): CommittedGeneratedOutput[] {
  return committedProjectionOutputs(manifest)
    .filter((output) => output.ownership === "generated")
    .map(({ targetId, path, outputDigest }) => ({ targetId, path, outputDigest }));
}

/**
 * The body as a current-format manifest, or undefined when it is not one. Only for listing the
 * files a layout reads; the render parses the manifest strictly and refuses a superseded or
 * invalid one.
 */
function currentFormatManifest(body: string): ArchitectureDocsProjectionManifestV5 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  if (record?.schemaVersion !== ARCHITECTURE_DOCS_PROJECTION_MANIFEST_SCHEMA_VERSION) return undefined;
  return architectureDocsProjectionManifestIssues(parsed).length === 0 ? parsed as ArchitectureDocsProjectionManifestV5 : undefined;
}

/**
 * A projection-owned file as one read saw it. `body` is the text with CRLF line endings normalized
 * to LF: the renderer only emits LF, so a checkout that applies `core.autocrlf` (Windows runners
 * and developer machines) would otherwise fail every byte comparison against the rendered body.
 * Line endings carry no projection meaning; every other byte, a lone CR included, still compares
 * exactly. `onDisk` is the raw bytes the same read returned: write and delete preconditions
 * (`expectedHash`) hash it, so they bind to exactly what the render classified.
 */
export interface ProjectionOwnedFile {
  path: string;
  body: string;
  onDisk: string;
}

export function readProjectionOwnedFile(absolute: string, path: string): ProjectionOwnedFile {
  const onDisk = readFileSync(absolute, "utf8");
  return { path, body: onDisk.replaceAll("\r\n", "\n"), onDisk };
}

/**
 * The bytes an apply writes for a projection-owned file: the canonical LF body, converted to CRLF
 * when the file on disk already uses CRLF. Re-projecting a `core.autocrlf` checkout then rewrites
 * the bytes Git checked out instead of flipping every file to LF, which Git reports as modified
 * although the normalized content is unchanged. Plans, manifests and digests keep the LF body.
 */
export function projectionOwnedWriteBody(body: string, onDisk: string | undefined): string {
  return onDisk?.includes("\r\n") ? body.replaceAll("\n", "\r\n") : body;
}

export function primarySourceDirectory(pattern: string): string {
  const normalized = pattern.replaceAll("\\", "/");
  const wildcardIndex = normalized.search(/[*?\[\]{}!]/);
  if (wildcardIndex >= 0) {
    const literalPrefix = normalized.slice(0, wildcardIndex);
    if (literalPrefix.endsWith("/")) return literalPrefix.replace(/\/+$/, "") || ".";
    const slash = literalPrefix.lastIndexOf("/");
    return slash < 0 ? "." : literalPrefix.slice(0, slash);
  }
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? "." : normalized.slice(0, slash);
}

function recursiveMarkdownPaths(root: string, relativeRoot: string): string[] {
  const absoluteRoot = resolve(root, requiredPath(relativeRoot, "orphanRoot"));
  if (!existsSync(absoluteRoot)) return [];
  assertInsideRoot(root, absoluteRoot, relativeRoot);
  if (lstatSync(absoluteRoot).isSymbolicLink()) throw new Error(`projection-layout-symlink-rejected: ${relativeRoot}`);
  if (!lstatSync(absoluteRoot).isDirectory()) throw new Error(`projection-layout-orphan-root-not-directory: ${relativeRoot}`);
  const found: string[] = [];
  const visit = (absoluteDirectory: string) => {
    for (const entry of readdirSync(absoluteDirectory).sort()) {
      const absolute = resolve(absoluteDirectory, entry);
      const path = relative(root, absolute).replaceAll("\\", "/");
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`projection-layout-symlink-rejected: ${path}`);
      if (stat.isDirectory()) visit(absolute);
      else if (stat.isFile() && path.endsWith(".md")) found.push(requiredPath(path, "orphanCandidate"));
    }
  };
  visit(absoluteRoot);
  return found;
}

function resolveSafeRegularPath(root: string, path: string, required: boolean): string | undefined {
  const safe = requiredPath(path, "expectedPath");
  const absolute = resolve(root, safe);
  assertInsideRoot(root, absolute, safe);
  if (!existsSync(absolute)) {
    if (required) throw new Error(`projection-layout-path-missing: ${safe}`);
    return undefined;
  }
  assertNoSymlinkSegments(root, safe);
  const stat = lstatSync(absolute);
  if (!stat.isFile()) throw new Error(`projection-layout-expected-file-not-regular: ${safe}`);
  return absolute;
}

function assertNoSymlinkSegments(root: string, path: string): void {
  let current = resolve(root);
  for (const segment of path.split("/")) {
    current = resolve(current, segment);
    if (!existsSync(current)) return;
    if (lstatSync(current).isSymbolicLink()) throw new Error(`projection-layout-symlink-rejected: ${path}`);
  }
}

function assertInsideRoot(root: string, absolute: string, label: string): void {
  const path = relative(resolve(root), resolve(absolute)).replaceAll("\\", "/");
  if (path === ".." || path.startsWith("../")) throw new Error(`projection-layout-path-escapes-repository: ${label}`);
}

/** Agent-context targets of different nodes may share a contract file; every other path has one target. */
function assertUniqueTargets(targets: ProjectionLayoutTargetDraft[]): void {
  const pathKey = (target: ProjectionLayoutTargetDraft) => target.type === "agent-context" ? `${target.path}\u0000${target.scope.id}` : target.path;
  const agentContextPaths = new Set(targets.filter((target) => target.type === "agent-context").map((target) => target.path));
  const sharedPath = targets.find((target) => target.type !== "agent-context" && agentContextPaths.has(target.path));
  if (sharedPath) throw new Error(`projection-layout-path-collision: ${sharedPath.path}`);
  for (const [label, values] of [
    ["path", targets.map(pathKey)],
    ["targetId", targets.map((target) => target.targetId)]
  ] as const) {
    const duplicate = values.find((value, index) => values.indexOf(value) !== index);
    if (duplicate) throw new Error(`projection-layout-${label}-collision: ${duplicate}`);
  }
}

function requiredPath(value: unknown, label: string, nodeId?: string): string {
  if (typeof value !== "string" || !isRepoRelativePosixPath(value) || value === "." || value.endsWith("/")) {
    if (nodeId !== undefined) throw new FailureError("AC_SCHEMA_INVALID", "projection-layout-path-invalid", { nodeId, field: label });
    throw new Error(`projection-layout-path-invalid: ${label} (${String(value)})`);
  }
  return value;
}

function layoutTarget(
  targetId: string,
  type: ProjectionTargetV1["type"],
  scope: ProjectionTargetV1["scope"],
  path: string,
  ownership: ProjectionTargetV1["ownership"],
  format: ProjectionTargetV1["format"]
): ProjectionLayoutTargetDraft {
  return { targetId, type, scope, path, ownership, format };
}

function record(value: unknown): Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, Json> : {};
}

function projectionNodeSource(node: ProjectionLayoutNode): { include?: string[]; exclude?: string[] } | undefined {
  const source = record(node.source);
  const strings = (value: Json | undefined) => Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return {
    include: strings(source.include),
    exclude: strings(source.exclude)
  };
}

function pathSegment(id: string): string {
  return stableId(id).replace(/^[-.]+|[-.]+$/g, "") || "architecture";
}
