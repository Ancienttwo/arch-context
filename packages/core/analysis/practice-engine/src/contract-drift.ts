import { posix } from "node:path";
import {
  CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS,
  CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
  contractDriftFindingId,
  contractDriftPacketDigest,
  type ContractDriftFindingV1,
  type ContractDriftPacketV1,
  type DriftComparisonScope,
  type DriftFindingKind,
  type DriftLight,
  type DriftVisualLensKind,
  type IntentProfileV1,
  type IntentSeverity
} from "@archcontext/contracts";
import {
  matchesGlob,
  nativeNodeSource,
  type NativeModel,
  type NativeNode
} from "@archcontext/core/architecture-domain";
import {
  resolveOwnership,
  resolveWorkspaceSpecifier,
  type ModuleStatisticsWorkspacePackageV1
} from "@archcontext/core/module-statistics";
import type { CompiledIntentCatalog } from "@archcontext/core/practice-catalog";

export interface DiffHunkAttribution {
  hunkHeader: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  addedLines: number[];
  removedLines: number[];
}

export interface FileDiffAttribution {
  path: string;
  hunks: DiffHunkAttribution[];
}

export interface DriftImportFact {
  specifier: string;
  line: number;
  importedName: string | null;
  localName: string | null;
  isTypeOnly?: boolean;
}

export interface DriftDeclarationFact {
  name: string;
  qualifiedName: string;
  kind: string;
  startLine: number;
  endLine: number;
  isExported: boolean;
}

export interface DriftOccurrenceFact {
  calleeName: string;
  receiverName: string | null;
  kind: "calls" | "references";
  line: number;
}

export interface DriftAnalyzedFile {
  path: string;
  exists: boolean;
  untracked?: boolean;
  hunks: DiffHunkAttribution[];
  imports: DriftImportFact[];
  declarations: DriftDeclarationFact[];
  occurrences?: DriftOccurrenceFact[];
}

export interface ContractDriftEvaluationInput {
  compiledIntents: CompiledIntentCatalog;
  model: NativeModel;
  repositoryId: string;
  worktreePath: string;
  baseSha: string;
  headSha: string;
  comparisonScope: DriftComparisonScope;
  projectionFresh?: boolean;
  staleProjectionPaths?: readonly string[];
  changedFiles: readonly DriftAnalyzedFile[];
  allVisiblePaths: readonly string[];
  workspacePackages?: readonly ModuleStatisticsWorkspacePackageV1[];
}

const SQL_RECEIVER_NAMES = new Set(["db", "sqlite", "sql", "knex", "prisma", "pool", "client", "database", "stmt"]);
const SQL_CALL_NAMES = new Set(["prepare", "exec", "execute", "query", "raw", "run", "all"]);

/**
 * Parses unified diff (`git diff -U3`) output into pure structural line/hunk intervals ONLY.
 * Raw source lines (`+...`, `-...`), raw diff markers, and trailing `@@` function signatures are never stored.
 */
export function parseUnifiedDiffHunks(diffText: string): FileDiffAttribution[] {
  const byPath = new Map<string, DiffHunkAttribution[]>();
  let currentPath: string | null = null;
  let currentHunk: DiffHunkAttribution | null = null;
  let oldCursor = 0;
  let newCursor = 0;

  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      currentHunk = null;
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentPath = match ? match[2]! : null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentPath = null;
      } else if (target.startsWith("b/")) {
        currentPath = target.slice(2);
      }
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("index ") || line.startsWith("new file ") || line.startsWith("deleted file ")) {
      continue;
    }
    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch && currentPath) {
      const oldStart = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      oldCursor = oldStart;
      newCursor = newStart;
      const hunk: DiffHunkAttribution = {
        hunkHeader: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
        oldStart,
        oldCount,
        newStart,
        newCount,
        addedLines: [],
        removedLines: []
      };
      let list = byPath.get(currentPath);
      if (!list) {
        list = [];
        byPath.set(currentPath, list);
      }
      list.push(hunk);
      currentHunk = hunk;
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith("+")) {
      currentHunk.addedLines.push(newCursor);
      newCursor += 1;
    } else if (line.startsWith("-")) {
      currentHunk.removedLines.push(oldCursor);
      oldCursor += 1;
    } else if (line.startsWith(" ") || line === "") {
      oldCursor += 1;
      newCursor += 1;
    }
  }

  return [...byPath.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, hunks]) => ({ path, hunks }));
}

export function createModelParseFailureDriftPacket(input: {
  repositoryId: string;
  worktreePath: string;
  baseSha: string;
  headSha: string;
  comparisonScope: DriftComparisonScope;
  activeIntents?: { id: string; title: string }[];
  file: string;
  line: number;
  reason: string;
}): ContractDriftPacketV1 {
  const safeLine = Number.isSafeInteger(input.line) && input.line > 0 ? input.line : 1;
  const finding: ContractDriftFindingV1 = {
    id: contractDriftFindingId({
      profileId: "model-validation",
      invariantId: "MODEL_PARSE_FAILURE",
      kind: "model-parse-failure",
      file: input.file,
      addedLines: [safeLine],
      offendingSpecifier: "MODEL_PARSE_FAILURE"
    }),
    kind: "model-parse-failure",
    visualLens: "topology",
    affectedNodes: [],
    diffAttribution: {
      file: input.file,
      addedLines: [safeLine],
      offendingSpecifier: "MODEL_PARSE_FAILURE"
    },
    blastRadius: {
      upstreamCallers: [],
      downstreamTargets: []
    },
    humanSummary: `Architecture model file ${input.file} failed to parse at line ${safeLine} (${input.reason}).`,
    agentRepairDirective: {
      why: `MODEL_PARSE_FAILURE: .archcontext model declaration in ${input.file} line ${safeLine} is malformed (${input.reason}).`,
      howToFix: `Fix the YAML syntax or schema error in ${input.file} around line ${safeLine} and validate the model.`,
      verifyCommand: "archctx checkpoint --verify-green --json"
    },
    severity: "error"
  };

  const withoutDigest: Omit<ContractDriftPacketV1, "packetDigest"> = {
    schemaVersion: CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
    repositoryId: input.repositoryId,
    worktreePath: input.worktreePath,
    baseSha: input.baseSha,
    headSha: input.headSha,
    light: "red",
    autoExtinguishReady: false,
    activeIntents: [...(input.activeIntents ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
    blockers: [finding],
    advisories: [],
    provenance: {
      comparisonScope: input.comparisonScope,
      projectionFresh: true,
      filesEvaluated: 0,
      hunksEvaluated: 0
    }
  };
  return {
    ...withoutDigest,
    packetDigest: contractDriftPacketDigest(withoutDigest)
  };
}

export function evaluateContractDrift(input: ContractDriftEvaluationInput): ContractDriftPacketV1 {
  const projectionFresh = input.projectionFresh ?? true;
  const profileById = new Map<string, IntentProfileV1>(
    input.compiledIntents.activeProfiles.map((profile) => [profile.id, profile])
  );
  const visibleSet = new Set<string>([
    ...input.allVisiblePaths,
    ...input.changedFiles.filter((file) => file.exists).map((file) => file.path)
  ]);
  const workspacePackages = [...(input.workspacePackages ?? [])];
  const resolvedTargetsByKey = new Map<string, string | null>();
  const ownershipPaths = new Set<string>();
  for (const file of input.changedFiles) {
    ownershipPaths.add(file.path);
    for (const imp of file.imports) {
      const cacheKey = `${file.path}\0${imp.specifier}`;
      let resolved = resolvedTargetsByKey.get(cacheKey);
      if (resolved === undefined) {
        resolved = resolveTargetPath(file.path, imp.specifier, visibleSet, workspacePackages);
        resolvedTargetsByKey.set(cacheKey, resolved);
      }
      if (resolved !== null) ownershipPaths.add(resolved);
    }
  }
  const ownership = resolveOwnership(input.model.nodes, [...ownershipPaths].sort());
  const nodeById = new Map(input.model.nodes.map((node) => [node.id, node]));
  const parents = new Map<string, string | undefined>(input.model.nodes.map((node) => [node.id, node.parent]));
  const kinds = new Map(input.model.nodes.map((node) => [node.id, node.kind]));
  const baseLayerOrder =
    input.model.layers && input.model.layers.length > 0
      ? [...input.model.layers]
      : ["edge", "routes", "surfaces", "ui", "desktop", "shell", "effects", "application", "domain", "core", "store", "infra"];

  const ownerInfoForPath = (
    filePath: string
  ): { nodeId: string | null; capabilityId: string | null; layer: string | null } => {
    const resolved = ownership.byPath.get(filePath);
    if (!resolved || resolved.owners.length === 0) {
      return { nodeId: null, capabilityId: null, layer: inferLayerFromPath(filePath) };
    }
    const primaryOwner = resolved.owners[0]!;
    const capabilityId = owningCapability(primaryOwner, parents, kinds);
    const layer = resolveNodeLayer(primaryOwner, parents, nodeById) ?? inferLayerFromPath(filePath);
    return { nodeId: primaryOwner, capabilityId, layer };
  };

  // Precompute relation adjacency + flows for blast radius and cycle detection
  const declaredCapabilityPairs = new Set<string>();
  const upstreamByNode = new Map<string, Set<string>>();
  const downstreamByNode = new Map<string, Set<string>>();
  const relationAdj = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    let down = downstreamByNode.get(from);
    if (!down) {
      down = new Set();
      downstreamByNode.set(from, down);
    }
    down.add(to);
    let up = upstreamByNode.get(to);
    if (!up) {
      up = new Set();
      upstreamByNode.set(to, up);
    }
    up.add(from);
    let adj = relationAdj.get(from);
    if (!adj) {
      adj = new Set();
      relationAdj.set(from, adj);
    }
    adj.add(to);
  };

  const declaringRelationKinds: ReadonlySet<string> = new Set(CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS);
  for (const relation of input.model.relations) {
    addEdge(relation.source, relation.target);
    if (declaringRelationKinds.has(relation.kind)) {
      const fromCap = owningCapability(relation.source, parents, kinds) ?? relation.source;
      const toCap = owningCapability(relation.target, parents, kinds) ?? relation.target;
      declaredCapabilityPairs.add(`${fromCap}\0${toCap}`);
      addEdge(fromCap, toCap);
    }
  }

  for (const flow of input.model.flows ?? []) {
    const touchFlow = (nodeId: string) => {
      let up = upstreamByNode.get(nodeId);
      if (!up) {
        up = new Set();
        upstreamByNode.set(nodeId, up);
      }
      up.add(flow.id);
    };
    touchFlow(flow.capabilityId);
    if ("participants" in flow) {
      for (const participant of flow.participants) {
        touchFlow(participant.nodeId);
      }
    }
  }

  const blastRadiusFor = (affectedNodes: readonly string[], targetNodeId: string | null): ContractDriftFindingV1["blastRadius"] => {
    const upstream = new Set<string>();
    const downstream = new Set<string>();
    for (const nodeId of affectedNodes) {
      const cap = owningCapability(nodeId, parents, kinds);
      for (const candidate of cap ? [nodeId, cap] : [nodeId]) {
        for (const u of upstreamByNode.get(candidate) ?? []) {
          if (!affectedNodes.includes(u)) upstream.add(u);
        }
        for (const d of downstreamByNode.get(candidate) ?? []) {
          if (!affectedNodes.includes(d)) downstream.add(d);
        }
      }
    }
    if (targetNodeId) downstream.add(targetNodeId);
    return {
      upstreamCallers: [...upstream].sort(),
      downstreamTargets: [...downstream].sort()
    };
  };

  const entrypointsByCapability = new Map<string, Set<string>>();
  for (const node of input.model.nodes) {
    const entrypoints = nativeNodeSource(node)?.entrypoints ?? [];
    if (entrypoints.length === 0) continue;
    const capId = owningCapability(node.id, parents, kinds) ?? node.id;
    let set = entrypointsByCapability.get(capId);
    if (!set) {
      set = new Set<string>();
      entrypointsByCapability.set(capId, set);
    }
    for (const ep of entrypoints) set.add(ep.path);
  }

  const findingsById = new Map<string, ContractDriftFindingV1>();
  let totalHunks = 0;

  const pushFinding = (params: {
    profile: IntentProfileV1;
    invariantId: string;
    severity: IntentSeverity;
    kind: DriftFindingKind;
    visualLens: DriftVisualLensKind;
    affectedNodes: string[];
    file: string;
    addedLines: number[];
    offendingSpecifier: string | null;
    targetNodeId?: string | null;
    humanSummary: string;
    why: string;
    howToFix: string;
    verifyCommand?: string;
  }) => {
    const sortedAddedLines = [...new Set(params.addedLines.filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
    const affectedNodes = uniqueSorted(params.affectedNodes);
    const id = contractDriftFindingId({
      profileId: params.profile.id,
      invariantId: params.invariantId,
      kind: params.kind,
      file: params.file,
      addedLines: sortedAddedLines,
      offendingSpecifier: params.offendingSpecifier
    });
    if (findingsById.has(id)) return;
    findingsById.set(id, {
      id,
      kind: params.kind,
      visualLens: params.visualLens,
      affectedNodes,
      diffAttribution: {
        file: params.file,
        addedLines: sortedAddedLines,
        offendingSpecifier: params.offendingSpecifier
      },
      blastRadius: blastRadiusFor(affectedNodes, params.targetNodeId ?? null),
      humanSummary: params.humanSummary,
      agentRepairDirective: {
        why: params.why,
        howToFix: params.howToFix,
        verifyCommand: params.verifyCommand ?? "archctx checkpoint --verify-green --json"
      },
      profileId: params.profile.id,
      invariantId: params.invariantId,
      severity: params.severity
    });
  };

  for (const file of input.changedFiles) {
    totalHunks += file.hunks.length;
    if (!file.exists) continue;
    const owner = ownerInfoForPath(file.path);
    const affected = uniqueSorted([
      ...(owner.nodeId ? [owner.nodeId] : []),
      ...(owner.capabilityId ? [owner.capabilityId] : [])
    ]);

    const addedLineSet = new Set<number>();
    for (const hunk of file.hunks) {
      for (const line of hunk.addedLines) addedLineSet.add(line);
    }
    const lineIsTouched = (line: number) => file.hunks.length === 0 || addedLineSet.has(line);

    // 1. Forbidden runtime / telemetry / SQL / native addon imports & mutable singleton exports
    for (const rule of input.compiledIntents.forbiddenImports) {
      const profile = profileById.get(rule.profileId);
      if (!profile) continue;
      if (!matchesScope(file.path, rule.pathGlobs, [...rule.negativePathGlobs, ...rule.excludePathGlobs])) continue;

      for (const imp of file.imports) {
        if (!lineIsTouched(imp.line)) continue;
        const matchesExact = rule.specifiers.some(
          (spec) => imp.specifier === spec || imp.specifier.startsWith(`${spec}/`)
        );
        const matchesSuffix = rule.specifierSuffixes.some((suffix) => imp.specifier.endsWith(suffix));
        if (!matchesExact && !matchesSuffix) continue;

        const template = remediationFor(profile, rule.invariantId);
        pushFinding({
          profile,
          invariantId: rule.invariantId,
          severity: rule.severity,
          kind: "intent-forbidden-runtime-import",
          visualLens: "topology",
          affectedNodes: affected,
          file: file.path,
          addedLines: [imp.line],
          offendingSpecifier: imp.specifier,
          humanSummary: `${file.path} line ${imp.line} imported forbidden module "${imp.specifier}". ${template.human.summary}`,
          why: `Intent profile '${profile.id}' (${rule.invariantId}) forbids importing '${imp.specifier}' inside ${file.path}.`,
          howToFix: `${template.agent.directive} (Remove '${imp.specifier}' from ${file.path} line ${imp.line}.)`,
          verifyCommand: template.agent.verificationCommand
        });
      }

      if (rule.forbidMutableSingletonExports) {
        for (const decl of file.declarations) {
          if (!decl.isExported || decl.kind !== "variable") continue;
          const touched =
            file.hunks.length === 0 ||
            file.hunks.some((h) => h.addedLines.some((ln) => ln >= decl.startLine && ln <= decl.endLine));
          if (!touched) continue;
          const template = remediationFor(profile, rule.invariantId);
          pushFinding({
            profile,
            invariantId: rule.invariantId,
            severity: rule.severity,
            kind: "intent-forbidden-runtime-import",
            visualLens: "topology",
            affectedNodes: affected,
            file: file.path,
            addedLines: [decl.startLine],
            offendingSpecifier: `export let ${decl.name}`,
            humanSummary: `${file.path} line ${decl.startLine} exports mutable process-level singleton "${decl.name}". ${template.human.summary}`,
            why: `Intent profile '${profile.id}' forbids mutable module-scope singleton exports ('export let ${decl.name}') in stateless runtimes.`,
            howToFix: `Replace mutable exported state '${decl.name}' in ${file.path} with per-request arguments or an injected state port.`,
            verifyCommand: template.agent.verificationCommand
          });
        }
      }

      if (rule.forbidDirectSqlCalls && file.occurrences) {
        for (const occ of file.occurrences) {
          if (!lineIsTouched(occ.line)) continue;
          const isSqlReceiver = occ.receiverName !== null && SQL_RECEIVER_NAMES.has(occ.receiverName.toLowerCase());
          const isSqlCall = SQL_CALL_NAMES.has(occ.calleeName.toLowerCase());
          if (!isSqlReceiver || !isSqlCall) continue;
          const spec = `${occ.receiverName}.${occ.calleeName}`;
          const template = remediationFor(profile, rule.invariantId);
          pushFinding({
            profile,
            invariantId: rule.invariantId,
            severity: rule.severity,
            kind: "intent-forbidden-runtime-import",
            visualLens: "topology",
            affectedNodes: affected,
            file: file.path,
            addedLines: [occ.line],
            offendingSpecifier: spec,
            humanSummary: `${file.path} line ${occ.line} executed direct SQL call "${spec}" inside route/UI layer.`,
            why: `Intent profile '${profile.id}' forbids direct SQL execution ('${spec}') outside the store layer.`,
            howToFix: template.agent.directive,
            verifyCommand: template.agent.verificationCommand
          });
        }
      }
    }

    // 2. Layer direction & cross-layer cycle detection
    for (const rule of input.compiledIntents.layerRules) {
      const profile = profileById.get(rule.profileId);
      if (!profile) continue;
      if (!matchesScope(file.path, rule.pathGlobs, rule.negativePathGlobs)) continue;
      const order = rule.layerOrder ?? baseLayerOrder;
      const fromRank = owner.layer ? order.indexOf(owner.layer) : -1;

      for (const imp of file.imports) {
        if (imp.isTypeOnly || !lineIsTouched(imp.line)) continue;
        const targetPath = resolveTargetPathCached(file.path, imp.specifier, visibleSet, workspacePackages, resolvedTargetsByKey);
        if (!targetPath) continue;
        const targetOwner = ownerInfoForPath(targetPath);

        if (fromRank >= 0 && targetOwner.layer) {
          const toRank = order.indexOf(targetOwner.layer);
          if (toRank >= 0 && fromRank > toRank) {
            const template = remediationFor(profile, rule.invariantId);
            pushFinding({
              profile,
              invariantId: rule.invariantId,
              severity: rule.severity,
              kind: "layer-direction",
              visualLens: "layers",
              affectedNodes: affected,
              file: file.path,
              addedLines: [imp.line],
              offendingSpecifier: imp.specifier,
              targetNodeId: targetOwner.capabilityId ?? targetOwner.nodeId,
              humanSummary: `${file.path} (${owner.layer}) line ${imp.line} imported higher layer ${targetOwner.layer} (${targetPath}), violating ${order.join(" -> ")}.`,
              why: `Layer '${owner.layer}' cannot import '${targetOwner.layer}' under intent '${profile.id}'.`,
              howToFix: template.agent.directive,
              verifyCommand: template.agent.verificationCommand
            });
          }
        }

        const fromUnit = owner.capabilityId ?? owner.nodeId;
        const toUnit = targetOwner.capabilityId ?? targetOwner.nodeId;
        if (rule.forbidNewCycles && fromUnit && toUnit && fromUnit !== toUnit) {
          if (canReach(relationAdj, toUnit, fromUnit)) {
            const template = remediationFor(profile, rule.invariantId);
            pushFinding({
              profile,
              invariantId: rule.invariantId,
              severity: rule.severity,
              kind: "new-cycle",
              visualLens: "topology",
              affectedNodes: uniqueSorted([...affected, toUnit]),
              file: file.path,
              addedLines: [imp.line],
              offendingSpecifier: imp.specifier,
              targetNodeId: toUnit,
              humanSummary: `${file.path} line ${imp.line} created a cross-layer cycle between ${fromUnit} and ${toUnit}.`,
              why: `Import '${imp.specifier}' closes a dependency cycle ${fromUnit} -> ${toUnit} ->* ${fromUnit}.`,
              howToFix: template.agent.directive,
              verifyCommand: template.agent.verificationCommand
            });
          }
        }
      }
    }

    // 3. Topology / entrypoint / relation contract breaks
    for (const rule of input.compiledIntents.topologyConstraints) {
      const profile = profileById.get(rule.profileId);
      if (!profile) continue;
      if (!matchesScope(file.path, rule.pathGlobs, rule.negativePathGlobs)) continue;

      for (const imp of file.imports) {
        if (imp.isTypeOnly || !lineIsTouched(imp.line)) continue;
        const targetPath = resolveTargetPathCached(file.path, imp.specifier, visibleSet, workspacePackages, resolvedTargetsByKey);
        if (!targetPath) continue;
        const targetOwner = ownerInfoForPath(targetPath);
        if (!targetOwner.capabilityId || !owner.capabilityId || targetOwner.capabilityId === owner.capabilityId) continue;

        const targetEntrypoints = entrypointsByCapability.get(targetOwner.capabilityId);
        if (rule.kind === "forbid_cross_capability_internal_import" && targetEntrypoints && !targetEntrypoints.has(targetPath)) {
          const template = remediationFor(profile, rule.invariantId);
          pushFinding({
            profile,
            invariantId: rule.invariantId,
            severity: rule.severity,
            kind: "flow-contract-break",
            visualLens: "topology",
            affectedNodes: affected,
            file: file.path,
            addedLines: [imp.line],
            offendingSpecifier: imp.specifier,
            targetNodeId: targetOwner.capabilityId,
            humanSummary: `${file.path} line ${imp.line} bypassed ${targetOwner.capabilityId}'s declared entrypoint and imported internal module ${targetPath}.`,
            why: `Cross-capability import targets internal path '${targetPath}' instead of a declared entrypoint.`,
            howToFix: template.agent.directive,
            verifyCommand: template.agent.verificationCommand
          });
        } else if (
          rule.kind === "require_explicit_entrypoint" &&
          rule.requireDeclaredRelation &&
          !declaredCapabilityPairs.has(`${owner.capabilityId}\0${targetOwner.capabilityId}`)
        ) {
          const template = remediationFor(profile, rule.invariantId);
          pushFinding({
            profile,
            invariantId: rule.invariantId,
            severity: rule.severity,
            kind: "flow-contract-break",
            visualLens: "sequence",
            affectedNodes: affected,
            file: file.path,
            addedLines: [imp.line],
            offendingSpecifier: imp.specifier,
            targetNodeId: targetOwner.capabilityId,
            humanSummary: `${file.path} line ${imp.line} added undeclared dependency from ${owner.capabilityId} to ${targetOwner.capabilityId}.`,
            why: `Capability relation ${owner.capabilityId} -> ${targetOwner.capabilityId} is not declared in .archcontext/model.`,
            howToFix: template.agent.directive,
            verifyCommand: template.agent.verificationCommand
          });
        }
      }
    }

    // 4. Contract-first schema co-evolution advisories / checks
    for (const rule of input.compiledIntents.contractRules) {
      const profile = profileById.get(rule.profileId);
      if (!profile) continue;
      if (!matchesScope(file.path, rule.surfacePathGlobs, [])) continue;
      const contractChanged = input.changedFiles.some((changed) =>
        matchesScope(changed.path, rule.contractPathGlobs, [])
      );
      if (contractChanged) continue;
      const exportedChanges = file.declarations.filter((decl) => {
        if (!decl.isExported) return false;
        if (file.hunks.length === 0) return true;
        return file.hunks.some((h) => h.addedLines.some((ln) => ln >= decl.startLine && ln <= decl.endLine));
      });
      if (exportedChanges.length === 0) continue;

      const template = remediationFor(profile, rule.invariantId);
      const addedLines = exportedChanges.map((d) => d.startLine);
      pushFinding({
        profile,
        invariantId: rule.invariantId,
        severity: rule.severity,
        kind: "flow-contract-break",
        visualLens: "sequence",
        affectedNodes: affected,
        file: file.path,
        addedLines,
        offendingSpecifier: exportedChanges[0]!.name,
        humanSummary: `${file.path} modified exported API symbol "${exportedChanges[0]!.name}" without a matching contract/schema update.`,
        why: `Public export '${exportedChanges[0]!.name}' changed in ${file.path} without updating contract/schema artifacts.`,
        howToFix: template.agent.directive,
        verifyCommand: template.agent.verificationCommand
      });
    }
  }

  // 5. Projection freshness check
  if (!projectionFresh) {
    const staleFile = input.staleProjectionPaths?.[0] ?? ".archcontext/manifest.yaml";
    const id = contractDriftFindingId({
      profileId: "projection-freshness",
      invariantId: "projection-stale",
      kind: "projection-stale",
      file: staleFile,
      addedLines: [1],
      offendingSpecifier: "projection-stale"
    });
    if (!findingsById.has(id)) {
      findingsById.set(id, {
        id,
        kind: "projection-stale",
        visualLens: "topology",
        affectedNodes: [],
        diffAttribution: {
          file: staleFile,
          addedLines: [1],
          offendingSpecifier: "projection-stale"
        },
        blastRadius: {
          upstreamCallers: [],
          downstreamTargets: []
        },
        humanSummary: `Committed architecture documentation projections are out of date (${staleFile}).`,
        agentRepairDirective: {
          why: "Auto-extinguish requires committed projections to be fresh alongside clean intent checks.",
          howToFix: "Refresh projections with `archctx projection apply --approved` and re-run verification.",
          verifyCommand: "archctx checkpoint --verify-green --json"
        },
        severity: "error"
      });
    }
  }

  const allFindings = [...findingsById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const blockers = allFindings.filter((item) => item.severity === "error" || item.severity === "critical");
  const advisories = allFindings.filter((item) => item.severity !== "error" && item.severity !== "critical");
  const autoExtinguishReady = blockers.length === 0 && projectionFresh;
  const light: DriftLight = blockers.length > 0 ? "red" : advisories.length > 0 || !projectionFresh ? "yellow" : "green";

  const withoutDigest: Omit<ContractDriftPacketV1, "packetDigest"> = {
    schemaVersion: CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
    repositoryId: input.repositoryId,
    worktreePath: input.worktreePath,
    baseSha: input.baseSha,
    headSha: input.headSha,
    light,
    autoExtinguishReady,
    activeIntents: [...input.compiledIntents.activeProfiles]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((profile) => ({ id: profile.id, title: profile.title })),
    blockers,
    advisories,
    provenance: {
      comparisonScope: input.comparisonScope,
      projectionFresh,
      filesEvaluated: input.changedFiles.length,
      hunksEvaluated: totalHunks
    }
  };

  return {
    ...withoutDigest,
    packetDigest: contractDriftPacketDigest(withoutDigest)
  };
}

function canReach(adj: ReadonlyMap<string, ReadonlySet<string>>, from: string, target: string): boolean {
  if (from === target) return true;
  const visited = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function remediationFor(profile: IntentProfileV1, invariantId: string) {
  const override = profile.remediationTemplates.byInvariant?.[invariantId];
  return {
    agent: {
      directive: override?.agent?.directive ?? profile.remediationTemplates.agent.directive,
      verificationCommand: override?.agent?.verificationCommand ?? profile.remediationTemplates.agent.verificationCommand
    },
    human: {
      summary: override?.human?.summary ?? profile.remediationTemplates.human.summary,
      rationale: override?.human?.rationale ?? profile.remediationTemplates.human.rationale,
      tradeOff: override?.human?.tradeOff ?? profile.remediationTemplates.human.tradeOff
    }
  };
}

function matchesScope(filePath: string, includes: readonly string[], excludes: readonly string[]): boolean {
  if (excludes.some((glob) => matchesGlob(filePath, glob))) return false;
  if (includes.length === 0) return true;
  return includes.some((glob) => matchesGlob(filePath, glob));
}

function owningCapability(
  nodeId: string,
  parents: ReadonlyMap<string, string | undefined>,
  kinds: ReadonlyMap<string, string>
): string | null {
  let cursor: string | undefined = nodeId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    if (kinds.get(cursor) === "capability") return cursor;
    cursor = parents.get(cursor);
  }
  return null;
}

function resolveNodeLayer(
  nodeId: string,
  parents: ReadonlyMap<string, string | undefined>,
  nodeById: ReadonlyMap<string, NativeNode>
): string | null {
  let cursor: string | undefined = nodeId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = nodeById.get(cursor);
    if (node?.layer) return node.layer;
    cursor = parents.get(cursor);
  }
  return null;
}

function inferLayerFromPath(filePath: string): string | null {
  const parts = filePath.split("/");
  for (const segment of parts) {
    if (
      segment === "edge" ||
      segment === "routes" ||
      segment === "surfaces" ||
      segment === "ui" ||
      segment === "desktop" ||
      segment === "shell" ||
      segment === "effects" ||
      segment === "application" ||
      segment === "domain" ||
      segment === "core" ||
      segment === "store" ||
      segment === "infra"
    ) {
      return segment;
    }
  }
  return null;
}

function resolveTargetPathCached(
  fromPath: string,
  specifier: string,
  visibleSet: Set<string>,
  workspacePackages: readonly ModuleStatisticsWorkspacePackageV1[],
  cache: Map<string, string | null>
): string | null {
  const key = `${fromPath}\0${specifier}`;
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const resolved = resolveTargetPath(fromPath, specifier, visibleSet, workspacePackages);
  cache.set(key, resolved);
  return resolved;
}

function resolveTargetPath(
  fromPath: string,
  specifier: string,
  visibleSet: Set<string>,
  workspacePackages: readonly ModuleStatisticsWorkspacePackageV1[]
): string | null {
  if (specifier.startsWith(".")) {
    const base = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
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
      if (visibleSet.has(candidate)) return candidate;
    }
    return null;
  }
  if (workspacePackages.length > 0) {
    const workspaceResolved = resolveWorkspaceSpecifier(specifier, [...workspacePackages], visibleSet);
    if (workspaceResolved !== null) return workspaceResolved;
  }
  return null;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}
