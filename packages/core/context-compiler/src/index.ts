import {
  activeRepositoriesForTask,
  landscapeDigest,
  type CrossRepoRelation,
  type Landscape
} from "@archcontext/core/architecture-domain";
import type { ArchitectureBookBudgetReadback, ArchitectureBookScoredSubject } from "@archcontext/core/architecture-ledger";
import { digestJson, type CodeFactsPort, type Json, type ModelStorePort, type NormalizedCodeContext, type NormalizedEdge, type NormalizedSymbol, type ObservedEvidence, type PracticeGuidanceResultV1, type WorkspaceRef } from "@archcontext/contracts";
import type { ArchitecturePosture } from "@archcontext/core/architecture-domain";
import { compileIntentProfiles, hasIntentConfiguration, loadPracticeCatalog } from "@archcontext/core/practice-catalog";
import { matchPracticesForTask } from "@archcontext/core/practice-engine";
import { detectArchitecturePressure, type PressureSignal } from "@archcontext/core/pressure-engine";
import { computeRefactorConfidence, decidePosture, type RefactorConfidence } from "@archcontext/core/refactor-decision";
import type { SearchTokenizer } from "@archcontext/core/retrieval";

export interface ContextBudget {
  maxBytes: number;
  maxItems: number;
}

export interface CompiledTaskContext {
  schemaVersion: "archcontext.task-context/v1";
  task: string;
  posture: ArchitecturePosture;
  architecturePressure: {
    level: "low" | "medium" | "high";
    score: number;
    signals: string[];
  };
  refactorConfidence: {
    level: "low" | "medium" | "high";
    score: number;
    coverage: string[];
  };
  relevantNodes: string[];
  constraints: string[];
  decisions: string[];
  realConstraints: string[];
  unknowns: string[];
  recommendedTargetState: Record<string, Json>;
  requiredCheckpoints: string[];
  resources: { type: string; uri: string; digest?: string }[];
  practiceGuidance: PracticeGuidanceResultV1;
  extensions: {
    codeFactsDigest: string;
    modelDigest: string;
    codeContextDigest: string;
    catalogDigest: string;
    practiceGuidanceDigest: string;
    pressureSignals?: PressureSignal[];
    architectureLedgerDigest?: string;
    architectureLedgerQueryDigest?: string;
    architectureLedgerResultCount?: number;
    codeFactsMode?: "codegraph" | "ledger-first" | "ledger-only";
    landscapeDigest?: string;
    activeRepositories?: string[];
    crossRepoRelations?: string[];
    /** UTF-8 byte length of the canonical measured form. See {@link finalizeContextBudgetMetadata}. */
    byteLength: number;
    budgetExceeded: boolean;
    digest: string;
  };
}

/**
 * Extension fields that cannot be inside their own measurement or digest.
 *
 * They are the only fields excluded from the canonical measured form, and they are always the last
 * three keys of `extensions`, so removing them from a finalized payload reproduces the exact JSON
 * that was measured.
 */
export const SELF_REFERENTIAL_CONTEXT_EXTENSION_KEYS = ["byteLength", "budgetExceeded", "digest"] as const;

interface ContextWithExtensions {
  extensions: Record<string, unknown>;
}

/**
 * The canonical measured form of a task context: the returned payload with
 * {@link SELF_REFERENTIAL_CONTEXT_EXTENSION_KEYS} omitted. Everything else the caller receives —
 * every provenance digest, and any Context7 augmentation appended later — is inside the measurement.
 */
export function canonicalContextMeasurementForm<T extends ContextWithExtensions>(context: T): T {
  const extensions = { ...context.extensions };
  for (const key of SELF_REFERENTIAL_CONTEXT_EXTENSION_KEYS) delete extensions[key];
  return { ...context, extensions };
}

/**
 * The single finalizer for context budget metadata.
 *
 * `byteLength` is the UTF-8 byte length of `JSON.stringify(canonicalContextMeasurementForm(context))`,
 * `budgetExceeded` is `byteLength > maxBytes` over exactly that form, and `digest` is recomputed last
 * over the payload that already carries both. Any producer that appends fields to a finalized context
 * — including Context7 augmentation — must re-run this helper instead of measuring an intermediate.
 */
export function finalizeContextBudgetMetadata<T extends ContextWithExtensions>(context: T, maxBytes: number): T {
  const canonical = canonicalContextMeasurementForm(context);
  const byteLength = Buffer.byteLength(JSON.stringify(canonical), "utf8");
  const withMetadata = {
    ...canonical,
    extensions: {
      ...canonical.extensions,
      byteLength,
      budgetExceeded: byteLength > maxBytes
    }
  };
  return {
    ...withMetadata,
    extensions: {
      ...withMetadata.extensions,
      digest: digestJson(withMetadata as unknown as Json)
    }
  };
}

export interface LandscapeCodeFactsPort {
  syncRepositories(workspaces: WorkspaceRef[]): Promise<unknown[]>;
  buildLandscapeTaskContext(input: {
    task: string;
    workspaces: WorkspaceRef[];
    maxSymbols: number;
    includeSource: boolean;
    activeRepositoryIds?: string[];
  }): Promise<NormalizedCodeContext>;
}

export interface ArchitectureContextLedgerReadback {
  schemaVersion: "archcontext.context-ledger-readback/v1";
  query: string;
  graphDigest: string;
  subjects: ArchitectureBookScoredSubject[];
  budget?: ArchitectureBookBudgetReadback;
  freshness?: Json;
  resource?: { type: "architecture-book"; uri: string; digest?: string };
}

export interface ArchitectureContextLedgerPort {
  queryForTask(input: {
    workspace: WorkspaceRef;
    task: string;
    maxItems: number;
    maxBytes?: number;
  }): Promise<ArchitectureContextLedgerReadback | undefined>;
}

export async function compileTaskContext(input: {
  workspace: WorkspaceRef;
  task: string;
  codeFacts: CodeFactsPort;
  modelStore: ModelStorePort;
  architectureLedger?: ArchitectureContextLedgerPort;
  budget: ContextBudget;
  readinessEvidence?: {
    callerCoverage?: number;
    testsAvailable?: boolean;
    rollbackAvailable?: boolean;
  };
  changedPaths?: string[];
  tokenizer?: SearchTokenizer;
}): Promise<CompiledTaskContext> {
  const model = await input.modelStore.validateModel(input.workspace);
  const ledgerReadback = await input.architectureLedger?.queryForTask({
    workspace: input.workspace,
    task: input.task,
    maxItems: input.budget.maxItems,
    maxBytes: input.budget.maxBytes
  });
  const ledgerContext = ledgerReadback ? codeContextFromLedger(input.task, input.workspace, ledgerReadback) : emptyCodeContext(input.task, "no-ledger");
  const missingSymbols = Math.max(0, input.budget.maxItems - ledgerContext.symbols.length);
  const codeFacts = missingSymbols > 0
    ? input.changedPaths === undefined
      ? await input.codeFacts.ensureReady(input.workspace)
      : await input.codeFacts.sync({ workspace: input.workspace, changedPaths: input.changedPaths })
    : undefined;
  const codeGraphContext = missingSymbols > 0
    ? await input.codeFacts.buildTaskContext({
      workspace: input.workspace,
      task: input.task,
      maxSymbols: missingSymbols,
      includeSource: false,
      changedPaths: input.changedPaths
    })
    : emptyCodeContext(input.task, "ledger-satisfied");
  const codeContext = mergeCodeContexts(input.task, input.budget.maxItems, ledgerContext, codeGraphContext);
  const pressure = detectArchitecturePressure({
    task: input.task,
    symbols: codeContext.symbols.map((symbol) => `${symbol.id} ${symbol.name} ${symbol.kind} ${symbol.path}`),
    files: [...new Set(codeContext.symbols.map((symbol) => symbol.path))],
    edges: codeContext.edges,
    observedEvidence: codeContext.evidence
  });
  // Only caller-provided measurements establish readiness; retrieval is not evidence.
  const confidence = computeRefactorConfidence(input.readinessEvidence ?? {});
  const readinessUnknowns = refactorReadinessUnknowns(confidence);
  const posture = decidePosture(pressure, confidence);
  const resources = [
    ...(ledgerReadback?.resource ? [ledgerReadback.resource] : []),
    { type: "code-context", uri: `archcontext://code-context/${codeContext.digest}`, digest: codeContext.digest },
    { type: "model", uri: `archcontext://model/${model.modelDigest}`, digest: model.modelDigest }
  ];
  const catalog = loadPracticeCatalog({ root: input.workspace.root });
  const practiceGuidance = matchPracticesForTask({
    task: input.task,
    catalog,
    codeContext,
    pressure,
    maxMatches: Math.min(5, Math.max(3, input.budget.maxItems)),
    ...(input.tokenizer === undefined ? {} : { tokenizer: input.tokenizer })
  });
  const compiledIntents = hasIntentConfiguration(input.workspace.root)
    ? compileIntentProfiles(input.workspace.root)
    : undefined;
  const intentConstraints = compiledIntents?.prepareGuidanceBullets ?? [];
  const intentRealConstraints = compiledIntents?.activeProfiles.flatMap((profile) =>
    profile.invariants
      .filter((invariant) => invariant.severity === "error" || invariant.severity === "critical")
      .map((invariant) => `${profile.id}:${invariant.id}`)
  ) ?? [];
  const activeIntentProfileIds = compiledIntents?.activeProfiles.map((profile) => profile.id) ?? [];

  let context: Omit<CompiledTaskContext, "extensions"> = {
    schemaVersion: "archcontext.task-context/v1" as const,
    task: input.task,
    posture,
    architecturePressure: {
      level: pressure.level,
      score: pressure.score,
      signals: pressure.signals.map((signal) => signal.type)
    },
    refactorConfidence: {
      level: confidence.level,
      score: confidence.score,
      coverage: confidence.coverage
    },
    relevantNodes: codeContext.symbols.map((symbol) => symbol.id).slice(0, input.budget.maxItems),
    constraints: unique([...intentConstraints, ...practiceGuidance.constraints]),
    decisions: practiceGuidance.decisions,
    realConstraints: unique([...intentRealConstraints, ...practiceGuidance.realConstraints]),
    unknowns: unique([...practiceGuidance.unknowns, ...readinessUnknowns]),
    recommendedTargetState: {
      practiceCatalogDigest: practiceGuidance.catalogDigest,
      topPracticeIds: practiceGuidance.matches.map((match) => match.practiceId),
      ...(activeIntentProfileIds.length > 0 ? { activeIntentProfiles: activeIntentProfileIds } : {})
    } as Record<string, Json>,
    requiredCheckpoints: unique(["before-task-complete", ...practiceGuidance.requiredCheckpoints]),
    resources: [...resources, ...practiceGuidance.resources],
    practiceGuidance
  };
  const byteLength = Buffer.byteLength(JSON.stringify(context), "utf8");
  if (byteLength > input.budget.maxBytes) {
    const trimmedPracticeGuidance = trimPracticeGuidance(practiceGuidance, Math.max(1, Math.floor(input.budget.maxItems / 2)));
    context = {
      ...context,
      relevantNodes: context.relevantNodes.slice(0, Math.max(1, Math.floor(input.budget.maxItems / 2))),
      constraints: unique([...intentConstraints.slice(0, input.budget.maxItems), ...trimmedPracticeGuidance.constraints]),
      decisions: trimmedPracticeGuidance.decisions,
      realConstraints: unique([...intentRealConstraints.slice(0, input.budget.maxItems), ...trimmedPracticeGuidance.realConstraints]),
      unknowns: unique([...trimmedPracticeGuidance.unknowns, ...readinessUnknowns]),
      requiredCheckpoints: unique(["before-task-complete", ...trimmedPracticeGuidance.requiredCheckpoints]),
      resources: [...resources, ...trimmedPracticeGuidance.resources],
      practiceGuidance: trimmedPracticeGuidance
    };
  }
  return finalizeContext(context, {
    codeFactsDigest: codeFacts
      ? digestJson({
        source: ledgerReadback ? "ledger-first-codegraph" : "codegraph",
        codeGraphSchemaDigest: codeFacts.schemaDigest,
        architectureLedgerDigest: ledgerReadback?.graphDigest,
        codeContextDigest: codeContext.digest
      } as unknown as Json)
      : digestJson({
        source: "architecture-ledger",
        architectureLedgerDigest: ledgerReadback?.graphDigest,
        codeContextDigest: codeContext.digest
      } as unknown as Json),
    modelDigest: model.modelDigest,
    codeContextDigest: codeContext.digest,
    catalogDigest: practiceGuidance.catalogDigest,
    practiceGuidanceDigest: digestJson(practiceGuidance as unknown as Json),
    pressureSignals: pressure.signals,
    architectureLedgerDigest: ledgerReadback?.graphDigest,
    architectureLedgerQueryDigest: ledgerReadback ? digestJson(ledgerReadback as unknown as Json) : undefined,
    architectureLedgerResultCount: ledgerReadback?.subjects.length,
    codeFactsMode: ledgerReadback ? (codeFacts ? "ledger-first" : "ledger-only") : "codegraph",
    ...(compiledIntents && compiledIntents.activeProfiles.length > 0
      ? {
          intentCatalogDigest: compiledIntents.catalogDigest,
          intentProfiles: compiledIntents.activeProfiles.map((profile) => ({
            id: profile.id,
            title: profile.title,
            sourceKind: profile.sourceKind
          }))
        }
      : {}),
    maxBytes: input.budget.maxBytes
  });
}

export async function compileLandscapeTaskContext(input: {
  landscape: Landscape;
  relations: CrossRepoRelation[];
  workspaces: WorkspaceRef[];
  task: string;
  codeFacts: LandscapeCodeFactsPort;
  modelStore: ModelStorePort;
  budget: ContextBudget;
  readinessEvidence?: {
    callerCoverage?: number;
    testsAvailable?: boolean;
    rollbackAvailable?: boolean;
  };
  tokenizer?: SearchTokenizer;
}): Promise<CompiledTaskContext> {
  const active = activeRepositoriesForTask(input.landscape, input.task);
  const activeRepositoryIds = active.map((repo) => repo.repositoryId);
  const workspaceByRepository = new Map(input.workspaces.map((workspace) => [workspace.repositoryId, workspace]));
  const selectedWorkspaces = activeRepositoryIds
    .map((repositoryId) => workspaceByRepository.get(repositoryId))
    .filter((workspace): workspace is WorkspaceRef => Boolean(workspace));
  await input.codeFacts.syncRepositories(selectedWorkspaces);
  const model = await input.modelStore.validateModel(selectedWorkspaces[0] ?? input.workspaces[0]);
  const codeContext = await input.codeFacts.buildLandscapeTaskContext({
    task: input.task,
    workspaces: selectedWorkspaces,
    maxSymbols: input.budget.maxItems,
    includeSource: false,
    activeRepositoryIds
  });
  const pressure = detectArchitecturePressure({
    task: input.task,
    symbols: codeContext.symbols.map((symbol) => `${symbol.id} ${symbol.name} ${symbol.kind} ${symbol.path}`),
    files: [...new Set(codeContext.symbols.map((symbol) => symbol.path))],
    edges: codeContext.edges,
    observedEvidence: codeContext.evidence
  });
  // Only caller-provided measurements establish readiness; retrieval is not evidence.
  const confidence = computeRefactorConfidence(input.readinessEvidence ?? {});
  const readinessUnknowns = refactorReadinessUnknowns(confidence);
  const posture = decidePosture(pressure, confidence);
  const landscapeHash = landscapeDigest(input.landscape, input.relations);
  const resources = [
    { type: "landscape", uri: `archcontext://landscape/${landscapeHash}`, digest: landscapeHash },
    { type: "code-context", uri: `archcontext://code-context/${codeContext.digest}`, digest: codeContext.digest },
    { type: "model", uri: `archcontext://model/${model.modelDigest}`, digest: model.modelDigest }
  ];
  const catalogRoot = (selectedWorkspaces[0] ?? input.workspaces[0]).root;
  const catalog = loadPracticeCatalog({ root: catalogRoot });
  const practiceGuidance = matchPracticesForTask({
    task: input.task,
    catalog,
    codeContext,
    pressure,
    maxMatches: Math.min(5, Math.max(3, input.budget.maxItems)),
    ...(input.tokenizer === undefined ? {} : { tokenizer: input.tokenizer })
  });
  let context: Omit<CompiledTaskContext, "extensions"> = {
    schemaVersion: "archcontext.task-context/v1",
    task: input.task,
    posture,
    architecturePressure: {
      level: pressure.level,
      score: pressure.score,
      signals: pressure.signals.map((signal) => signal.type)
    },
    refactorConfidence: {
      level: confidence.level,
      score: confidence.score,
      coverage: confidence.coverage
    },
    relevantNodes: codeContext.symbols.map((symbol) => symbol.id).slice(0, input.budget.maxItems),
    constraints: practiceGuidance.constraints,
    decisions: practiceGuidance.decisions,
    realConstraints: unique(["cross-repo-content-local-only", "git-worktree-is-collaboration-boundary", ...practiceGuidance.realConstraints]),
    unknowns: unique([...practiceGuidance.unknowns, ...readinessUnknowns]),
    recommendedTargetState: {
      activeRepositories: activeRepositoryIds,
      practiceCatalogDigest: practiceGuidance.catalogDigest,
      topPracticeIds: practiceGuidance.matches.map((match) => match.practiceId)
    } as Record<string, Json>,
    requiredCheckpoints: unique(["before-task-complete", "landscape-scope-review", ...practiceGuidance.requiredCheckpoints]),
    resources: [...resources, ...practiceGuidance.resources],
    practiceGuidance
  };
  const byteLength = Buffer.byteLength(JSON.stringify(context), "utf8");
  if (byteLength > input.budget.maxBytes) {
    const trimmedPracticeGuidance = trimPracticeGuidance(practiceGuidance, Math.max(1, Math.floor(input.budget.maxItems / 2)));
    context = {
      ...context,
      relevantNodes: context.relevantNodes.slice(0, Math.max(1, Math.floor(input.budget.maxItems / 2))),
      constraints: trimmedPracticeGuidance.constraints,
      decisions: trimmedPracticeGuidance.decisions,
      realConstraints: unique(["cross-repo-content-local-only", "git-worktree-is-collaboration-boundary", ...trimmedPracticeGuidance.realConstraints]),
      unknowns: unique([...trimmedPracticeGuidance.unknowns, ...readinessUnknowns]),
      requiredCheckpoints: unique(["before-task-complete", "landscape-scope-review", ...trimmedPracticeGuidance.requiredCheckpoints]),
      resources: [...resources, ...trimmedPracticeGuidance.resources],
      practiceGuidance: trimmedPracticeGuidance
    };
  }
  return finalizeContext(context, {
    codeFactsDigest: digestJson({
      repositories: activeRepositoryIds,
      codeContextDigest: codeContext.digest
    }),
    modelDigest: model.modelDigest,
    codeContextDigest: codeContext.digest,
    catalogDigest: practiceGuidance.catalogDigest,
    practiceGuidanceDigest: digestJson(practiceGuidance as unknown as Json),
    pressureSignals: pressure.signals,
    landscapeDigest: landscapeHash,
    activeRepositories: activeRepositoryIds,
    crossRepoRelations: input.relations.map((relation) => relation.id),
    maxBytes: input.budget.maxBytes
  });
}

function refactorReadinessUnknowns(confidence: RefactorConfidence): string[] {
  return [
    ...(confidence.evidence.callerCoverage === null ? ["refactor-readiness:caller-coverage-unknown"] : []),
    ...(confidence.evidence.testsAvailable === null ? ["refactor-readiness:tests-available-unknown"] : []),
    ...(confidence.evidence.rollbackAvailable === null ? ["refactor-readiness:rollback-available-unknown"] : [])
  ];
}

function finalizeContext(
  context: Omit<CompiledTaskContext, "extensions">,
  digests: {
    codeFactsDigest: string;
    modelDigest: string;
    codeContextDigest: string;
    catalogDigest: string;
    practiceGuidanceDigest: string;
    pressureSignals: PressureSignal[];
    architectureLedgerDigest?: string;
    architectureLedgerQueryDigest?: string;
    architectureLedgerResultCount?: number;
    codeFactsMode?: "codegraph" | "ledger-first" | "ledger-only";
    landscapeDigest?: string;
    activeRepositories?: string[];
    crossRepoRelations?: string[];
    intentCatalogDigest?: string;
    intentProfiles?: { id: string; title: string; sourceKind: string }[];
    maxBytes: number;
  }
): CompiledTaskContext {
  const withMetadata = {
    ...context,
    extensions: {
      codeFactsDigest: digests.codeFactsDigest,
      modelDigest: digests.modelDigest,
      codeContextDigest: digests.codeContextDigest,
      catalogDigest: digests.catalogDigest,
      practiceGuidanceDigest: digests.practiceGuidanceDigest,
      pressureSignals: digests.pressureSignals,
      architectureLedgerDigest: digests.architectureLedgerDigest,
      architectureLedgerQueryDigest: digests.architectureLedgerQueryDigest,
      architectureLedgerResultCount: digests.architectureLedgerResultCount,
      codeFactsMode: digests.codeFactsMode,
      landscapeDigest: digests.landscapeDigest,
      activeRepositories: digests.activeRepositories,
      crossRepoRelations: digests.crossRepoRelations,
      ...(digests.intentCatalogDigest === undefined ? {} : { intentCatalogDigest: digests.intentCatalogDigest }),
      ...(digests.intentProfiles === undefined ? {} : { intentProfiles: digests.intentProfiles })
    }
  };
  return finalizeContextBudgetMetadata(withMetadata as unknown as CompiledTaskContext, digests.maxBytes);
}

function trimPracticeGuidance(guidance: PracticeGuidanceResultV1, maxMatches: number): PracticeGuidanceResultV1 {
  const matches = guidance.matches.slice(0, maxMatches);
  return {
    ...guidance,
    matches,
    constraints: guidance.constraints.slice(0, maxMatches),
    decisions: guidance.decisions.slice(0, maxMatches),
    realConstraints: guidance.realConstraints.slice(0, maxMatches * 2),
    unknowns: guidance.unknowns.slice(0, maxMatches),
    requiredCheckpoints: guidance.requiredCheckpoints.filter((checkpoint) => matches.some((match) => checkpoint.includes(match.practiceId))),
    resources: guidance.resources.filter((resource) => matches.some((match) => resource.uri.includes(match.practiceId)))
  };
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function codeContextFromLedger(task: string, workspace: WorkspaceRef, readback: ArchitectureContextLedgerReadback): NormalizedCodeContext {
  const freshness = jsonObject(readback.freshness);
  const worktreeDigest = typeof freshness?.worktreeDigest === "string"
    ? freshness.worktreeDigest
    : readback.graphDigest;
  const symbols = readback.subjects.map((subject): NormalizedSymbol => ({
    id: subject.id,
    name: subject.label,
    kind: `architecture-${subject.kind}`,
    path: subject.path ?? `.archcontext/ledger/${subject.kind}/${subject.id}`
  }));
  const edges = readback.subjects
    .filter((subject) => subject.kind === "relation" && subject.relation)
    .map((subject): NormalizedEdge => ({
      source: subject.relation!.sourceEntityId,
      target: subject.relation!.targetEntityId,
      kind: normalizeRelationKind(subject.relation!.kind),
      confidence: subject.scoreBreakdown.evidenceStrength > 0 ? "high" : "medium"
    }));
  const evidence = readback.subjects.map((subject): ObservedEvidence => ({
    id: `ledger.${subject.kind}.${stableEvidenceId(subject.id)}`,
    selector: { path: subject.path ?? `.archcontext/ledger/${subject.kind}/${subject.id}`, symbolId: subject.id },
    summary: `Architecture Book matched ${subject.kind} ${subject.id}: ${subject.summary ?? subject.label}`,
    confidence: "observed",
    snapshot: {
      repositoryId: workspace.repositoryId,
      headSha: workspace.headSha,
      worktreeDigest
    }
  }));
  return {
    task,
    symbols,
    edges,
    evidence,
    digest: digestJson({ source: "architecture-ledger", task, graphDigest: readback.graphDigest, symbols, edges, evidence } as unknown as Json)
  };
}

function mergeCodeContexts(task: string, maxSymbols: number, first: NormalizedCodeContext, second: NormalizedCodeContext): NormalizedCodeContext {
  const symbols = uniqueBy([...first.symbols, ...second.symbols], (symbol) => symbol.id).slice(0, maxSymbols);
  const symbolIds = new Set(symbols.map((symbol) => symbol.id));
  const edges = uniqueBy([...first.edges, ...second.edges], (edge) => `${edge.kind}:${edge.source}->${edge.target}`)
    .filter((edge) => symbolIds.has(edge.source) || symbolIds.has(edge.target));
  const evidence = uniqueBy([...first.evidence, ...second.evidence], (item) => item.id);
  return {
    task,
    symbols,
    edges,
    evidence,
    digest: digestJson({
      source: "merged-code-context",
      task,
      inputs: [first.digest, second.digest],
      symbols,
      edges,
      evidence
    } as unknown as Json)
  };
}

function emptyCodeContext(task: string, reason: string): NormalizedCodeContext {
  return {
    task,
    symbols: [],
    edges: [],
    evidence: [],
    digest: digestJson({ source: "empty-code-context", task, reason })
  };
}

function normalizeRelationKind(kind: string): NormalizedEdge["kind"] {
  if (kind === "calls" || kind === "reads" || kind === "writes" || kind === "implements") return kind;
  return "imports";
}

function stableEvidenceId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function uniqueBy<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function jsonObject(value: Json | undefined): Record<string, Json> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
