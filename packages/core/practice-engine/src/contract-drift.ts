import { posix } from "node:path";
import {
  CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS,
  CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
  contractDriftItemId,
  contractDriftPacketDigest,
  type ContractDriftItemV1,
  type ContractDriftPacketV1,
  type DriftLight,
  type DriftVerdict,
  type IntentInvariantKind,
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

export interface ParsedDiffFileHunks {
  path: string;
  hunks: DiffHunkAttribution[];
}

export interface DriftImportFact {
  specifier: string;
  line: number;
  importedName?: string | null;
  localName?: string | null;
  isTypeOnly?: boolean;
}

export interface DriftDeclarationFact {
  name: string;
  qualifiedName: string;
  kind: string;
  startLine: number;
  endLine: number;
  isExported?: boolean;
}

export interface DriftAnalyzedFile {
  path: string;
  exists: boolean;
  untracked?: boolean;
  hunks: readonly DiffHunkAttribution[];
  imports: readonly DriftImportFact[];
  declarations: readonly DriftDeclarationFact[];
}

export interface ContractDriftEvaluationInput {
  compiledIntents: CompiledIntentCatalog;
  model: NativeModel;
  scope: {
    kind: "changed-paths" | "diff" | "repository";
    paths: readonly string[];
    baseRef: string | null;
    comparisonMode: "head-to-worktree" | "base-to-worktree" | "changed-paths";
  };
  changedFiles: readonly DriftAnalyzedFile[];
  allVisiblePaths: readonly string[];
  workspacePackages?: readonly ModuleStatisticsWorkspacePackageV1[];
}

const SEVERITY_ORDER: Readonly<Record<IntentSeverity, number>> = {
  critical: 0,
  error: 1,
  warning: 2,
  notice: 3
};

/**
 * Pure parser for `git diff -U3` output. Extracts strictly numeric hunk headers (`@@ -a,b +c,d @@`)
 * and 1-based added/removed line coordinates, stripping all raw source text and trailing context.
 */
export function parseUnifiedDiffHunks(diffText: string): ParsedDiffFileHunks[] {
  const byPath = new Map<string, DiffHunkAttribution[]>();
  let currentPath: string | null = null;
  let currentHunk: DiffHunkAttribution | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      currentHunk = null;
      const match = /^diff --git a\/.+ b\/(.+)$/.exec(rawLine);
      currentPath = match ? unquoteGitPath(match[1]!) : null;
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      currentHunk = null;
      const target = rawLine.slice(4).trim();
      if (target === "/dev/null") {
        currentPath = null;
      } else {
        const cleaned = unquoteGitPath(target.startsWith("b/") ? target.slice(2) : target);
        currentPath = cleaned;
      }
      continue;
    }
    if (rawLine.startsWith("--- ") || rawLine.startsWith("index ") || rawLine.startsWith("new file ") || rawLine.startsWith("deleted file ")) {
      continue;
    }
    if (rawLine.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (!match || !currentPath) {
        currentHunk = null;
        continue;
      }
      const oldStart = Number(match[1]);
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      currentHunk = {
        hunkHeader: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
        oldStart,
        oldCount,
        newStart,
        newCount,
        addedLines: [],
        removedLines: []
      };
      oldLine = oldStart;
      newLine = newStart;
      const list = byPath.get(currentPath) ?? [];
      list.push(currentHunk);
      byPath.set(currentPath, list);
      continue;
    }
    if (!currentHunk) continue;
    if (rawLine.startsWith("+")) {
      currentHunk.addedLines.push(newLine);
      newLine += 1;
    } else if (rawLine.startsWith("-")) {
      currentHunk.removedLines.push(oldLine);
      oldLine += 1;
    } else if (rawLine.startsWith(" ")) {
      oldLine += 1;
      newLine += 1;
    }
  }

  return [...byPath.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, hunks]) => ({ path, hunks }));
}

export function evaluateContractDrift(input: ContractDriftEvaluationInput): ContractDriftPacketV1 {
  const activeProfiles = input.compiledIntents.activeProfiles;
  const profileById = new Map(activeProfiles.map((profile) => [profile.id, profile]));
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
  const layersOrder = input.model.layers ?? [];

  const ownersOf = (path: string): string[] => ownership.byPath.get(path)?.owners ?? [];
  const capabilityOfNode = (nodeId: string): string | null => {
    let cur: string | undefined = nodeId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (kinds.get(cur) === "capability") return cur;
      cur = parents.get(cur);
    }
    return null;
  };
  const capabilitiesOfPath = (path: string): string[] =>
    uniqueSorted(ownersOf(path).map(capabilityOfNode).filter((id): id is string => id !== null));

  const declaredCapabilityPairs = new Set<string>();
  const declaringKinds = new Set<string>(CAPABILITY_DEPENDENCY_DECLARING_RELATION_KINDS);
  for (const rel of input.model.relations) {
    if (!declaringKinds.has(rel.kind)) continue;
    const fromCap = capabilityOfNode(rel.source);
    const toCap = capabilityOfNode(rel.target);
    if (fromCap && toCap) declaredCapabilityPairs.add(`${fromCap}->${toCap}`);
  }

  const entrypointPathsByCapability = new Map<string, Set<string>>();
  for (const node of input.model.nodes) {
    const cap = capabilityOfNode(node.id);
    if (!cap) continue;
    const entrypoints = nativeNodeSource(node)?.entrypoints ?? [];
    if (entrypoints.length === 0) continue;
    const set = entrypointPathsByCapability.get(cap) ?? new Set<string>();
    for (const entry of entrypoints) set.add(entry.path);
    entrypointPathsByCapability.set(cap, set);
  }

  const itemsById = new Map<string, ContractDriftItemV1>();
  const pushItem = (item: ContractDriftItemV1) => {
    if (!itemsById.has(item.driftId)) itemsById.set(item.driftId, item);
  };

  let hunksEvaluated = 0;
  const changedPathsSet = new Set<string>([
    ...input.scope.paths,
    ...input.changedFiles.map((file) => file.path)
  ]);

  for (const file of input.changedFiles) {
    hunksEvaluated += file.hunks.length;
    if (!file.exists) continue;
    const fileOwners = ownersOf(file.path);
    const fileCapabilities = capabilitiesOfPath(file.path);

    // 1. forbid_io_in_pure_core
    for (const rule of input.compiledIntents.forbiddenImports) {
      const profile = profileById.get(rule.profileId);
      if (!profile) continue;
      if (!fileMatchesProfileRule(file.path, fileOwners, nodeById, profile, rule.pathGlobs, rule.negativePathGlobs)) {
        continue;
      }
      for (const imp of importsInChangedScope(file, input.scope.comparisonMode)) {
        if (!matchesForbiddenSpecifier(imp.specifier, rule.specifiers)) continue;
        const hunk = hunkForLine(file, imp.line);
        const symbolName = imp.localName ?? imp.importedName ?? enclosingSymbolName(file.declarations, imp.line);
        const item = buildDriftItem({
          profile,
          invariantId: rule.invariantId,
          invariantKind: "forbid_io_in_pure_core",
          severity: rule.severity,
          affectedNodeIds: fileOwners,
          file: file.path,
          lineStart: imp.line,
          lineEnd: imp.line,
          hunk,
          symbol: symbolName ?? undefined,
          offendingSpecifiers: [imp.specifier],
          offendingSymbols: symbolName ? [symbolName] : [],
          changeSummary: `Import of forbidden specifier "${imp.specifier}" at line ${imp.line}`,
          diagramKind: "ast_relation",
          diagram: buildIoVisualLens(file.path, imp.line, imp.specifier)
        });
        pushItem(item);
      }
    }

    // 2. layer_direction + 3. topology constraints
    const importsToCheck = importsInChangedScope(file, input.scope.comparisonMode);
    for (const imp of importsToCheck) {
      const targetPath = resolveTargetPath(file.path, imp.specifier, visibleSet, workspacePackages);
      if (!targetPath) continue;
      const targetOwners = ownersOf(targetPath);
      const targetCapabilities = capabilitiesOfPath(targetPath);
      const hunk = hunkForLine(file, imp.line);
      const symbolName = imp.localName ?? imp.importedName ?? enclosingSymbolName(file.declarations, imp.line);

      // 2. layer_direction
      if (layersOrder.length > 0 && fileOwners.length > 0 && targetOwners.length > 0) {
        for (const rule of input.compiledIntents.layerRules) {
          const profile = profileById.get(rule.profileId);
          if (!profile) continue;
          if (!fileMatchesProfileRule(file.path, fileOwners, nodeById, profile, rule.pathGlobs, rule.negativePathGlobs)) {
            continue;
          }
          for (const fromOwner of fileOwners) {
            const fromLayer = nodeById.get(fromOwner)?.layer;
            if (!fromLayer) continue;
            const fromRank = layersOrder.indexOf(fromLayer);
            if (fromRank < 0) continue;
            for (const toOwner of targetOwners) {
              const toLayer = nodeById.get(toOwner)?.layer;
              if (!toLayer) continue;
              const toRank = layersOrder.indexOf(toLayer);
              if (toRank < 0 || fromRank <= toRank) continue;
              pushItem(
                buildDriftItem({
                  profile,
                  invariantId: rule.invariantId,
                  invariantKind: "layer_direction",
                  severity: rule.severity,
                  affectedNodeIds: uniqueSorted([fromOwner, toOwner]),
                  file: file.path,
                  lineStart: imp.line,
                  lineEnd: imp.line,
                  hunk,
                  symbol: symbolName ?? undefined,
                  offendingSpecifiers: [imp.specifier],
                  offendingSymbols: symbolName ? [symbolName] : [],
                  changeSummary: `Upward layer dependency ${fromOwner} (${fromLayer}) -> ${toOwner} (${toLayer}) at line ${imp.line}`,
                  diagramKind: "mermaid_flow",
                  diagram: buildLayerVisualLens(fromOwner, fromLayer, toOwner, toLayer)
                })
              );
            }
          }
        }
      }

      // 3. forbid_cross_capability_internal_import & require_explicit_entrypoint
      if (fileCapabilities.length > 0 && targetCapabilities.length > 0) {
        for (const fromCap of fileCapabilities) {
          for (const toCap of targetCapabilities) {
            if (fromCap === toCap) continue;
            const entrypoints = entrypointPathsByCapability.get(toCap);
            const bypassesDeclaredEntrypoint = entrypoints !== undefined && entrypoints.size > 0 && !entrypoints.has(targetPath);
            const looksInternal = /(?:^|\/)(?:_?internal|private)\//.test(targetPath);
            const relationDeclared = declaredCapabilityPairs.has(`${fromCap}->${toCap}`);

            for (const rule of input.compiledIntents.topologyConstraints) {
              const profile = profileById.get(rule.profileId);
              if (!profile) continue;
              if (!fileMatchesProfileRule(file.path, fileOwners, nodeById, profile, rule.pathGlobs, rule.negativePathGlobs)) {
                continue;
              }
              if (rule.kind === "forbid_cross_capability_internal_import" && (bypassesDeclaredEntrypoint || looksInternal)) {
                pushItem(
                  buildDriftItem({
                    profile,
                    invariantId: rule.invariantId,
                    invariantKind: "forbid_cross_capability_internal_import",
                    severity: rule.severity,
                    affectedNodeIds: uniqueSorted([fromCap, toCap]),
                    file: file.path,
                    lineStart: imp.line,
                    lineEnd: imp.line,
                    hunk,
                    symbol: symbolName ?? undefined,
                    offendingSpecifiers: [imp.specifier],
                    offendingSymbols: symbolName ? [symbolName] : [],
                    changeSummary: `Cross-capability import from ${fromCap} into internal module ${targetPath} of ${toCap} at line ${imp.line}`,
                    diagramKind: "mermaid_flow",
                    diagram: buildCrossCapVisualLens(fromCap, toCap, targetPath, "bypasses entrypoint")
                  })
                );
              }
              if (
                rule.kind === "require_explicit_entrypoint" &&
                (bypassesDeclaredEntrypoint || (rule.requireDeclaredRelation && !relationDeclared))
              ) {
                const reason = bypassesDeclaredEntrypoint
                  ? `bypasses declared entrypoint for ${toCap}`
                  : `missing declared model relation ${fromCap} -> ${toCap}`;
                pushItem(
                  buildDriftItem({
                    profile,
                    invariantId: rule.invariantId,
                    invariantKind: "require_explicit_entrypoint",
                    severity: rule.severity,
                    affectedNodeIds: uniqueSorted([fromCap, toCap]),
                    file: file.path,
                    lineStart: imp.line,
                    lineEnd: imp.line,
                    hunk,
                    symbol: symbolName ?? undefined,
                    offendingSpecifiers: [imp.specifier],
                    offendingSymbols: symbolName ? [symbolName] : [],
                    changeSummary: `Cross-capability import ${fromCap} -> ${toCap} (${reason}) at line ${imp.line}`,
                    diagramKind: "mermaid_flow",
                    diagram: buildCrossCapVisualLens(fromCap, toCap, targetPath, bypassesDeclaredEntrypoint ? "entrypoint bypass" : "undeclared relation")
                  })
                );
              }
            }
          }
        }
      }
    }

    // 4. require_contract_schema_update
    for (const rule of input.compiledIntents.contractRules) {
      const profile = profileById.get(rule.profileId);
      if (!profile) continue;
      if (!rule.surfacePathGlobs.some((glob) => matchesGlob(file.path, glob))) continue;
      const contractUpdated = [...changedPathsSet].some((changedPath) =>
        rule.contractPathGlobs.some((glob) => matchesGlob(changedPath, glob))
      );
      if (contractUpdated) continue;
      const exportedDecls = declarationsInChangedScope(file, input.scope.comparisonMode).filter(
        (decl) => decl.isExported !== false
      );
      if (exportedDecls.length === 0) continue;
      const primary = exportedDecls[0]!;
      const hunk = hunkForLine(file, primary.startLine);
      pushItem(
        buildDriftItem({
          profile,
          invariantId: rule.invariantId,
          invariantKind: "require_contract_schema_update",
          severity: rule.severity,
          affectedNodeIds: fileOwners,
          file: file.path,
          lineStart: primary.startLine,
          lineEnd: Math.max(primary.startLine, primary.endLine),
          hunk,
          symbol: primary.qualifiedName,
          offendingSpecifiers: [],
          offendingSymbols: exportedDecls.map((decl) => decl.qualifiedName),
          changeSummary: `Exported surface declaration "${primary.qualifiedName}" modified without paired contract/schema update`,
          diagramKind: "mermaid_flow",
          diagram: buildContractVisualLens(file.path, primary.startLine, primary.qualifiedName)
        })
      );
    }
  }

  const items = [...itemsById.values()].sort(
    (left, right) =>
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
      left.location.file.localeCompare(right.location.file) ||
      left.location.lineStart - right.location.lineStart ||
      left.driftId.localeCompare(right.driftId)
  );
  const blocking = items.filter((item) => item.blocking).length;
  const warning = items.filter((item) => !item.blocking && item.severity === "warning").length;
  const notice = items.filter((item) => !item.blocking && item.severity === "notice").length;
  const verdict: DriftVerdict = items.length === 0 ? "clean" : "drift_detected";
  const light: DriftLight = blocking > 0 ? "red" : items.length > 0 ? "yellow" : "green";

  const body: Omit<ContractDriftPacketV1, "packetDigest"> = {
    schemaVersion: CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
    scope: {
      kind: input.scope.kind,
      paths: uniqueSorted(input.scope.paths),
      baseRef: input.scope.baseRef,
      comparisonMode: input.scope.comparisonMode
    },
    profilesApplied: activeProfiles.map((profile) => profile.id),
    verdict,
    light,
    summary: {
      total: items.length,
      blocking,
      warning,
      notice,
      filesEvaluated: input.changedFiles.length,
      hunksEvaluated
    },
    items
  };

  return {
    ...body,
    packetDigest: contractDriftPacketDigest(body)
  };
}

function buildDriftItem(input: {
  profile: IntentProfileV1;
  invariantId: string;
  invariantKind: IntentInvariantKind;
  severity: IntentSeverity;
  affectedNodeIds: string[];
  file: string;
  lineStart: number;
  lineEnd: number;
  hunk: DiffHunkAttribution;
  symbol?: string;
  offendingSpecifiers: string[];
  offendingSymbols: string[];
  changeSummary: string;
  diagramKind: "mermaid_flow" | "ast_relation";
  diagram: string;
}): ContractDriftItemV1 {
  const invariant = input.profile.invariants.find((entry) => entry.id === input.invariantId)!;
  const override =
    input.profile.remediationTemplates.byInvariant?.[input.invariantId] ??
    input.profile.remediationTemplates.byInvariant?.[input.invariantKind];
  const agentDirective = (override?.agent?.directive ?? input.profile.remediationTemplates.agent.directive).replaceAll(
    "<file>",
    input.file
  );
  const verificationCommand = (
    override?.agent?.verificationCommand ?? input.profile.remediationTemplates.agent.verificationCommand
  ).replaceAll("<file>", input.file);
  const humanSummary = override?.human?.summary ?? input.profile.remediationTemplates.human.summary;
  const humanRationale = override?.human?.rationale ?? input.profile.remediationTemplates.human.rationale;
  const humanTradeOff = override?.human?.tradeOff ?? input.profile.remediationTemplates.human.tradeOff;

  const specifiers = uniqueSorted(input.offendingSpecifiers);
  const symbols = uniqueSorted(input.offendingSymbols);
  const driftId = contractDriftItemId({
    profileId: input.profile.id,
    invariantId: input.invariantId,
    file: input.file,
    lineStart: input.lineStart,
    lineEnd: input.lineEnd,
    offendingSpecifiers: specifiers,
    offendingSymbols: symbols
  });

  return {
    driftId,
    profileId: input.profile.id,
    invariantId: input.invariantId,
    invariantKind: input.invariantKind,
    severity: input.severity,
    blocking: input.severity === "error" || input.severity === "critical",
    affectedNodeIds: uniqueSorted(input.affectedNodeIds),
    location: {
      file: input.file,
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      hunkHeader: input.hunk.hunkHeader,
      ...(input.symbol ? { symbol: input.symbol } : {})
    },
    diffSlice: {
      hunkHeader: input.hunk.hunkHeader,
      addedLines: input.hunk.addedLines,
      removedLines: input.hunk.removedLines,
      offendingSpecifiers: specifiers,
      offendingSymbols: symbols,
      changeSummary: input.changeSummary
    },
    violatedIntent: {
      profileId: input.profile.id,
      rule: invariant.id,
      description: invariant.description
    },
    forAgent: {
      directive: agentDirective,
      targetPaths: [input.file],
      verificationCommand
    },
    forHuman: {
      summary: humanSummary,
      rationale: humanRationale,
      tradeOff: humanTradeOff
    },
    visualLens: {
      kind: input.diagramKind,
      diagram: input.diagram
    }
  };
}

function fileMatchesProfileRule(
  filePath: string,
  fileOwners: readonly string[],
  nodeById: ReadonlyMap<string, NativeNode>,
  profile: IntentProfileV1,
  pathGlobs: readonly string[],
  negativePathGlobs: readonly string[]
): boolean {
  if (negativePathGlobs.some((glob) => matchesGlob(filePath, glob))) return false;
  if (pathGlobs.some((glob) => matchesGlob(filePath, glob))) return true;
  if (profile.appliesTo.layers.length > 0) {
    for (const owner of fileOwners) {
      const layer = nodeById.get(owner)?.layer;
      if (layer && profile.appliesTo.layers.includes(layer)) return true;
    }
  }
  return false;
}

function importsInChangedScope(
  file: DriftAnalyzedFile,
  comparisonMode: "head-to-worktree" | "base-to-worktree" | "changed-paths"
): readonly DriftImportFact[] {
  if (file.hunks.length === 0) {
    // Explicit changed-path inspection or newly untracked file without hunks inspects file AST directly.
    return comparisonMode === "changed-paths" || file.untracked === true ? file.imports : [];
  }
  const addedSet = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.addedLines) addedSet.add(line);
  }
  if (addedSet.size === 0) return [];
  return file.imports.filter((imp) => addedSet.has(imp.line));
}

function declarationsInChangedScope(
  file: DriftAnalyzedFile,
  comparisonMode: "head-to-worktree" | "base-to-worktree" | "changed-paths"
): readonly DriftDeclarationFact[] {
  if (file.hunks.length === 0) {
    return comparisonMode === "changed-paths" || file.untracked === true ? file.declarations : [];
  }
  return file.declarations.filter((decl) =>
    file.hunks.some((hunk) => hunk.addedLines.some((line) => line >= decl.startLine && line <= Math.max(decl.startLine, decl.endLine)))
  );
}

function hunkForLine(file: DriftAnalyzedFile, line: number): DiffHunkAttribution {
  for (const hunk of file.hunks) {
    if (hunk.addedLines.includes(line)) return hunk;
    const end = hunk.newStart + Math.max(0, hunk.newCount - 1);
    if (line >= hunk.newStart && line <= end) return hunk;
  }
  return {
    hunkHeader: `@@ -0,0 +${line},1 @@`,
    oldStart: 0,
    oldCount: 0,
    newStart: line,
    newCount: 1,
    addedLines: [line],
    removedLines: []
  };
}

function enclosingSymbolName(declarations: readonly DriftDeclarationFact[], line: number): string | null {
  let best: DriftDeclarationFact | null = null;
  for (const decl of declarations) {
    if (line >= decl.startLine && line <= Math.max(decl.startLine, decl.endLine)) {
      if (!best || decl.endLine - decl.startLine < best.endLine - best.startLine) best = decl;
    }
  }
  return best?.qualifiedName ?? null;
}

function matchesForbiddenSpecifier(specifier: string, forbiddenList: readonly string[]): boolean {
  const normalized = specifier.startsWith("node:") ? specifier : specifier;
  const bare = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  for (const forbidden of forbiddenList) {
    const bareForbidden = forbidden.startsWith("node:") ? forbidden.slice("node:".length) : forbidden;
    if (
      normalized === forbidden ||
      normalized.startsWith(`${forbidden}/`) ||
      bare === bareForbidden ||
      bare.startsWith(`${bareForbidden}/`)
    ) {
      return true;
    }
  }
  return false;
}

function resolveTargetPath(
  fromPath: string,
  specifier: string,
  visibleSet: Set<string>,
  workspacePackages: ModuleStatisticsWorkspacePackageV1[]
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
    return resolveWorkspaceSpecifier(specifier, workspacePackages, visibleSet);
  }
  return null;
}

function buildIoVisualLens(file: string, line: number, specifier: string): string {
  return [
    "flowchart LR",
    `  src["${sanitizeMermaidLabel(`${file}:${line}`)}"] -->|imports forbidden| dep["${sanitizeMermaidLabel(specifier)}"]`
  ].join("\n");
}

function buildLayerVisualLens(fromNode: string, fromLayer: string, toNode: string, toLayer: string): string {
  return [
    "flowchart LR",
    `  from["${sanitizeMermaidLabel(`${fromNode} (${fromLayer})`)}"] -->|violates layer_direction| to["${sanitizeMermaidLabel(`${toNode} (${toLayer})`)}"]`
  ].join("\n");
}

function buildCrossCapVisualLens(fromCap: string, toCap: string, targetPath: string, reason: string): string {
  return [
    "flowchart LR",
    `  from["${sanitizeMermaidLabel(fromCap)}"] -->|${sanitizeMermaidLabel(`${reason}: ${targetPath}`)}| to["${sanitizeMermaidLabel(toCap)}"]`
  ].join("\n");
}

function buildContractVisualLens(file: string, line: number, symbol: string): string {
  return [
    "flowchart LR",
    `  surface["${sanitizeMermaidLabel(`${file}:${line} (${symbol})`)}"] -.->|missing update| contract["contracts / schemas"]`
  ].join("\n");
}

function sanitizeMermaidLabel(value: string): string {
  return value.replace(/["`<>]/g, "'").replace(/[\r\n]+/g, " ").slice(0, 120);
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}
