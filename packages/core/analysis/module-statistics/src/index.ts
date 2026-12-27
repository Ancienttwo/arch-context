import {
  CAPABILITY_DEPENDENCIES_CALLS_UNAVAILABLE_REASON,
  CAPABILITY_DEPENDENCIES_EDGE_LIMIT,
  CAPABILITY_DEPENDENCIES_SCHEMA_VERSION,
  CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS,
  MODULE_STATISTICS_SCHEMA_VERSION,
  type CodeFactsProviderIdV1,
  digestJson,
  type CapabilityDependenciesV1,
  type CapabilityDependencyCellV1,
  type CapabilityDependencyEdgeV1,
  moduleStatisticsDigest,
  moduleStatisticsSnapshotDigest,
  type ArchitectureRepositoryIdentityV1,
  type ArchitectureWorktreeIdentityV1,
  type CoChangeDependencySummaryV1,
  type DependencyConstraintEvaluationV1,
  type DependencyConstraintReasonCode,
  type DependencyConstraintV1,
  type DependencyConstraintViolationV1,
  type DependencyLayerEdgeV1,
  type EvidenceCoverageLevelV2,
  type GitCoChangeWindowV1,
  type Json,
  type ModuleStatisticsSnapshotV1,
  type ModuleStatisticsV1,
  type RefactorScaleReasonCode
} from "@archcontext/contracts";
import { nativeNodeSource, nodeSubtreeIds, type NativeModel, type NativeNode, type NativeRelation } from "@archcontext/core/architecture-domain";
import { buildModuleGraph, type ModuleGraphEdgeCounts } from "./graph";
import {
  computeInstability,
  detectCoChangeCoupling,
  detectEntrypointBypasses,
  detectLowCohesionGodFiles,
  detectUnstableDependencies,
  measureModuleTestCoverage,
  type CoChangeCouplingFindingV1,
  type CoreCallEdgeFactV1,
  type CoreFileSymbolStructureFactV1,
  type EntrypointBypassModuleFindingV1,
  type GitCoChangeHistoryInputV1,
  type LowCohesionModuleFindingV1,
  type UnstableDependencyModuleFindingV1
} from "./graph-intelligence";
import { ancestorChain, resolveOwnership, type OwnershipIndex } from "./ownership";

export { ownershipDelta, resolveOwnership, type OwnershipIndex, type OwnershipResolution } from "./ownership";
export {
  computeInstability,
  detectCoChangeCoupling,
  detectEntrypointBypasses,
  detectLowCohesionGodFiles,
  detectUnstableDependencies,
  isTestPath,
  measureModuleTestCoverage,
  type CoChangeCouplingFindingV1,
  type CoChangeThresholds,
  type CoreCallEdgeFactV1,
  type CoreFileSymbolStructureFactV1,
  type CoreFileTopLevelSymbolFactV1,
  type EntrypointBypassModuleFindingV1,
  type GitCoChangeCommitInputV1,
  type GitCoChangeHistoryInputV1,
  type LowCohesionModuleFindingV1,
  type LowCohesionThresholds,
  type UnstableDependencyModuleFindingV1
} from "./graph-intelligence";
export {
  bidirectionalModulePairs,
  buildModuleGraph,
  moduleComponentId,
  residualCycleMemberCount,
  residualModuleCycles,
  type BidirectionalModulePair,
  type ModuleDependencyEdge,
  type ModuleGraph,
  type ModuleGraphEdgeCounts,
  type ResidualModuleCycle
} from "./graph";

/** Whether the code index answered at all. Mirrors the index handshake's own two states. */
export type ModuleStatisticsIndexAvailability = "ready" | "unavailable";

export interface ModuleStatisticsTrackedFileV1 {
  /** Repo-relative POSIX path of a Git-tracked file. */
  path: string;
  lineCount: number;
}

export interface ModuleStatisticsImportEdgeV1 {
  from: string;
  /** The import specifier verbatim; two specifiers from one file are two observations. */
  specifier: string;
  /** Repo-relative target, or `null` when the producer could not resolve the specifier. */
  to: string | null;
  /**
   * 1-based line of the import in `from`, when the producer observed one. Evidence metadata only:
   * no count, no digest and no snapshot field reads it, so it never perturbs snapshot identity.
   */
  line?: number;
}

export interface ModuleStatisticsWorkspacePackageV1 {
  name: string;
  /** Repo-relative package directory. */
  root: string;
  /** The manifest `exports` map: subpath (`"."`, `"./sub"`) -> package-relative target. */
  exports: Record<string, string>;
}

export interface ModuleStatisticsCodeFactsInputV1 {
  provider?: CodeFactsProviderIdV1;
  version: string;
  binaryDigest: string;
  /**
   * Both fields must come from `repositoryImportPairs(...)`, never from a caller's own belief: the
   * producer owns the freshness verdict because only it observed the index. `indexedWorktreeDigest`
   * equal to the measured `worktree.worktreeDigest` is what licenses a non-`unknown` coverage.
   */
  availability: ModuleStatisticsIndexAvailability;
  indexedWorktreeDigest: string | null;
}

/**
 * Everything `buildModuleStatisticsSnapshot` measures, already materialized.
 *
 * The builder is pure and synchronous by construction: `@archcontext/core` forbids I/O, clocks and
 * child processes, so Git and the code index are read by the local-runtime producers
 * (`readTrackedSourceFiles`, `readWorkspacePackages`, `repositoryImportPairs`) and handed over as
 * data. That also makes the snapshot exactly reproducible from a recorded input, which is what the
 * resolution ledger needs.
 */
export interface ModuleStatisticsInputV1 {
  model: NativeModel;
  scope?: ModuleStatisticsSnapshotV1["scope"];
  repository: ArchitectureRepositoryIdentityV1;
  worktree: ArchitectureWorktreeIdentityV1;
  trackedFiles: ModuleStatisticsTrackedFileV1[];
  importEdges: ModuleStatisticsImportEdgeV1[];
  /** Workspace manifests, so bare `@scope/pkg/sub` specifiers resolve to real repository files. */
  workspacePackages: ModuleStatisticsWorkspacePackageV1[];
  /** True when the read is shorter than the population the index reported, for any reason but the limit. */
  truncated: boolean;
  /** The import-node read limit. */
  edgeLimit: number | null;
  /**
   * Import nodes the index reported, from `repositoryImportPairs(...).importNodeCount`. Omitted
   * means the producer reported no count, and the snapshot then carries no `importNodeCount`.
   */
  importNodeCount?: number | null;
  /**
   * True when the index holds more import nodes than `edgeLimit`, from
   * `repositoryImportPairs(...).importNodeLimitExceeded`. The edge set is then a prefix by
   * configuration: coverage is `partial` with `code-facts-import-limit`, not `code-facts-truncated`.
   */
  importNodeLimitExceeded?: boolean;
  codeFacts: ModuleStatisticsCodeFactsInputV1;
  /**
   * Declared `forbid-dependency` constraints. When non-empty they fill each measured module's
   * `directionViolationCount` and join `modelDigest`; absent or empty leaves the snapshot exactly
   * as it was before constraints were evaluated.
   */
  constraints?: DependencyConstraintV1[];
  structuralFacts?: {
    coverage: EvidenceCoverageLevelV2;
    reasonCodes: string[];
    callEdges: CoreCallEdgeFactV1[];
    callEdgeCount: number;
    callEdgeLimit: number;
    callEdgeLimitExceeded: boolean;
    fileStructures: CoreFileSymbolStructureFactV1[];
  };
  gitHistory?: GitCoChangeHistoryInputV1;
  /** Caller-supplied; excluded from every digest, so it never perturbs snapshot identity. */
  createdAt: string;
}

export interface DependencyConstraintInputV1 {
  nodes: NativeNode[];
  constraints: DependencyConstraintV1[];
  /** The tree under evaluation: import facts count only when the index attested to exactly it. */
  worktreeDigest: string;
  /**
   * Repo-relative paths ownership is resolved over. A review passes tracked plus untracked,
   * non-ignored files, because a new file is in the index before it is in `HEAD`; every import
   * endpoint is added on top so no observed edge is left without an owner lookup.
   */
  files: string[];
  importEdges: ModuleStatisticsImportEdgeV1[];
  workspacePackages: ModuleStatisticsWorkspacePackageV1[];
  /**
   * `false` when the producer could not read the workspace package map. `workspacePackages` is
   * then incomplete, so no answer can be `pass`. Defaults to `true`.
   */
  workspacePackagesResolved?: boolean;
  truncated: boolean;
  /** True when the index holds more import nodes than the read limit; see `ModuleStatisticsInputV1`. */
  importNodeLimitExceeded?: boolean;
  codeFacts: Pick<ModuleStatisticsCodeFactsInputV1, "availability" | "indexedWorktreeDigest">;
}

/**
 * Evaluates `forbid-dependency` constraints over observed import edges. Pure: the caller hands
 * over the index answer and the ownership universe, exactly like `buildModuleStatisticsSnapshot`.
 *
 * An edge violates a constraint when its source file's owner chain meets `scope.nodes`, its target
 * file's owner chain meets `rule.targets`, and the source is outside those targets. An
 * `allowedTargets` exemption requires every resolved target owner to be in an allowed subtree.
 * A found violation is reported even over incomplete evidence. Without one, an evidence gap,
 * including a missing target owner for an exemption rule, gives `undetermined`.
 */
export function evaluateDependencyConstraints(input: DependencyConstraintInputV1): DependencyConstraintEvaluationV1 {
  const constraints = [...input.constraints].sort((left, right) => compare(left.id, right.id));
  const certification = certifyCodeFacts(input.codeFacts, input.worktreeDigest, input.truncated, input.importNodeLimitExceeded ?? false);
  if (constraints.length === 0) {
    // Nothing is declared, so nothing was asked of the evidence: no gap can make this undetermined.
    return {
      schemaVersion: "archcontext.dependency-constraint-evaluation/v1",
      status: "not-applicable",
      coverage: certification.coverage,
      reasonCodes: [],
      constraintIds: [],
      importEdgeCount: 0,
      unresolvedImports: [],
      violations: []
    };
  }
  const files = new Set(input.files);
  const edges = certification.measurable ? resolveEdges(input.importEdges, input.workspacePackages, files) : [];
  const paths = new Set(files);
  for (const edge of edges) {
    paths.add(edge.from);
    if (edge.to !== null) paths.add(edge.to);
  }
  const ownership = resolveOwnership(input.nodes, [...paths].sort());
  const parents = new Map<string, string | undefined>(input.nodes.map((node) => [node.id, node.parent]));
  const ownerChains = (path: string): { owner: string; chain: Set<string> }[] =>
    (ownership.byPath.get(path)?.owners ?? []).map((owner) => ({ owner, chain: ancestorChain(owner, parents) }));
  const meets = (chain: Set<string>, ids: string[]): boolean => ids.some((id) => chain.has(id));

  const nodeById = new Map(input.nodes.map(node => [node.id, node]));
  const reasonCodes = new Set<DependencyConstraintReasonCode>(certification.reasonCodes);
  const violations = new Map<string, DependencyConstraintViolationV1>();
  const layerEdgeCounts = new Map<string, DependencyLayerEdgeV1>();
  for (const edge of edges) {
    if (edge.to === null) continue;
    const fromOwners = ownerChains(edge.from);
    const toOwners = ownerChains(edge.to);
    for (const constraint of constraints) {
      const key = JSON.stringify([constraint.id, edge.from, edge.to]);
      const rule = constraint.rule;
      if (rule.type === "layer-direction") {
        const layer = (owner: { owner: string }) => nodeById.get(owner.owner)?.layer;
        const classified = (owner: { owner: string }) => typeof layer(owner) === "string" && rule.layers.includes(layer(owner) as string);
        // Every import edge is counted, so this runs before the per-file-pair violation dedupe.
        const soleLayer = (owners: { owner: string }[]): string | undefined => {
          const layers = new Set(owners.map(layer));
          const [only] = layers;
          return layers.size === 1 && only !== undefined && rule.layers.includes(only) ? only : undefined;
        };
        const fromSole = soleLayer(fromOwners);
        const toSole = soleLayer(toOwners);
        if (fromSole !== undefined && toSole !== undefined) {
          const rowKey = JSON.stringify([constraint.id, fromSole, toSole]);
          const row = layerEdgeCounts.get(rowKey);
          if (row) row.imports += 1;
          else layerEdgeCounts.set(rowKey, { constraintId: constraint.id, fromLayer: fromSole, toLayer: toSole, imports: 1 });
        }
        const hasLayer = [...fromOwners, ...toOwners].some(owner => layer(owner) !== undefined);
        if (hasLayer && (fromOwners.length === 0 || toOwners.length === 0 || [...fromOwners, ...toOwners].some(owner => !classified(owner)))) reasonCodes.add("layer-endpoint-unclassified");
        for (const from of fromOwners) for (const to of toOwners) {
          if (!classified(from) || !classified(to)) continue;
          const fromLayer = layer(from) as string;
          const toLayer = layer(to) as string;
          if (rule.layers.indexOf(fromLayer) <= rule.layers.indexOf(toLayer)) continue;
          if (!violations.has(key)) violations.set(key, { constraintId: constraint.id, fromPath: edge.from, toPath: edge.to, fromNode: from.owner, toNode: to.owner, fromLayer, toLayer, severity: constraint.severity });
        }
        continue;
      }
      if (violations.has(key)) continue;
      const from = fromOwners.find((owner) => meets(owner.chain, constraint.scope.nodes) && !meets(owner.chain, rule.targets));
      if (!from) continue;
      const { allowedTargets } = rule;
      const targetOwner = (owner: (typeof toOwners)[number]) => meets(owner.chain, rule.targets);
      let to = toOwners.find(targetOwner);
      if (allowedTargets !== undefined) {
        if (toOwners.length === 0) {
          reasonCodes.add("forbid-target-unowned");
          continue;
        }
        if (toOwners.every((owner) => meets(owner.chain, allowedTargets))) continue;
        to = toOwners.find((owner) => targetOwner(owner) && !meets(owner.chain, allowedTargets)) ?? to;
      }
      if (!to) continue;
      violations.set(key, {
        constraintId: constraint.id,
        fromPath: edge.from,
        toPath: edge.to,
        fromNode: from.owner,
        toNode: to.owner,
        severity: constraint.severity
      });
    }
  }

  const scopeIds = constraints.flatMap((constraint) => constraint.scope.nodes);
  const unresolvedImports = edges
    .filter((edge) => edge.to === null
      && isRepositoryLocalSpecifier(edge.specifier, input.workspacePackages)
      && (constraints.some(constraint => constraint.rule.type === "layer-direction") || ownerChains(edge.from).some((owner) => meets(owner.chain, scopeIds))))
    .map((edge) => ({ from: edge.from, specifier: edge.specifier }));

  if (unresolvedImports.length > 0) reasonCodes.add("unresolved-import");
  if (input.workspacePackagesResolved === false) reasonCodes.add("workspace-resolution-failed");
  const sortedViolations = [...violations.values()].sort((left, right) => compare(left.constraintId, right.constraintId)
    || compare(left.fromPath, right.fromPath)
    || compare(left.toPath, right.toPath));
  const status = sortedViolations.length > 0 ? "violated" : reasonCodes.size > 0 ? "undetermined" : "pass";
  const layerEdgesObserved = constraints.some(constraint => constraint.rule.type === "layer-direction")
    && (status === "pass" || status === "violated")
    && certification.coverage === "complete";
  const layerEdges = [...layerEdgeCounts.values()].sort((left, right) => compare(left.constraintId, right.constraintId)
    || compare(left.fromLayer, right.fromLayer)
    || compare(left.toLayer, right.toLayer));
  return {
    schemaVersion: "archcontext.dependency-constraint-evaluation/v1",
    status,
    coverage: certification.coverage,
    reasonCodes: [...reasonCodes].sort(),
    constraintIds: constraints.map((constraint) => constraint.id),
    importEdgeCount: edges.length,
    unresolvedImports,
    violations: sortedViolations,
    ...(layerEdgesObserved ? { layerEdges } : {})
  };
}

export interface CapabilityDependencyInputV1 {
  nodes: NativeNode[];
  /** The model relations; they decide each cell's `declared` and `relationIds`. */
  relations: NativeRelation[];
  /** The tree the matrix describes: import facts count only when the index attested to exactly it. */
  worktreeDigest: string;
  /** The repo-relative paths the matrix describes; an edge with an endpoint outside them is dropped. */
  files: string[];
  importEdges: ModuleStatisticsImportEdgeV1[];
  workspacePackages: ModuleStatisticsWorkspacePackageV1[];
  truncated: boolean;
  importNodeCount: number | null;
  importNodeLimit: number;
  importNodeLimitExceeded: boolean;
  codeFacts: Pick<ModuleStatisticsCodeFactsInputV1, "availability" | "indexedWorktreeDigest">;
  /** Keep edges whose importing file is owned by this node or a descendant. */
  from?: string;
  /** Keep edges whose imported file is owned by this node or a descendant. */
  into?: string;
  edgeLimit?: number;
  /** Optional bounded cross-file symbol `calls` + `references` edges (#636). */
  callFacts?: {
    coverage: EvidenceCoverageLevelV2;
    reasonCodes: string[];
    edgeCount: number;
    edgeLimit: number;
    limitExceeded: boolean;
    callEdges: readonly { fromPath: string; toPath: string }[];
  };
}

/**
 * The capability x capability import matrix. Pure, like `evaluateDependencyConstraints`: the caller
 * hands over the index answer and the file set.
 *
 * Each file gets its owners from `resolveOwnership` (the parent-chain rule `refactor scan` uses),
 * and each owner rolls up to the nearest `kind: capability` node on its `parent` chain. An edge is
 * counted in the matrix only when both endpoints roll up to exactly one capability; the other
 * edges are counted by cause in `imports.unattributed`. One cell counts distinct file-to-file
 * edges. A cross-capability cell is declared by the relations that run from a node rolling up to
 * its `from` into a node rolling up to its `to` (CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS).
 * Call edges are not read: the CodeGraph adapter exposes no bounded repository-wide call
 * read, so `calls` is reported as unknown rather than estimated from text.
 */
export function measureCapabilityDependencies(input: CapabilityDependencyInputV1): CapabilityDependenciesV1 {
  const certification = certifyCodeFacts(input.codeFacts, input.worktreeDigest, input.truncated, input.importNodeLimitExceeded);
  const paths = new Set(input.files);
  // The index can hold files the file set excludes, such as untracked files: their edges do not count.
  const edges = (certification.measurable ? resolveEdges(input.importEdges, input.workspacePackages, paths) : [])
    .filter((edge) => paths.has(edge.from) && (edge.to === null || paths.has(edge.to)));
  const ownership = resolveOwnership(input.nodes, [...paths].sort());
  const parents = new Map<string, string | undefined>(input.nodes.map((node) => [node.id, node.parent]));
  const kinds = new Map(input.nodes.map((node) => [node.id, node.kind]));
  const capabilityOf = (owner: string): string | null => {
    for (const ancestor of ancestorChain(owner, parents)) if (kinds.get(ancestor) === "capability") return ancestor;
    return null;
  };
  const ownersOf = (path: string): string[] => ownership.byPath.get(path)?.owners ?? [];
  const within = (path: string, nodeId: string | undefined): boolean =>
    nodeId === undefined || ownersOf(path).some((owner) => ancestorChain(owner, parents).has(nodeId));
  type Attribution = { capability: string } | { gap: "unownedEndpoint" | "contestedEndpoint" | "noCapabilityEndpoint" };
  const attribute = (path: string): Attribution => {
    const owners = ownersOf(path);
    if (owners.length === 0) return { gap: "unownedEndpoint" };
    const capabilities = new Set(owners.map(capabilityOf));
    if (capabilities.size > 1) return { gap: "contestedEndpoint" };
    const [capability] = capabilities;
    return capability === null ? { gap: "noCapabilityEndpoint" } : { capability };
  };

  const declaringKinds: ReadonlySet<string> = new Set(CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS);
  const declaringRelations = new Map<string, string[]>();
  for (const relation of input.relations) {
    if (!declaringKinds.has(relation.kind)) continue;
    const from = capabilityOf(relation.source);
    const to = capabilityOf(relation.target);
    if (from === null || to === null || from === to) continue;
    const key = JSON.stringify([from, to]);
    declaringRelations.set(key, [...(declaringRelations.get(key) ?? []), relation.id]);
  }

  const unattributed = { unownedEndpoint: 0, contestedEndpoint: 0, noCapabilityEndpoint: 0 };
  const cells = new Map<string, CapabilityDependencyCellV1>();
  const attributedEdges: CapabilityDependencyEdgeV1[] = [];
  const seen = new Set<string>();
  let unresolvedCount = 0;
  for (const edge of edges) {
    if (!within(edge.from, input.from)) continue;
    if (edge.to === null) {
      if (input.into === undefined && isRepositoryLocalSpecifier(edge.specifier, input.workspacePackages)) unresolvedCount += 1;
      continue;
    }
    if (edge.to === edge.from || !within(edge.to, input.into)) continue;
    const key = JSON.stringify([edge.from, edge.to]);
    if (seen.has(key)) continue;
    seen.add(key);
    const from = attribute(edge.from);
    const to = attribute(edge.to);
    if ("gap" in from || "gap" in to) {
      // One cause per edge: the importing side is reported when both sides lack an attribution.
      unattributed["gap" in from ? from.gap : (to as { gap: keyof typeof unattributed }).gap] += 1;
      continue;
    }
    const cellKey = JSON.stringify([from.capability, to.capability]);
    let cell = cells.get(cellKey);
    if (cell === undefined) {
      // Inside one capability no relation is needed; across two, only a declaring relation counts.
      const relationIds = [...new Set(declaringRelations.get(cellKey) ?? [])].sort(compare);
      cell = { from: from.capability, to: to.capability, imports: 0, calls: null, declared: from.capability === to.capability || relationIds.length > 0, relationIds };
      cells.set(cellKey, cell);
    }
    cell.imports += 1;
    attributedEdges.push({ fromPath: edge.from, toPath: edge.to, fromCapability: from.capability, toCapability: to.capability });
  }

  let callsSummary: CapabilityDependenciesV1["calls"] = {
    coverage: "unknown",
    reasonCodes: [CAPABILITY_DEPENDENCIES_CALLS_UNAVAILABLE_REASON]
  };
  if (input.callFacts && input.callFacts.coverage !== "unknown") {
    for (const cell of cells.values()) {
      if (cell.calls === null) cell.calls = 0;
    }
    if (certification.measurable) {
      for (const edge of input.callFacts.callEdges) {
        if (!paths.has(edge.fromPath) || !paths.has(edge.toPath) || edge.fromPath === edge.toPath) continue;
        if (!within(edge.fromPath, input.from) || !within(edge.toPath, input.into)) continue;
        const from = attribute(edge.fromPath);
        const to = attribute(edge.toPath);
        if ("gap" in from || "gap" in to) continue;
        const cellKey = JSON.stringify([from.capability, to.capability]);
        let cell = cells.get(cellKey);
        if (cell === undefined) {
          const relationIds = [...new Set(declaringRelations.get(cellKey) ?? [])].sort(compare);
          cell = {
            from: from.capability,
            to: to.capability,
            imports: 0,
            calls: 0,
            declared: from.capability === to.capability || relationIds.length > 0,
            relationIds
          };
          cells.set(cellKey, cell);
        }
        cell.calls = (cell.calls ?? 0) + 1;
      }
    }
    callsSummary = {
      coverage: certification.measurable ? input.callFacts.coverage : "unknown",
      reasonCodes: certification.measurable
        ? [...new Set(input.callFacts.reasonCodes)].sort(compare)
        : ["code-facts-unavailable"],
      edgeCount: input.callFacts.edgeCount,
      edgeLimit: input.callFacts.edgeLimit,
      limitExceeded: input.callFacts.limitExceeded
    };
  }

  const edgeLimit = input.edgeLimit ?? CAPABILITY_DEPENDENCIES_EDGE_LIMIT;
  attributedEdges.sort((left, right) => compare(left.fromPath, right.fromPath) || compare(left.toPath, right.toPath));
  const listed = attributedEdges.slice(0, edgeLimit);
  return {
    schemaVersion: CAPABILITY_DEPENDENCIES_SCHEMA_VERSION,
    ownershipRule: "parent-chain",
    filter: { from: input.from ?? null, into: input.into ?? null },
    capabilities: input.nodes.filter((node) => node.kind === "capability").map((node) => node.id).sort(compare),
    matrix: [...cells.values()].sort((left, right) => compare(left.from, right.from) || compare(left.to, right.to)),
    imports: {
      coverage: certification.coverage,
      reasonCodes: [...certification.reasonCodes].sort(),
      truncated: input.truncated,
      importNodeCount: input.importNodeCount,
      importNodeLimit: input.importNodeLimit,
      importNodeLimitExceeded: input.importNodeLimitExceeded,
      edgeCount: seen.size,
      unresolvedCount,
      unattributed
    },
    calls: callsSummary,
    edges: { limit: edgeLimit, count: attributedEdges.length, omittedCount: attributedEdges.length - listed.length, items: listed }
  };
}

/**
 * The single coverage certification both the snapshot and the dependency gate use: edges count
 * only when the index answered and attested to the measured tree, and a read that is shorter than
 * the population is a prefix, never the population. The two prefix causes stay apart: a read cut
 * by the configured limit is `code-facts-import-limit`, any other short read is
 * `code-facts-truncated`.
 */
function certifyCodeFacts(
  codeFacts: Pick<ModuleStatisticsCodeFactsInputV1, "availability" | "indexedWorktreeDigest">,
  worktreeDigest: string,
  truncated: boolean,
  importNodeLimitExceeded: boolean
): { measurable: boolean; coverage: EvidenceCoverageLevelV2; reasonCodes: DependencyConstraintReasonCode[] } {
  const attested = codeFacts.indexedWorktreeDigest !== null && codeFacts.indexedWorktreeDigest === worktreeDigest;
  const measurable = codeFacts.availability === "ready" && attested;
  const reasonCodes: DependencyConstraintReasonCode[] = [];
  if (codeFacts.availability !== "ready") reasonCodes.push("code-facts-unavailable");
  else if (!attested) reasonCodes.push("code-facts-stale");
  if (measurable && importNodeLimitExceeded) reasonCodes.push("code-facts-import-limit");
  if (measurable && truncated) reasonCodes.push("code-facts-truncated");
  const partial = truncated || importNodeLimitExceeded;
  return { measurable, coverage: !measurable ? "unknown" : partial ? "partial" : "complete", reasonCodes };
}

/** A relative specifier, or one naming a workspace package: both must resolve to a repository file. */
function isRepositoryLocalSpecifier(specifier: string, workspacePackages: ModuleStatisticsWorkspacePackageV1[]): boolean {
  if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) return true;
  return workspacePackages.some((workspacePackage) => specifier === workspacePackage.name || specifier.startsWith(`${workspacePackage.name}/`));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The concrete structure a snapshot's counts were measured from, kept beside it rather than inside
 * it: the snapshot is a digest-bound, persisted contract of counts, while this is the in-memory
 * population (edges, owners, violations) a reader needs to see *which* files a count is about.
 * `snapshotDigest` binds the pair; nothing here is persisted as-is.
 */
export interface ModuleStructureV1 {
  snapshotDigest: string;
  /** Resolved import edges the graph was measured over; empty when the index did not attest this tree. */
  importEdges: ModuleStatisticsImportEdgeV1[];
  ownership: OwnershipIndex;
  /** The `forbid-dependency` violations each module's `directionViolationCount` counts. */
  directionViolations: DependencyConstraintViolationV1[];
  lowCohesionFindings?: Map<string, LowCohesionModuleFindingV1>;
  entrypointBypassFindings?: Map<string, EntrypointBypassModuleFindingV1>;
  unstableDependencyFindings?: Map<string, UnstableDependencyModuleFindingV1>;
  coChangeCouplings?: CoChangeCouplingFindingV1[];
  gitHistoryWindow?: GitCoChangeWindowV1;
}

export interface ModuleStatisticsMeasurementV1 {
  snapshot: ModuleStatisticsSnapshotV1;
  structure: ModuleStructureV1;
}

/**
 * Measures one `ModuleStatisticsSnapshotV1` from a materialized input.
 *
 * Two calls on the same input produce byte-identical JSON: every collection is sorted with the
 * default comparator, no ambient state is read, and the digests come from the frozen contract
 * helpers rather than being re-derived here.
 */
export function buildModuleStatisticsSnapshot(input: ModuleStatisticsInputV1): ModuleStatisticsSnapshotV1 {
  return measureModuleStatistics(input).snapshot;
}

/** The snapshot plus the structure it counted, from one pass over one input. */
export function measureModuleStatistics(input: ModuleStatisticsInputV1): ModuleStatisticsMeasurementV1 {
  const nodes = [...input.model.nodes].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const trackedFiles = [...input.trackedFiles].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const linesByPath = new Map(trackedFiles.map((file) => [file.path, file.lineCount]));
  const ownership = resolveOwnership(nodes, trackedFiles.map((file) => file.path));

  const importNodeLimitExceeded = input.importNodeLimitExceeded ?? false;
  const { measurable, coverage } = certifyCodeFacts(input.codeFacts, input.worktree.worktreeDigest, input.truncated, importNodeLimitExceeded);
  // An index that did not attest to this tree is not weaker evidence, it is no evidence: the edges
  // it produced describe some other tree, so they are dropped rather than reported as observations.
  const edges = measurable ? resolveEdges(input.importEdges, input.workspacePackages, new Set(linesByPath.keys())) : [];
  const constraints = input.constraints ?? [];
  const directionEvaluation = constraints.length === 0
    ? undefined
    : evaluateDependencyConstraints({
      nodes,
      constraints,
      worktreeDigest: input.worktree.worktreeDigest,
      files: trackedFiles.map((file) => file.path),
      importEdges: input.importEdges,
      workspacePackages: input.workspacePackages,
      truncated: input.truncated,
      importNodeLimitExceeded,
      codeFacts: input.codeFacts
    });
  const directionViolations = directionEvaluation === undefined ? undefined : countViolationsByNode(directionEvaluation);

  const ownersByPath = new Map([...ownership.byPath].map(([path, resolution]) => [path, resolution.owners]));
  const subtree = input.scope?.kind === "node" ? nodeSubtreeIds(nodes, input.scope.nodeId) : undefined;
  const measuredNodes = input.scope === undefined ? nodes : nodes.filter((node) =>
    ownership.filesByNode.has(node.id) || subtree?.has(node.id)
  );
  const graph = buildModuleGraph(
    measuredNodes.map((node) => node.id),
    edges.flatMap((edge) => (edge.to === null ? [] : [{ from: edge.from, to: edge.to }])),
    ownersByPath
  );

  const structuralFactsMeasured = input.structuralFacts !== undefined && measurable && input.structuralFacts.coverage !== "unknown";
  const nodeInstabilities = new Map<string, { fanIn: number; instability: number | null }>();
  for (const node of measuredNodes) {
    const counts = graph.countsByNode.get(node.id)!;
    const declared = (nativeNodeSource(node)?.include ?? []).length > 0;
    nodeInstabilities.set(node.id, {
      fanIn: counts.fanIn,
      instability: coverage !== "unknown" && declared ? computeInstability(counts.fanIn, counts.fanOut) : null
    });
  }

  const lowCohesionFindings = structuralFactsMeasured
    ? detectLowCohesionGodFiles(input.structuralFacts!.fileStructures, ownership)
    : undefined;
  const entrypointBypassFindings = coverage !== "unknown"
    ? detectEntrypointBypasses(measuredNodes, ownership, edges)
    : undefined;
  const unstableDependencyFindings = coverage !== "unknown"
    ? detectUnstableDependencies(nodeInstabilities, graph.dependencies)
    : undefined;
  const coChange = detectCoChangeCoupling(
    input.gitHistory
      ? { ...input.gitHistory, anchorHeadSha: input.gitHistory.anchorHeadSha ?? input.worktree.headSha }
      : undefined,
    ownership
  );

  const modules = measuredNodes.map((node) => buildModule({
    node,
    ownership,
    linesByPath,
    counts: graph.countsByNode.get(node.id)!,
    unresolvedImports: countUnresolvedImports(edges, ownership, node.id),
    graphMeasured: coverage !== "unknown",
    directionViolationCount: directionViolations === undefined ? null : directionViolations.get(node.id) ?? 0,
    ...(structuralFactsMeasured
      ? {
        testCoverage: measureModuleTestCoverage(
          ownership.filesByNode.get(node.id) ?? [],
          edges,
          input.structuralFacts!.callEdges,
          // Test edges come from both reads, so either one being a prefix makes the counts partial.
          coverage === "complete" && input.structuralFacts!.coverage === "complete"
        ),
        cohesionFinding: lowCohesionFindings?.get(node.id)
      }
      : {}),
    entrypointBypassCount: entrypointBypassFindings?.get(node.id)?.edges.length,
    unstableDependencyCount: unstableDependencyFindings?.get(node.id)?.targets.length
  }));

  const codeFacts = {
    provider: input.codeFacts.provider ?? ("codegraph" as const),
    version: input.codeFacts.version,
    binaryDigest: input.codeFacts.binaryDigest,
    // Emitted only when the index attested to the tree that was measured; the frozen validator
    // additionally requires it to be present whenever coverage is not `unknown`.
    indexedWorktreeDigest: coverage === "unknown" ? null : input.worktree.worktreeDigest,
    coverage,
    // An unknown coverage is a truncated answer by definition: nothing was observed.
    truncated: coverage === "unknown" ? true : input.truncated,
    edgeLimit: input.edgeLimit,
    ...(input.importNodeCount === undefined ? {} : { importNodeCount: input.importNodeCount }),
    reasonCodes: reasonCodes({
      coverage,
      truncated: input.truncated,
      importNodeLimitExceeded,
      measurable,
      modules,
      ownership
    })
  };

  const draft: ModuleStatisticsSnapshotV1 = {
    schemaVersion: MODULE_STATISTICS_SCHEMA_VERSION,
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    repository: input.repository,
    worktree: input.worktree,
    modelDigest: modelDigest(input.model, constraints),
    codeFacts,
    modules,
    // The table the graph counts above were taken from, so a pair's counts are read, not re-derived.
    moduleDependencies: graph.dependencies.map((edge) => ({ ...edge })),
    repositorySummary: {
      moduleCount: modules.length,
      undeclaredFootprintNodeCount: modules.filter((module) => !module.footprintDeclared).length,
      ownedFileCount: ownership.ownedFileCount,
      unownedFileCount: ownership.unownedFileCount,
      multiplyOwnedFileCount: ownership.multiplyOwnedFileCount,
      crossModuleEdgeCount: graph.crossModuleEdgeCount,
      crossModuleCycleCount: graph.crossModuleCycleCount,
      stronglyConnectedComponentCount: graph.stronglyConnectedComponentCount,
      unresolvedImportCount: edges.filter((edge) => edge.to === null).length,
      // Every module carries dynamic-invocation risk in v1: import edges cannot observe reflective
      // or registry-mediated calls, so no module can be reported as free of it.
      dynamicInvocationRiskCount: modules.length
    },
    ...(coChange.window ? { coChangeDependencies: coChange.summaries, gitHistory: coChange.window } : {}),
    createdAt: input.createdAt,
    snapshotDigest: ""
  };
  const snapshot = { ...draft, snapshotDigest: moduleStatisticsSnapshotDigest(draft) };
  return {
    snapshot,
    structure: {
      snapshotDigest: snapshot.snapshotDigest,
      importEdges: edges,
      ownership,
      directionViolations: directionEvaluation?.violations ?? [],
      ...(lowCohesionFindings ? { lowCohesionFindings } : {}),
      ...(entrypointBypassFindings ? { entrypointBypassFindings } : {}),
      ...(unstableDependencyFindings ? { unstableDependencyFindings } : {}),
      ...(coChange.findings.length > 0 ? { coChangeCouplings: coChange.findings } : {}),
      ...(coChange.window ? { gitHistoryWindow: coChange.window } : {})
    }
  };
}

/**
 * The whole model, sorted: a relation or flow change is a model change and must move the digest.
 * Constraints join only when declared, so a model without any keeps its pre-constraint digest.
 */
export function modelDigest(model: NativeModel, constraints: DependencyConstraintV1[]): string {
  return digestJson({
    nodes: [...model.nodes].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    relations: [...model.relations].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    flows: [...(model.flows ?? [])].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    ...(constraints.length === 0 ? {} : { constraints: [...constraints].sort((left, right) => compare(left.id, right.id)) })
  } as unknown as Json);
}

/** Violations per source-file owner: a module's direction count is the edges its own files break. */
function countViolationsByNode(evaluation: DependencyConstraintEvaluationV1): Map<string, number> {
  const counts = new Map<string, number>();
  for (const violation of evaluation.violations) counts.set(violation.fromNode, (counts.get(violation.fromNode) ?? 0) + 1);
  return counts;
}

/**
 * Completes the producer's resolution: a bare workspace specifier is mapped through the owning
 * package's `exports` map, which is how this repository actually crosses module boundaries. The
 * adapter cannot do this (it has no manifest map) and dropping it would report `complete` coverage
 * over an edge set missing every cross-package import.
 */
function resolveEdges(
  importEdges: ModuleStatisticsImportEdgeV1[],
  workspacePackages: ModuleStatisticsWorkspacePackageV1[],
  tracked: Set<string>
): ModuleStatisticsImportEdgeV1[] {
  return importEdges
    .map((edge) => (edge.to !== null ? edge : { ...edge, to: resolveWorkspaceSpecifier(edge.specifier, workspacePackages, tracked) }))
    .sort((left, right) => (left.from < right.from ? -1 : left.from > right.from ? 1 : 0)
      || (left.specifier < right.specifier ? -1 : left.specifier > right.specifier ? 1 : 0));
}

/** `@scope/pkg/sub` -> that package's `exports["./sub"]`, as a repo-relative tracked path. */
export function resolveWorkspaceSpecifier(
  specifier: string,
  workspacePackages: ModuleStatisticsWorkspacePackageV1[],
  tracked: Set<string>
): string | null {
  for (const workspacePackage of workspacePackages) {
    if (specifier !== workspacePackage.name && !specifier.startsWith(`${workspacePackage.name}/`)) continue;
    const subpath = specifier === workspacePackage.name ? "." : `.${specifier.slice(workspacePackage.name.length)}`;
    const target = workspacePackage.exports[subpath];
    if (target === undefined) return null;
    const path = `${workspacePackage.root}/${target.replace(/^\.\//, "")}`;
    // An export pointing at a file the commit does not carry is not evidence of an edge.
    return tracked.has(path) ? path : null;
  }
  return null;
}

function buildModule(context: {
  node: NativeNode;
  ownership: OwnershipIndex;
  linesByPath: Map<string, number>;
  counts: ModuleGraphEdgeCounts;
  unresolvedImports: number;
  graphMeasured: boolean;
  /** `null` while no constraint is declared: without a declared direction nothing was measured. */
  directionViolationCount: number | null;
  testCoverage?: {
    testFileCount: number;
    observedTestEdges: number;
    testReachedFileCount: number;
    coverageStatus: "measured" | "partial" | "unknown";
  };
  cohesionFinding?: LowCohesionModuleFindingV1;
  entrypointBypassCount?: number;
  unstableDependencyCount?: number;
}): ModuleStatisticsV1 {
  const { node, ownership, linesByPath, counts, graphMeasured } = context;
  const source = nativeNodeSource(node);
  const include = source?.include ?? [];
  const footprintDeclared = include.length > 0;
  const files = (ownership.filesByNode.get(node.id) ?? []).map((path) => ({ path, lineCount: linesByPath.get(path) ?? 0 }));
  const ambiguousOwnership = files.some((file) => ownership.byPath.get(file.path)?.ambiguous === true);
  const instability = computeInstability(counts.fanIn, counts.fanOut);

  const draft: ModuleStatisticsV1 = {
    nodeId: node.id,
    nodeDigest: digestJson(node as unknown as Json),
    parentNodeId: node.parent ?? null,
    footprintDeclared,
    footprint: footprintDeclared
      ? {
        fileCount: files.length,
        lineCount: files.reduce((total, file) => total + file.lineCount, 0),
        sourceFilesDigest: digestJson(files as unknown as Json),
        includePatterns: include,
        excludePatterns: source?.exclude ?? []
      }
      : null,
    surfaces: {
      declaredEntrypoints: (source?.entrypoints ?? []).map((entrypoint) => entrypoint.id).sort(),
      // Observed surfaces need runtime or call-graph evidence the import graph does not carry.
      observedEntrypoints: [],
      lifecycleOwners: [],
      datastoreSubjects: [],
      ...(context.entrypointBypassCount !== undefined && context.entrypointBypassCount > 0
        ? { entrypointBypassCount: context.entrypointBypassCount }
        : {})
    },
    // A node that declared no footprint owns no files, so its graph was never measured; reporting
    // a zero-filled graph would claim an observation that did not happen.
    dependencyGraph: graphMeasured && footprintDeclared
      ? {
        ...counts,
        instability,
        directionViolationCount: context.directionViolationCount,
        ...(context.unstableDependencyCount !== undefined && context.unstableDependencyCount > 0
          ? { unstableDependencyCount: context.unstableDependencyCount }
          : {})
      }
      : null,
    ...(context.cohesionFinding
      ? {
        cohesion: {
          lowCohesionFileCount: context.cohesionFinding.files.length,
          measuredFileCount: context.cohesionFinding.measuredFileCount
        }
      }
      : {}),
    // The code facts list resolved call edges only; a call the index could not resolve is dropped, not
    // counted. Without that denominator the inbound boundary ratio is unknown, whatever tests reach.
    tests: {
      ...(context.testCoverage ?? { testFileCount: null, observedTestEdges: null, coverageStatus: "unknown" as const }),
      callerCoverage: null
    },
    uncertainty: {
      unresolvedImports: context.unresolvedImports,
      dynamicInvocation: "unknown",
      ambiguousOwnership
    },
    moduleDigest: ""
  };
  return { ...draft, moduleDigest: moduleStatisticsDigest(draft) };
}

/** Unresolved specifiers whose source file this node owns. A contested file counts for each claimant. */
function countUnresolvedImports(
  importEdges: ModuleStatisticsImportEdgeV1[],
  ownership: OwnershipIndex,
  nodeId: string
): number {
  return importEdges.filter((edge) => edge.to === null && (ownership.byPath.get(edge.from)?.owners ?? []).includes(nodeId)).length;
}

function reasonCodes(context: {
  coverage: EvidenceCoverageLevelV2;
  truncated: boolean;
  importNodeLimitExceeded: boolean;
  measurable: boolean;
  modules: ModuleStatisticsV1[];
  ownership: OwnershipIndex;
}): RefactorScaleReasonCode[] {
  // No producer attests the inbound call boundary yet; see `callerCoverage` in `buildModule`.
  const codes = new Set<RefactorScaleReasonCode>(["caller-coverage-unknown"]);
  if (!context.measurable) codes.add("code-facts-missing");
  if (context.truncated || context.coverage === "unknown") codes.add("code-facts-truncated");
  if (context.measurable && context.importNodeLimitExceeded) codes.add("code-facts-import-limit");
  if (context.modules.some((module) => !module.footprintDeclared)) codes.add("node-footprint-undeclared");
  if (context.ownership.multiplyOwnedFileCount > 0) codes.add("ownership-ambiguous");
  if (context.ownership.unownedFileCount > 0) codes.add("unowned-paths");
  return [...codes].sort();
}
