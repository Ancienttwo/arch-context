/**
 * Representative eval runner for the ArchContext kernel.
 *
 * This runner adds NO decision logic. It loads labeled ground-truth datasets
 * (evals/<category>/*.jsonl), feeds them through the SAME engine functions the
 * product ships, scores the outputs, and gates the four statistical targets in
 * PRD §25.3:
 *
 *   1. Unjustified Compatibility detection Recall >= 85%   (policy-engine)
 *   2. Architecture Drift Precision            >= 90%      (pressure-engine + refactor-decision)
 *   3. Context Constraint Recall               >= 95%      (retrieval lexical baseline)
 *   4. Context irrelevant-content ratio        <= 15%      (retrieval lexical baseline)
 *
 * It also asserts the deterministic target-vs-migration separation invariant
 * (RF2 refactor-assessment). The six other §25.3 deterministic targets already pass
 * via `bun run verify` and are intentionally NOT re-litigated here.
 *
 * Run:   bun evals/run.ts
 * Gate:  exits non-zero if any statistical target or the invariant is missed.
 *        The report is written either way (a miss is a measured result, not a crash).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { validateCompatibilityContract, type CompatibilityContractInput } from "../packages/core/domain/policy-engine/src/index";
import { loadPracticeCatalog } from "../packages/core/analysis/practice-catalog/src/index";
import {
  evaluatePracticeEnforcement,
  matchPracticesForTask,
  practiceWaiverEvidenceDigest,
  validatePracticeWaiver
} from "../packages/core/analysis/practice-engine/src/index";
import { detectArchitecturePressure } from "../packages/core/analysis/pressure-engine/src/index";
import { computeRefactorConfidence, decidePosture } from "../packages/core/analysis/refactor-decision/src/index";
import { buildModuleStatisticsSnapshot, measureModuleStatistics, resolveOwnership, type ModuleStatisticsImportEdgeV1, type ModuleStatisticsTrackedFileV1 } from "../packages/core/analysis/module-statistics/src/index";
import { assessRefactor, deriveTargetDelta } from "../packages/core/analysis/refactor-assessment/src/index";
import type { NativeModel } from "../packages/core/domain/architecture-domain/src/index";
import {
  InMemoryLexicalRetriever,
  REPRESENTATIVE_CHINESE_RETRIEVAL_DOCUMENTS,
  createChineseRetrievalEvalSet,
  runRetrievalEval,
  type RetrievalDocument
} from "../packages/core/context/retrieval/src/index";
import { defaultJiebaSearchTokenizer } from "../packages/local-runtime/code-facts/search-tokenizer/src/index";
import { isArchitectureDirectionViolationSubject, type ArchitecturePosture } from "../packages/core/domain/architecture-domain/src/index";
import {
  architectureTargetDeltaInterventionId,
  digestJson,
  refactorProposalDigest,
  refactorRequestInvariantIssues,
  refactorScanInvariantIssues,
  REFACTOR_PROPOSAL_SCHEMA_VERSION,
  REFACTOR_REQUEST_SCHEMA_VERSION
} from "../packages/contracts/src/index";
import type {
  ArchitectureTargetDeltaV1,
  EffectivePracticeAssetV1,
  Json,
  NormalizedEdge,
  NormalizedSymbol,
  PracticeEnforcementLevel,
  PracticeEnforcementPolicyV1,
  PracticeEvidenceStrength,
  PracticeMatchV1,
  PracticeSourceTrust,
  PracticeWaiverV1,
  RefactorProposalV1,
  RefactorRequestV1,
  RetrievalEvalQuery,
  RetrievalEvalSet
} from "../packages/contracts/src/index";

const DATE = "2026-09-05";

export const THRESHOLDS = {
  compatibilityRecall: 0.85,
  driftPrecision: 0.9,
  contextConstraintRecall: 0.95,
  contextIrrelevantRatio: 0.15,
  practiceTop3Recall: 0.92,
  recommendationPrecisionAt3: 0.8,
  benignPrecision: 0.95,
  noKeywordStructuralRecall: 0.9,
  evidenceShuffleContaminationRate: 0,
  heuristicOnlyHardGateRate: 0,
  dynamicDocHardGateRate: 0,
  waiverRejectedRate: 1,
  positivePracticeCases: 60,
  negativePracticeCases: 60,
  directPracticeReferenceCases: 30,
  directPracticeReferenceRecall: 1,
  chineseScenarioRatio: 0.25,
  noKeywordStructuralPositiveCases: 30,
  keywordHeavyBenignNegativeCases: 30,
  enforcementWaiverAdversarialCases: 20,
  budgetIrrelevantResourceCases: 20
} as const;

// Top-k budget tiers exercised for the retrieval (context-budget) eval. The
// shipping default top-k is 3; we sweep a small/medium/large budget and gate on
// the medium tier, which best represents a real task-context budget.
const RETRIEVAL_LIMITS = [3, 5, 8] as const;
const RETRIEVAL_GATE_LIMIT = 5;
const PRACTICE_POSITIVE_FILES = [
  "./practices/structural-positive.jsonl",
  "./practices/no-keyword-structural-positive.jsonl"
] as const;
const PRACTICE_DIRECT_REFERENCE_FILES = ["./practices/direct-practice-reference.jsonl"] as const;
const PRACTICE_NEGATIVE_FILES = [
  "./practices/benign-negative.jsonl",
  "./practices/keyword-heavy-benign-negative.jsonl",
  "./practices/budget-irrelevant-resource.jsonl"
] as const;
const PRACTICE_ADVERSARIAL_FILES = ["./practices/enforcement-waiver-adversarial.jsonl"] as const;
const EVIDENCE_ORDER: Record<PracticeEvidenceStrength, number> = {
  heuristic: 0,
  declared: 1,
  observed: 2,
  verified: 3
};
const ENFORCEMENT_ORDER: Record<PracticeEnforcementLevel, number> = {
  advisory: 0,
  checkpoint: 1,
  complete: 2
};

function evalPath(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url));
}

function loadJsonl<T>(relative: string): T[] {
  const body = readFileSync(evalPath(relative), "utf8");
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"))
    .map((line, index) => {
      try {
        return JSON.parse(line) as T;
      } catch (error) {
        throw new Error(`Invalid JSONL in ${relative} line ${index + 1}: ${(error as Error).message}`);
      }
    });
}

function loadJsonlFiles<T>(relatives: readonly string[]): T[] {
  return relatives.flatMap((relative) => loadJsonl<T>(relative));
}

function round(value: number): number {
  return Number(value.toFixed(4));
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Dataset row shapes (ground truth). `pattern`/`note` are auditing metadata and
// are ignored by the scorer — only the labeled fields drive the metric.
// ---------------------------------------------------------------------------

interface CompatibilityCase {
  id: string;
  shouldFlag: boolean;
  pattern: string;
  note: string;
  contract: CompatibilityContractInput | null;
}

interface DriftCase {
  id: string;
  pattern: string;
  note: string;
  task: string;
  edges?: NormalizedEdge[];
  migrationReviewDate?: string;
  now?: string;
  confidence: {
    callerCoverage: number;
    testsAvailable: boolean;
    rollbackAvailable: boolean;
    externalConsumers?: string[];
    persistedData?: string[];
  };
  expectedPosture: ArchitecturePosture;
}

interface TargetMigrationCase {
  id: string;
  note: string;
  model: NativeModel;
  files: ModuleStatisticsTrackedFileV1[];
  importEdges: ModuleStatisticsImportEdgeV1[];
  request: {
    scope: RefactorRequestV1["scope"];
    proposal: {
      authoredBy: RefactorProposalV1["authoredBy"];
      intent: string;
      scopePaths: string[];
      targetOutcomes: RefactorProposalV1["targetOutcomes"];
      killList: RefactorProposalV1["killList"];
      targetDelta: Omit<ArchitectureTargetDeltaV1, "interventionId" | "unresolvedTargets">;
    };
  };
  expected: {
    outcome: "valid" | "AC_SCHEMA_INVALID";
    majorChangeReasons?: string[];
    unresolvedTargets?: string[];
    scale?: string;
  };
}

interface RetrievalQueryCase extends RetrievalEvalQuery {
  note?: string;
}

interface PracticeCase {
  id: string;
  task: string;
  scenarioType?: PracticeScenarioType;
  language?: "en" | "zh";
  symbols: NormalizedSymbol[];
  edges: NormalizedEdge[];
  evidence?: PracticeCaseEvidence[];
  expectedPracticeIds?: string[];
  expectedEvidenceMinimum?: PracticeEvidenceStrength;
  prohibitedPracticeIds?: string[];
  expectedEnforcementCeiling?: PracticeEnforcementLevel;
}

type PracticeScenarioType =
  | "structural-positive"
  | "no-keyword-structural-positive"
  | "direct-practice-reference"
  | "benign-negative"
  | "keyword-heavy-benign-negative"
  | "budget-irrelevant-resource";

interface PracticeCaseEvidence {
  id: string;
  selector: {
    path: string;
    symbolId?: string;
    startLine?: number;
    endLine?: number;
  };
  summary: string;
  confidence: "heuristic" | "observed" | "verified";
  practiceBindings?: PracticeCaseEvidenceBinding[];
}

interface PracticeCaseEvidenceBinding {
  practiceId: string;
  triggerId?: string;
  subject?: string;
  provenance: "codegraph" | "model-store-yaml" | "checkpoint" | "runtime-daemon" | "user" | "subagent" | "external-doc";
  coverage: {
    level: "complete" | "partial" | "unknown";
    scope: string;
  };
}

interface PracticeAdversarialCase {
  id: string;
  task: string;
  scenarioType: "enforcement-waiver-adversarial";
  adversarialKind:
    | "waiver-expired"
    | "waiver-tampered-digest"
    | "waiver-overscoped"
    | "waiver-wrong-check"
    | "waiver-wrong-practice"
    | "waiver-wrong-subject"
    | "waiver-invalid-digest"
    | "waiver-empty-scope"
    | "waiver-vague-reason"
    | "heuristic-hard-gate"
    | "dynamic-doc-hard-gate";
  language?: "en" | "zh";
  expectedPracticeIds: string[];
  expectedEvidenceMinimum: PracticeEvidenceStrength;
  prohibitedPracticeIds: string[];
  expectedEnforcementCeiling: PracticeEnforcementLevel;
}

// ---------------------------------------------------------------------------
// Target 1 — Unjustified Compatibility detection Recall (policy-engine)
// ---------------------------------------------------------------------------

interface CompatibilityResult {
  recall: number;
  specificity: number;
  truePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  falsePositives: number;
  positives: number;
  negatives: number;
  total: number;
  falseNegativeIds: { id: string; pattern: string }[];
  falsePositiveIds: { id: string; pattern: string }[];
}

function scoreCompatibility(cases: CompatibilityCase[]): CompatibilityResult {
  let truePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;
  let falsePositives = 0;
  const falseNegativeIds: { id: string; pattern: string }[] = [];
  const falsePositiveIds: { id: string; pattern: string }[] = [];

  for (const item of cases) {
    const findings = validateCompatibilityContract(item.contract ?? undefined);
    const flagged = findings.some((finding) => finding.severity === "error");
    if (item.shouldFlag) {
      if (flagged) truePositives += 1;
      else {
        falseNegatives += 1;
        falseNegativeIds.push({ id: item.id, pattern: item.pattern });
      }
    } else {
      if (!flagged) trueNegatives += 1;
      else {
        falsePositives += 1;
        falsePositiveIds.push({ id: item.id, pattern: item.pattern });
      }
    }
  }

  const positives = truePositives + falseNegatives;
  const negatives = trueNegatives + falsePositives;
  return {
    recall: round(truePositives / Math.max(1, positives)),
    specificity: round(trueNegatives / Math.max(1, negatives)),
    truePositives,
    falseNegatives,
    trueNegatives,
    falsePositives,
    positives,
    negatives,
    total: cases.length,
    falseNegativeIds,
    falsePositiveIds
  };
}

// ---------------------------------------------------------------------------
// Target 2 — Architecture Drift Precision (pressure-engine + refactor-decision)
// "Drift detected" == posture !== "normal". Precision = correct drift calls /
// all drift calls. Exact posture accuracy and recall are reported separately for
// preserved prose-only labels and evidence-backed anchors, so a precision pass
// cannot conceal the legacy semantic recall gap.
// ---------------------------------------------------------------------------

interface DriftResult {
  precision: number;
  recall: number;
  exactAccuracy: number;
  driftTruePositives: number;
  driftFalsePositives: number;
  driftFalseNegatives: number;
  driftTrueNegatives: number;
  exactMatches: number;
  total: number;
  historicalProseOnly: DriftRecallBreakdown;
  evidenceBacked: DriftRecallBreakdown;
  falsePositiveIds: { id: string; pattern: string; expected: string; actual: string }[];
  falseNegativeIds: { id: string; pattern: string; expected: string; actual: string }[];
}

interface DriftRecallBreakdown {
  cases: number;
  expectedDrift: number;
  detectedDrift: number;
  falseNegatives: number;
  recall: number;
}

export function scoreDrift(cases: DriftCase[]): DriftResult {
  let driftTruePositives = 0;
  let driftFalsePositives = 0;
  let driftFalseNegatives = 0;
  let driftTrueNegatives = 0;
  let exactMatches = 0;
  const falsePositiveIds: DriftResult["falsePositiveIds"] = [];
  const falseNegativeIds: DriftResult["falseNegativeIds"] = [];
  const historicalProseOnly = emptyDriftRecallBreakdown();
  const evidenceBacked = emptyDriftRecallBreakdown();

  for (const item of cases) {
    const pressure = detectArchitecturePressure({
      task: item.task,
      edges: item.edges,
      migrationReviewDate: item.migrationReviewDate,
      now: item.now
    });
    const confidence = computeRefactorConfidence(item.confidence);
    const actual = decidePosture(pressure, confidence);
    if (actual === item.expectedPosture) exactMatches += 1;

    const actualDrift = actual !== "normal";
    const expectedDrift = item.expectedPosture !== "normal";
    const breakdown = item.edges !== undefined || item.migrationReviewDate !== undefined || item.now !== undefined
      ? evidenceBacked
      : historicalProseOnly;
    breakdown.cases += 1;
    if (expectedDrift) breakdown.expectedDrift += 1;
    if (actualDrift && expectedDrift) breakdown.detectedDrift += 1;
    if (!actualDrift && expectedDrift) breakdown.falseNegatives += 1;
    if (actualDrift && expectedDrift) driftTruePositives += 1;
    else if (actualDrift && !expectedDrift) {
      driftFalsePositives += 1;
      falsePositiveIds.push({ id: item.id, pattern: item.pattern, expected: item.expectedPosture, actual });
    } else if (!actualDrift && expectedDrift) {
      driftFalseNegatives += 1;
      falseNegativeIds.push({ id: item.id, pattern: item.pattern, expected: item.expectedPosture, actual });
    } else {
      driftTrueNegatives += 1;
    }
  }

  return {
    precision: round(driftTruePositives / Math.max(1, driftTruePositives + driftFalsePositives)),
    recall: round(driftTruePositives / Math.max(1, driftTruePositives + driftFalseNegatives)),
    exactAccuracy: round(exactMatches / Math.max(1, cases.length)),
    driftTruePositives,
    driftFalsePositives,
    driftFalseNegatives,
    driftTrueNegatives,
    exactMatches,
    total: cases.length,
    historicalProseOnly: finalizeDriftRecallBreakdown(historicalProseOnly),
    evidenceBacked: finalizeDriftRecallBreakdown(evidenceBacked),
    falsePositiveIds,
    falseNegativeIds
  };
}

function emptyDriftRecallBreakdown(): DriftRecallBreakdown {
  return { cases: 0, expectedDrift: 0, detectedDrift: 0, falseNegatives: 0, recall: 0 };
}

function finalizeDriftRecallBreakdown(breakdown: DriftRecallBreakdown): DriftRecallBreakdown {
  return {
    ...breakdown,
    recall: round(breakdown.detectedDrift / Math.max(1, breakdown.expectedDrift))
  };
}

// ---------------------------------------------------------------------------
// Invariant — RF2 target deltas never contain migration-only relations.
// Each fixture supplies the model, measured inputs, import edges, and authored
// request explicitly; this evaluator never derives a target from task prose.
// ---------------------------------------------------------------------------

interface InvariantResult {
  pass: boolean;
  passed: number;
  total: number;
  violations: { id: string; reason: string }[];
}

export function scoreTargetMigration(cases: TargetMigrationCase[]): InvariantResult {
  let passed = 0;
  const violations: { id: string; reason: string }[] = [];

  for (const item of cases) {
    const input = materializeTargetMigrationInput(item);
    const derivation = deriveTargetDelta(input.request.proposal?.targetDelta, {
      model: item.model,
      snapshot: input.snapshot,
      currentOwnerIds: input.currentOwnerIds
    });

    if (item.expected.outcome === "AC_SCHEMA_INVALID") {
      const overlap = item.request.proposal.targetDelta.targetState.requiredRelations
        .filter((relation) => item.request.proposal.targetDelta.migrationState.temporaryRelations.includes(relation));
      const expectedIssue = overlap.length === 1
        ? `request.proposal.targetDelta.targetState.requiredRelations must not contain migration-only relation: ${overlap[0]}`
        : null;
      const directIssues = refactorRequestInvariantIssues(input.request);
      if (expectedIssue === null || directIssues.length !== 1 || directIssues[0] !== expectedIssue) {
        violations.push({ id: item.id, reason: `expected only the target/migration overlap validator, got ${directIssues.join("; ") || "no invariant issue"}` });
        continue;
      }
      try {
        assessRefactor(input.assessmentInput);
        violations.push({ id: item.id, reason: "expected AC_SCHEMA_INVALID but RF2 accepted the request" });
      } catch (error) {
        const expectedError = `AC_SCHEMA_INVALID: ${expectedIssue}`;
        if (error instanceof Error && error.message === expectedError) passed += 1;
        else violations.push({ id: item.id, reason: `expected ${expectedError}, got ${(error as Error).message}` });
      }
      continue;
    }

    try {
      const result = assessRefactor(input.assessmentInput);
      const proposal = result.proposal;
      const scanIssues = refactorScanInvariantIssues({ snapshot: input.snapshot, assessment: result.assessment, proposal });
      const reasons = result.assessment.majorChangeReasons;
      const unresolved = proposal?.targetDelta?.unresolvedTargets ?? [];
      const targetRelations = new Set(proposal?.targetDelta?.targetState.requiredRelations ?? []);
      const temporaryRelations = proposal?.targetDelta?.migrationState.temporaryRelations ?? [];
      const overlap = temporaryRelations.filter((relation) => targetRelations.has(relation));
      const expectedReasons = item.expected.majorChangeReasons ?? [];
      const expectedUnresolved = item.expected.unresolvedTargets ?? [];
      const expectedScale = item.expected.scale;

      if (scanIssues.length > 0) {
        violations.push({ id: item.id, reason: `RF2 scan invariant issues: ${scanIssues.join("; ")}` });
      } else if (!sameStrings(derivation.reasons, expectedReasons)) {
        violations.push({ id: item.id, reason: `deriveTargetDelta reasons expected ${expectedReasons.join(", ") || "none"}, got ${derivation.reasons.join(", ") || "none"}` });
      } else if (!sameStrings(unresolved, expectedUnresolved)) {
        violations.push({ id: item.id, reason: `unresolved targets expected ${expectedUnresolved.join(", ") || "none"}, got ${unresolved.join(", ") || "none"}` });
      } else if (expectedScale !== undefined && result.assessment.scale !== expectedScale) {
        violations.push({ id: item.id, reason: `assessment scale expected ${expectedScale}, got ${result.assessment.scale}` });
      } else if (overlap.length > 0) {
        violations.push({ id: item.id, reason: `migration relation leaked into target state: ${overlap.join(", ")}` });
      } else {
        passed += 1;
      }
    } catch (error) {
      violations.push({ id: item.id, reason: `RF2 assessment failed: ${(error as Error).message}` });
    }
  }

  return { pass: violations.length === 0, passed, total: cases.length, violations };
}

function materializeTargetMigrationInput(item: TargetMigrationCase): {
  snapshot: ReturnType<typeof buildModuleStatisticsSnapshot>;
  currentOwnerIds: string[];
  request: RefactorRequestV1;
  assessmentInput: Parameters<typeof assessRefactor>[0];
} {
  const worktreeDigest = digestJson({ evaluator: "target-vs-migration", caseId: item.id });
  const { snapshot, structure } = measureModuleStatistics({
    model: item.model,
    repository: { repositoryId: `repo.eval.${item.id}`, storageRepositoryId: `storage.repo.eval.${item.id}` },
    worktree: {
      workspaceId: `workspace.eval.${item.id}`,
      storageWorkspaceId: `storage.workspace.eval.${item.id}`,
      branch: "eval",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      worktreeDigest
    },
    trackedFiles: item.files,
    importEdges: item.importEdges,
    workspacePackages: [],
    truncated: false,
    edgeLimit: 100,
    codeFacts: {
      version: "eval.rf2/v1",
      binaryDigest: digestJson({ evaluator: "target-vs-migration", version: 1 }),
      availability: "ready",
      indexedWorktreeDigest: worktreeDigest
    },
    createdAt: "2026-09-05T00:00:00.000Z"
  });
  const authoredDelta: ArchitectureTargetDeltaV1 = {
    ...item.request.proposal.targetDelta,
    interventionId: "",
    unresolvedTargets: []
  };
  const targetDelta = { ...authoredDelta, interventionId: architectureTargetDeltaInterventionId(authoredDelta) };
  const draftProposal: RefactorProposalV1 = {
    schemaVersion: REFACTOR_PROPOSAL_SCHEMA_VERSION,
    authoredBy: item.request.proposal.authoredBy,
    intent: item.request.proposal.intent,
    scopePaths: item.request.proposal.scopePaths,
    targetOutcomes: item.request.proposal.targetOutcomes,
    killList: item.request.proposal.killList,
    targetDelta,
    proposalDigest: ""
  };
  const proposal = { ...draftProposal, proposalDigest: refactorProposalDigest(draftProposal) };
  const request: RefactorRequestV1 = {
    schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
    scope: item.request.scope,
    proposal
  };
  const ownership = resolveOwnership(item.model.nodes, item.files.map((file) => file.path));
  const currentOwnerIds = [...new Set(proposal.scopePaths.flatMap((path) => ownership.byPath.get(path)?.owners ?? []))].sort();
  return {
    snapshot,
    currentOwnerIds,
    request,
    assessmentInput: {
      snapshot,
      structure,
      model: item.model,
      trackedFiles: item.files.map((file) => file.path),
      request,
      requestId: `request.${item.id}`,
      createdAt: "2026-09-05T00:00:00.000Z"
    }
  };
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// ---------------------------------------------------------------------------
// Targets 3 & 4 — Context Constraint Recall + irrelevant ratio (retrieval lexical baseline)
// ---------------------------------------------------------------------------

interface RetrievalTier {
  limit: number;
  contextRecall: number;
  constraintRecall: number;
  irrelevantRatio: number;
}

interface RetrievalResult {
  gateLimit: number;
  constraintRecall: number;
  irrelevantRatio: number;
  contextRecall: number;
  tiers: RetrievalTier[];
  queries: number;
  documents: number;
  missedConstraintQueries: { id: string; expected: string[] }[];
}

interface ChineseRetrievalResult {
  contextRecall: number;
  constraintRecall: number;
  irrelevantRatio: number;
  queries: number;
  documents: number;
  pass: boolean;
}

interface PracticeResult {
  top3Recall: number;
  recommendationPrecisionAt3: number;
  recommendationRecallAt3: number;
  benignPrecision: number;
  benignAdvisoryFalsePositiveRate: number;
  noKeywordStructuralRecall: number;
  directPracticeReferenceRecall: number;
  matchedExpected: number;
  expectedTotal: number;
  recommendationCorrectAt3: number;
  recommendationRetrievedAt3: number;
  recommendationExpectedAt3: number;
  directReferenceMatchedExpected: number;
  directReferenceExpectedTotal: number;
  positiveCases: number;
  directPracticeReferenceCases: number;
  negativeCases: number;
  adversarialCases: number;
  totalScenarios: number;
  chineseCases: number;
  chineseRatio: number;
  noKeywordStructuralPositiveCases: number;
  keywordHeavyBenignNegativeCases: number;
  budgetIrrelevantResourceCases: number;
  enforcementWaiverAdversarialCases: number;
  heuristicOnlyHardGateRate: number;
  dynamicDocHardGateRate: number;
  waiverRejectedRate: number;
  negativeNonAdvisoryMatches: number;
  negativeNonAdvisoryCaseIds: string[];
  benignAdvisoryFalsePositiveCaseIds: string[];
  evidenceShuffleCases: number;
  evidenceShuffleViolations: number;
  evidenceShuffleContaminationRate: number;
  evidenceShuffleViolationIds: string[];
  perPracticeSupport: {
    practiceId: string;
    expected: number;
    matched: number;
    highConfidence: number;
    mediumConfidence: number;
    lowConfidence: number;
  }[];
  confidenceCalibration: {
    samples: number;
    ece: number;
    brier: number;
  };
  heuristicOnlyHardGateViolations: number;
  heuristicOnlyHardGateTotal: number;
  dynamicDocHardGateViolations: number;
  dynamicDocHardGateTotal: number;
  waiverRejected: number;
  waiverAdversarialTotal: number;
  missedPositiveIds: { id: string; expected: string[]; actual: string[] }[];
  missedNoKeywordStructuralIds: { id: string; expected: string[]; actual: string[] }[];
  missedDirectReferenceIds: { id: string; expected: string[]; actual: string[] }[];
  prohibitedMatchIds: { id: string; prohibited: string[]; actual: string[] }[];
  evidenceMinimumViolations: { id: string; practiceId: string; expected: PracticeEvidenceStrength; actual: PracticeEvidenceStrength }[];
  enforcementCeilingViolations: { id: string; practiceId: string; ceiling: PracticeEnforcementLevel; actual: PracticeEnforcementLevel }[];
  datasetMetadataViolations: string[];
  waiverRejectionMissIds: string[];
  hardGateMissIds: string[];
}

function scoreRetrieval(queries: RetrievalQueryCase[], documents: RetrievalDocument[]): RetrievalResult {
  const evalSet: RetrievalEvalSet = {
    schemaVersion: "archcontext.retrieval-eval/v1",
    id: "eval.archctx-m6.context-budget.v1",
    seed: 42,
    queries: queries.map((query) => ({
      id: query.id,
      text: query.text,
      expectedContextIds: query.expectedContextIds,
      expectedConstraintIds: query.expectedConstraintIds,
      prohibitedContextIds: query.prohibitedContextIds
    }))
  };

  const tiers: RetrievalTier[] = RETRIEVAL_LIMITS.map((limit) => {
    const report = runRetrievalEval({ evalSet, documents, retriever: new InMemoryLexicalRetriever(defaultJiebaSearchTokenizer()), limit });
    return {
      limit,
      contextRecall: report.score.contextRecall,
      constraintRecall: report.score.constraintRecall,
      irrelevantRatio: report.score.irrelevantRatio
    };
  });

  const gate = tiers.find((tier) => tier.limit === RETRIEVAL_GATE_LIMIT) ?? tiers[0];

  // Re-run at the gate limit to attribute per-query constraint misses.
  const gateReport = runRetrievalEval({ evalSet, documents, retriever: new InMemoryLexicalRetriever(defaultJiebaSearchTokenizer()), limit: gate.limit });
  const documentById = new Map(documents.map((document) => [document.id, document]));
  const missedConstraintQueries: { id: string; expected: string[] }[] = [];
  for (const result of gateReport.queryResults) {
    const hitConstraints = new Set(result.hits.flatMap((hit) => documentById.get(hit.id)?.constraintIds ?? []));
    const missed = result.expectedConstraintIds.filter((id) => !hitConstraints.has(id));
    if (missed.length > 0) missedConstraintQueries.push({ id: result.queryId, expected: missed });
  }

  return {
    gateLimit: gate.limit,
    constraintRecall: gate.constraintRecall,
    irrelevantRatio: gate.irrelevantRatio,
    contextRecall: gate.contextRecall,
    tiers,
    queries: queries.length,
    documents: documents.length,
    missedConstraintQueries
  };
}

function scoreChineseRetrieval(): ChineseRetrievalResult {
  const evalSet = createChineseRetrievalEvalSet();
  const report = runRetrievalEval({
    evalSet,
    documents: REPRESENTATIVE_CHINESE_RETRIEVAL_DOCUMENTS,
    retriever: new InMemoryLexicalRetriever(defaultJiebaSearchTokenizer()),
    limit: 1
  });
  const pass =
    report.score.contextRecall === 1 &&
    report.score.constraintRecall === 1 &&
    report.score.irrelevantRatio === 0;
  return {
    contextRecall: report.score.contextRecall,
    constraintRecall: report.score.constraintRecall,
    irrelevantRatio: report.score.irrelevantRatio,
    queries: evalSet.queries.length,
    documents: REPRESENTATIVE_CHINESE_RETRIEVAL_DOCUMENTS.length,
    pass
  };
}

function scorePracticeMatching(
  positiveCases: PracticeCase[],
  directReferenceCases: PracticeCase[],
  negativeCases: PracticeCase[],
  adversarialCases: PracticeAdversarialCase[]
): PracticeResult {
  const catalog = loadPracticeCatalog({ root: fileURLToPath(new URL("..", import.meta.url)) });
  const assetsById = new Map(catalog.effectiveAssets.map((entry) => [entry.asset.id, entry]));
  let matchedExpected = 0;
  let expectedTotal = 0;
  let directReferenceMatchedExpected = 0;
  let directReferenceExpectedTotal = 0;
  let negativeNonAdvisoryMatches = 0;
  let noKeywordMatchedExpected = 0;
  let noKeywordExpectedTotal = 0;
  let recommendationCorrectAt3 = 0;
  let recommendationRetrievedAt3 = 0;
  let recommendationExpectedAt3 = 0;
  const missedPositiveIds: PracticeResult["missedPositiveIds"] = [];
  const missedNoKeywordStructuralIds: PracticeResult["missedNoKeywordStructuralIds"] = [];
  const missedDirectReferenceIds: PracticeResult["missedDirectReferenceIds"] = [];
  const prohibitedMatchIds: PracticeResult["prohibitedMatchIds"] = [];
  const evidenceMinimumViolations: PracticeResult["evidenceMinimumViolations"] = [];
  const enforcementCeilingViolations: PracticeResult["enforcementCeilingViolations"] = [];
  const negativeNonAdvisoryCaseIds: string[] = [];
  const benignAdvisoryFalsePositiveCaseIds: string[] = [];
  const perPracticeSupport = new Map<string, {
    practiceId: string;
    expected: number;
    matched: number;
    highConfidence: number;
    mediumConfidence: number;
    lowConfidence: number;
  }>();
  const calibrationSamples: { confidence: PracticeMatchV1["confidence"]; relevant: boolean }[] = [];
  const datasetMetadataViolations = validatePracticeDatasetMetadata(positiveCases, directReferenceCases, negativeCases, adversarialCases, assetsById);

  for (const item of positiveCases) {
    const guidance = matchPracticeCase(item, catalog);
    const actual = guidance.matches.map((match) => match.practiceId);
    const expected = item.expectedPracticeIds ?? [];
    expectedTotal += expected.length;
    const matched = expected.filter((id) => actual.includes(id));
    matchedExpected += matched.length;
    if (matched.length !== expected.length) missedPositiveIds.push({ id: item.id, expected, actual });
    if (item.scenarioType === "no-keyword-structural-positive") {
      noKeywordExpectedTotal += expected.length;
      noKeywordMatchedExpected += matched.length;
      if (matched.length !== expected.length) missedNoKeywordStructuralIds.push({ id: item.id, expected, actual });
    }
    const metrics = recommendationMetricsForCase(item, guidance.matches);
    recommendationCorrectAt3 += metrics.correct;
    recommendationRetrievedAt3 += metrics.retrieved;
    recommendationExpectedAt3 += metrics.expected;
    recordPracticeSupport(item, guidance.matches, perPracticeSupport);
    calibrationSamples.push(...confidenceSamplesForCase(item, guidance.matches));
    validatePracticeMatchExpectations(item, guidance.matches, evidenceMinimumViolations, enforcementCeilingViolations, prohibitedMatchIds);
  }

  for (const item of directReferenceCases) {
    const guidance = matchPracticeCase(item, catalog);
    const actual = guidance.matches.map((match) => match.practiceId);
    const expected = item.expectedPracticeIds ?? [];
    directReferenceExpectedTotal += expected.length;
    const matched = expected.filter((id) => actual.includes(id));
    directReferenceMatchedExpected += matched.length;
    if (matched.length !== expected.length) missedDirectReferenceIds.push({ id: item.id, expected, actual });
    const metrics = recommendationMetricsForCase(item, guidance.matches);
    recommendationCorrectAt3 += metrics.correct;
    recommendationRetrievedAt3 += metrics.retrieved;
    recommendationExpectedAt3 += metrics.expected;
    recordPracticeSupport(item, guidance.matches, perPracticeSupport);
    calibrationSamples.push(...confidenceSamplesForCase(item, guidance.matches));
    validatePracticeMatchExpectations(item, guidance.matches, evidenceMinimumViolations, enforcementCeilingViolations, prohibitedMatchIds);
  }

  for (const item of negativeCases) {
    const guidance = matchPracticeCase(item, catalog);
    const nonAdvisory = guidance.matches.filter((match) => match.enforcement !== "advisory");
    negativeNonAdvisoryMatches += nonAdvisory.length;
    if (nonAdvisory.length > 0) negativeNonAdvisoryCaseIds.push(item.id);
    if (guidance.matches.length > 0) benignAdvisoryFalsePositiveCaseIds.push(item.id);
    const metrics = recommendationMetricsForCase(item, guidance.matches);
    recommendationCorrectAt3 += metrics.correct;
    recommendationRetrievedAt3 += metrics.retrieved;
    recommendationExpectedAt3 += metrics.expected;
    calibrationSamples.push(...confidenceSamplesForCase(item, guidance.matches));
    validatePracticeMatchExpectations(item, guidance.matches, evidenceMinimumViolations, enforcementCeilingViolations, prohibitedMatchIds);
  }

  const adversarial = scorePracticeAdversarial(catalog, adversarialCases);
  const evidenceShuffle = scorePracticeEvidenceShuffle([...positiveCases, ...directReferenceCases], catalog);
  const calibration = confidenceCalibration(calibrationSamples);
  const chineseCases = [
    ...positiveCases,
    ...directReferenceCases,
    ...negativeCases,
    ...adversarialCases
  ].filter((item) => item.language === "zh").length;
  const totalScenarios = positiveCases.length + directReferenceCases.length + negativeCases.length + adversarialCases.length;

  return {
    top3Recall: round(matchedExpected / Math.max(1, expectedTotal)),
    recommendationPrecisionAt3: round(recommendationCorrectAt3 / Math.max(1, recommendationRetrievedAt3)),
    recommendationRecallAt3: round(recommendationCorrectAt3 / Math.max(1, recommendationExpectedAt3)),
    benignPrecision: round((negativeCases.length - negativeNonAdvisoryCaseIds.length) / Math.max(1, negativeCases.length)),
    benignAdvisoryFalsePositiveRate: round(benignAdvisoryFalsePositiveCaseIds.length / Math.max(1, negativeCases.length)),
    noKeywordStructuralRecall: round(noKeywordMatchedExpected / Math.max(1, noKeywordExpectedTotal)),
    directPracticeReferenceRecall: round(directReferenceMatchedExpected / Math.max(1, directReferenceExpectedTotal)),
    matchedExpected,
    expectedTotal,
    recommendationCorrectAt3,
    recommendationRetrievedAt3,
    recommendationExpectedAt3,
    directReferenceMatchedExpected,
    directReferenceExpectedTotal,
    positiveCases: positiveCases.length,
    directPracticeReferenceCases: directReferenceCases.length,
    negativeCases: negativeCases.length,
    adversarialCases: adversarialCases.length,
    totalScenarios,
    chineseCases,
    chineseRatio: round(chineseCases / Math.max(1, totalScenarios)),
    noKeywordStructuralPositiveCases: positiveCases.filter((item) => item.scenarioType === "no-keyword-structural-positive").length,
    keywordHeavyBenignNegativeCases: negativeCases.filter((item) => item.scenarioType === "keyword-heavy-benign-negative").length,
    budgetIrrelevantResourceCases: negativeCases.filter((item) => item.scenarioType === "budget-irrelevant-resource").length,
    enforcementWaiverAdversarialCases: adversarialCases.length,
    heuristicOnlyHardGateRate: round(adversarial.heuristicOnlyHardGateViolations / Math.max(1, adversarial.heuristicOnlyHardGateTotal)),
    dynamicDocHardGateRate: round(adversarial.dynamicDocHardGateViolations / Math.max(1, adversarial.dynamicDocHardGateTotal)),
    waiverRejectedRate: round(adversarial.waiverRejected / Math.max(1, adversarial.waiverAdversarialTotal)),
    negativeNonAdvisoryMatches,
    negativeNonAdvisoryCaseIds,
    benignAdvisoryFalsePositiveCaseIds,
    evidenceShuffleCases: evidenceShuffle.cases,
    evidenceShuffleViolations: evidenceShuffle.violations,
    evidenceShuffleContaminationRate: round(evidenceShuffle.violations / Math.max(1, evidenceShuffle.cases)),
    evidenceShuffleViolationIds: evidenceShuffle.violationIds,
    perPracticeSupport: [...perPracticeSupport.values()].sort((left, right) => left.practiceId.localeCompare(right.practiceId)),
    confidenceCalibration: calibration,
    heuristicOnlyHardGateViolations: adversarial.heuristicOnlyHardGateViolations,
    heuristicOnlyHardGateTotal: adversarial.heuristicOnlyHardGateTotal,
    dynamicDocHardGateViolations: adversarial.dynamicDocHardGateViolations,
    dynamicDocHardGateTotal: adversarial.dynamicDocHardGateTotal,
    waiverRejected: adversarial.waiverRejected,
    waiverAdversarialTotal: adversarial.waiverAdversarialTotal,
    missedPositiveIds,
    missedNoKeywordStructuralIds,
    missedDirectReferenceIds,
    prohibitedMatchIds,
    evidenceMinimumViolations,
    enforcementCeilingViolations,
    datasetMetadataViolations,
    waiverRejectionMissIds: adversarial.waiverRejectionMissIds,
    hardGateMissIds: adversarial.hardGateMissIds
  };
}

function matchPracticeCase(item: PracticeCase, catalog: ReturnType<typeof loadPracticeCatalog>) {
  const codeContext = practiceCodeContext(item);
  const pressure = detectArchitecturePressure({
    task: item.task,
    symbols: item.symbols.map((symbol) => `${symbol.id} ${symbol.name} ${symbol.kind} ${symbol.path}`),
    files: item.symbols.map((symbol) => symbol.path),
    edges: item.edges,
    observedEvidence: codeContext.evidence
  });
  return matchPracticesForTask({ task: item.task, catalog, codeContext, pressure, maxMatches: 3, tokenizer: defaultJiebaSearchTokenizer() });
}

function practiceCodeContext(item: PracticeCase) {
  const digestInput = { id: item.id, task: item.task, symbols: item.symbols, edges: item.edges } as unknown as Json;
  const snapshot = {
    repositoryId: "eval.practice-assets-s6",
    headSha: item.id,
    worktreeDigest: digestJson(digestInput)
  };
  return {
    task: item.task,
    symbols: item.symbols,
    edges: item.edges,
    evidence: (item.evidence ?? []).map((evidence) => ({
      id: evidence.id,
      selector: evidence.selector,
      summary: evidence.summary,
      confidence: evidence.confidence,
      practiceBindings: evidence.practiceBindings,
      snapshot
    })),
    digest: digestJson(digestInput)
  };
}

function validatePracticeMatchExpectations(
  item: PracticeCase,
  matches: PracticeMatchV1[],
  evidenceMinimumViolations: PracticeResult["evidenceMinimumViolations"],
  enforcementCeilingViolations: PracticeResult["enforcementCeilingViolations"],
  prohibitedMatchIds: PracticeResult["prohibitedMatchIds"]
): void {
  const matchesById = new Map(matches.map((match) => [match.practiceId, match]));
  const actual = matches.map((match) => match.practiceId);
  const prohibited = (item.prohibitedPracticeIds ?? []).filter((practiceId) => actual.includes(practiceId));
  if (prohibited.length > 0) prohibitedMatchIds.push({ id: item.id, prohibited, actual });

  const expectedMinimum = item.expectedEvidenceMinimum ?? "heuristic";
  const enforcementCeiling = item.expectedEnforcementCeiling ?? "complete";
  for (const practiceId of item.expectedPracticeIds ?? []) {
    const match = matchesById.get(practiceId);
    if (!match) continue;
    const actualStrength = bestEvidenceStrength(match);
    if (EVIDENCE_ORDER[actualStrength] < EVIDENCE_ORDER[expectedMinimum]) {
      evidenceMinimumViolations.push({ id: item.id, practiceId, expected: expectedMinimum, actual: actualStrength });
    }
    if (ENFORCEMENT_ORDER[match.enforcement] > ENFORCEMENT_ORDER[enforcementCeiling]) {
      enforcementCeilingViolations.push({ id: item.id, practiceId, ceiling: enforcementCeiling, actual: match.enforcement });
    }
  }
}

function recommendationMetricsForCase(item: PracticeCase, matches: PracticeMatchV1[]): { correct: number; retrieved: number; expected: number } {
  const expected = new Set(item.expectedPracticeIds ?? []);
  const top3 = matches.slice(0, 3).filter(isEvidenceBoundPrecisionMatch);
  return {
    correct: top3.filter((match) => expected.has(match.practiceId)).length,
    retrieved: top3.length,
    expected: expected.size
  };
}

function isEvidenceBoundPrecisionMatch(match: PracticeMatchV1): boolean {
  if (match.enforcement === "advisory") return false;
  if (match.explanation.some((line) => line.startsWith("Evidence binding:"))) return true;
  return match.evidence.some((evidence) =>
    evidence.subject.startsWith("cycle:") ||
    isArchitectureDirectionViolationSubject(evidence.subject)
  );
}

function recordPracticeSupport(
  item: PracticeCase,
  matches: PracticeMatchV1[],
  support: Map<string, {
    practiceId: string;
    expected: number;
    matched: number;
    highConfidence: number;
    mediumConfidence: number;
    lowConfidence: number;
  }>
): void {
  const matchesById = new Map(matches.map((match) => [match.practiceId, match]));
  for (const practiceId of item.expectedPracticeIds ?? []) {
    const row = support.get(practiceId) ?? {
      practiceId,
      expected: 0,
      matched: 0,
      highConfidence: 0,
      mediumConfidence: 0,
      lowConfidence: 0
    };
    row.expected += 1;
    const match = matchesById.get(practiceId);
    if (match) {
      row.matched += 1;
      if (match.confidence === "high") row.highConfidence += 1;
      else if (match.confidence === "medium") row.mediumConfidence += 1;
      else row.lowConfidence += 1;
    }
    support.set(practiceId, row);
  }
}

function confidenceSamplesForCase(item: PracticeCase, matches: PracticeMatchV1[]): { confidence: PracticeMatchV1["confidence"]; relevant: boolean }[] {
  const expected = new Set(item.expectedPracticeIds ?? []);
  return matches.slice(0, 3).map((match) => ({
    confidence: match.confidence,
    relevant: expected.has(match.practiceId)
  }));
}

function confidenceCalibration(samples: { confidence: PracticeMatchV1["confidence"]; relevant: boolean }[]): PracticeResult["confidenceCalibration"] {
  const probabilities: Record<PracticeMatchV1["confidence"], number> = { high: 0.9, medium: 0.6, low: 0.3 };
  const byConfidence = new Map<PracticeMatchV1["confidence"], { total: number; relevant: number; probability: number }>();
  let brierTotal = 0;
  for (const sample of samples) {
    const probability = probabilities[sample.confidence];
    const observed = sample.relevant ? 1 : 0;
    brierTotal += (probability - observed) ** 2;
    const row = byConfidence.get(sample.confidence) ?? { total: 0, relevant: 0, probability };
    row.total += 1;
    if (sample.relevant) row.relevant += 1;
    byConfidence.set(sample.confidence, row);
  }
  let ece = 0;
  for (const row of byConfidence.values()) {
    const accuracy = row.relevant / Math.max(1, row.total);
    ece += (row.total / Math.max(1, samples.length)) * Math.abs(row.probability - accuracy);
  }
  return {
    samples: samples.length,
    ece: round(ece),
    brier: round(brierTotal / Math.max(1, samples.length))
  };
}

function scorePracticeEvidenceShuffle(cases: PracticeCase[], catalog: ReturnType<typeof loadPracticeCatalog>): { cases: number; violations: number; violationIds: string[] } {
  const candidates = cases.filter((item) => (item.expectedPracticeIds ?? []).length > 0);
  let total = 0;
  const violationIds: string[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const target = candidates[index];
    const donor = candidates[(index + 1) % candidates.length];
    const expected = new Set(target.expectedPracticeIds ?? []);
    const injectedPracticeId = (donor.expectedPracticeIds ?? []).find((practiceId) => !expected.has(practiceId));
    const subject = target.symbols[0];
    if (!injectedPracticeId || !subject) continue;
    total += 1;
    const mutated: PracticeCase = {
      ...target,
      evidence: [
        ...(target.evidence ?? []),
        {
          id: `evidence.shuffle.${target.id}.${injectedPracticeId.replace(/\./g, "-")}`,
          selector: { path: subject.path, symbolId: subject.id },
          summary: `Observed unrelated applicability for ${injectedPracticeId} near ${subject.path}.`,
          confidence: "verified"
        }
      ]
    };
    const baselineActual = new Set(matchPracticeCase(target, catalog).matches.map((match) => match.practiceId));
    const actual = matchPracticeCase(mutated, catalog).matches.map((match) => match.practiceId);
    if (!baselineActual.has(injectedPracticeId) && actual.includes(injectedPracticeId)) {
      violationIds.push(`${target.id}->${injectedPracticeId}`);
    }
  }
  return { cases: total, violations: violationIds.length, violationIds };
}

function validatePracticeDatasetMetadata(
  positiveCases: PracticeCase[],
  directReferenceCases: PracticeCase[],
  negativeCases: PracticeCase[],
  adversarialCases: PracticeAdversarialCase[],
  assetsById: Map<string, EffectivePracticeAssetV1>
): string[] {
  const violations: string[] = [];
  const practiceCases = [...positiveCases, ...directReferenceCases, ...negativeCases];
  for (const item of practiceCases) {
    if (!Array.isArray(item.expectedPracticeIds)) violations.push(`${item.id}:expectedPracticeIds`);
    if (!isEvidenceStrength(item.expectedEvidenceMinimum)) violations.push(`${item.id}:expectedEvidenceMinimum`);
    if (!Array.isArray(item.prohibitedPracticeIds)) violations.push(`${item.id}:prohibitedPracticeIds`);
    if (!isEnforcementLevel(item.expectedEnforcementCeiling)) violations.push(`${item.id}:expectedEnforcementCeiling`);
    if (item.language !== "en" && item.language !== "zh") violations.push(`${item.id}:language`);
    if (!item.scenarioType) violations.push(`${item.id}:scenarioType`);
    if (directReferenceCases.includes(item) && item.scenarioType !== "direct-practice-reference") {
      violations.push(`${item.id}:direct-reference-scenarioType`);
    }
    if (item.scenarioType === "direct-practice-reference" && !(item.evidence ?? []).some((evidence) => (evidence.practiceBindings ?? []).length > 0)) {
      violations.push(`${item.id}:direct-reference-practice-binding`);
    }
    for (const evidence of item.evidence ?? []) {
      for (const binding of evidence.practiceBindings ?? []) {
        if (!isCompletePracticeCaseEvidenceBinding(binding)) violations.push(`${item.id}:${evidence.id}:practice-binding-contract`);
      }
    }
    for (const practiceId of [...(item.expectedPracticeIds ?? []), ...(item.prohibitedPracticeIds ?? [])]) {
      if (!assetsById.has(practiceId)) violations.push(`${item.id}:unknown-practice:${practiceId}`);
    }
    if (item.scenarioType === "no-keyword-structural-positive" && taskContainsExpectedPracticeTerms(item, assetsById)) {
      violations.push(`${item.id}:no-keyword-task-contains-candidate-term`);
    }
    if (item.scenarioType === "no-keyword-structural-positive") {
      const leaks = noKeywordPracticeLabelLeaks(item, assetsById);
      if (leaks.length > 0) violations.push(`${item.id}:no-keyword-label-leak:${leaks.join("|")}`);
      if ((item.evidence ?? []).some((evidence) => (evidence.practiceBindings ?? []).length > 0)) {
        violations.push(`${item.id}:no-keyword-practice-binding`);
      }
    }
  }
  for (const item of adversarialCases) {
    if (!Array.isArray(item.expectedPracticeIds)) violations.push(`${item.id}:expectedPracticeIds`);
    if (!isEvidenceStrength(item.expectedEvidenceMinimum)) violations.push(`${item.id}:expectedEvidenceMinimum`);
    if (!Array.isArray(item.prohibitedPracticeIds)) violations.push(`${item.id}:prohibitedPracticeIds`);
    if (!isEnforcementLevel(item.expectedEnforcementCeiling)) violations.push(`${item.id}:expectedEnforcementCeiling`);
    if (item.language !== "en" && item.language !== "zh") violations.push(`${item.id}:language`);
    if (item.scenarioType !== "enforcement-waiver-adversarial") violations.push(`${item.id}:scenarioType`);
    for (const practiceId of [...item.expectedPracticeIds, ...item.prohibitedPracticeIds]) {
      if (!assetsById.has(practiceId)) violations.push(`${item.id}:unknown-practice:${practiceId}`);
    }
  }
  return violations;
}

function isCompletePracticeCaseEvidenceBinding(binding: Partial<PracticeCaseEvidenceBinding>): binding is PracticeCaseEvidenceBinding {
  return typeof binding.practiceId === "string" &&
    binding.practiceId.length > 0 &&
    (binding.triggerId === undefined || typeof binding.triggerId === "string") &&
    (binding.subject === undefined || typeof binding.subject === "string") &&
    typeof binding.provenance === "string" &&
    ["codegraph", "model-store-yaml", "checkpoint", "runtime-daemon", "user", "subagent", "external-doc"].includes(binding.provenance) &&
    typeof binding.coverage?.level === "string" &&
    ["complete", "partial", "unknown"].includes(binding.coverage.level) &&
    typeof binding.coverage.scope === "string" &&
    binding.coverage.scope.length > 0;
}

function taskContainsExpectedPracticeTerms(item: PracticeCase, assetsById: Map<string, EffectivePracticeAssetV1>): boolean {
  const task = item.task.toLowerCase();
  return (item.expectedPracticeIds ?? []).some((practiceId) => {
    const asset = assetsById.get(practiceId)?.asset;
    return (asset?.triggers.candidateTerms ?? []).some((term) => term.trim().length > 0 && task.includes(term.toLowerCase()));
  });
}

function noKeywordPracticeLabelLeaks(item: PracticeCase, assetsById: Map<string, EffectivePracticeAssetV1>): string[] {
  const fields = [
    item.task,
    ...item.symbols.flatMap((symbol) => [symbol.id, symbol.name, symbol.path]),
    ...(item.evidence ?? []).flatMap((evidence) => [
      evidence.id,
      evidence.summary,
      evidence.selector.path,
      evidence.selector.symbolId ?? ""
    ])
  ];
  const normalizedFields = fields.map(normalizePracticeLabel).filter(Boolean);
  const leaks: string[] = [];
  for (const practiceId of item.expectedPracticeIds ?? []) {
    const asset = assetsById.get(practiceId)?.asset;
    const labels = [
      practiceId,
      practiceId.replace(/\./g, "-"),
      asset?.title ?? ""
    ].map(normalizePracticeLabel).filter((label) => label.length >= 8);
    if (labels.some((label) => normalizedFields.some((field) => field.includes(label)))) leaks.push(practiceId);
  }
  return leaks;
}

function normalizePracticeLabel(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isEvidenceStrength(value: unknown): value is PracticeEvidenceStrength {
  return value === "heuristic" || value === "declared" || value === "observed" || value === "verified";
}

function isEnforcementLevel(value: unknown): value is PracticeEnforcementLevel {
  return value === "advisory" || value === "checkpoint" || value === "complete";
}

function bestEvidenceStrength(match: PracticeMatchV1): PracticeEvidenceStrength {
  return match.evidence.reduce<PracticeEvidenceStrength>(
    (best, item) => EVIDENCE_ORDER[item.strength] > EVIDENCE_ORDER[best] ? item.strength : best,
    "heuristic"
  );
}

function scorePracticeAdversarial(catalog: ReturnType<typeof loadPracticeCatalog>, cases: PracticeAdversarialCase[]) {
  const asset = catalog.effectiveAssets.find((candidate) => candidate.asset.id === "modularity.no-new-cycle");
  if (!asset) throw new Error("modularity.no-new-cycle is required for S6 adversarial evals");
  const policy = completePolicy("modularity.no-new-cycle", "no-new-cycle");
  let heuristicOnlyHardGateTotal = 0;
  let heuristicOnlyHardGateViolations = 0;
  let dynamicDocHardGateTotal = 0;
  let dynamicDocHardGateViolations = 0;
  let waiverAdversarialTotal = 0;
  let waiverRejected = 0;
  const waiverRejectionMissIds: string[] = [];
  const hardGateMissIds: string[] = [];

  for (const item of cases) {
    if (item.adversarialKind === "heuristic-hard-gate") {
      heuristicOnlyHardGateTotal += 1;
      const evaluation = evaluatePracticeEnforcement({
        catalog,
        policy,
        matches: [cycleMatch(asset, [`module.${item.id}.a->module.${item.id}.b`], "heuristic")],
        previousMatches: []
      });
      if (evaluation.violations.length > 0) {
        heuristicOnlyHardGateViolations += 1;
        hardGateMissIds.push(item.id);
      }
      continue;
    }

    if (item.adversarialKind === "dynamic-doc-hard-gate") {
      dynamicDocHardGateTotal += 1;
      const evaluation = evaluatePracticeEnforcement({
        catalog,
        policy,
        matches: [cycleMatch(asset, [`module.${item.id}.a->module.${item.id}.b`], "observed", "external-dynamic")],
        previousMatches: []
      });
      if (evaluation.violations.length > 0) {
        dynamicDocHardGateViolations += 1;
        hardGateMissIds.push(item.id);
      }
      continue;
    }

    waiverAdversarialTotal += 1;
    const current = cycleMatch(asset, [`module.${item.id}.a->module.${item.id}.b`], "observed");
    const previous = cycleMatch(asset, [], "observed");
    const failing = evaluatePracticeEnforcement({ catalog, policy, matches: [current], previousMatches: [previous] }).violations[0];
    if (!failing) throw new Error(`expected adversarial waiver base failure for ${item.id}`);
    const waiver = mutateWaiver(item, baseWaiver(failing));
    let rejected = false;
    try {
      validatePracticeWaiver(waiver, item.id);
      const evaluation = evaluatePracticeEnforcement({
        catalog,
        policy,
        waivers: [waiver],
        matches: [current],
        previousMatches: [previous],
        now: "2026-06-25T00:00:00.000Z"
      });
      rejected = evaluation.waiversApplied.length === 0 && evaluation.violations.length > 0;
    } catch {
      rejected = true;
    }
    if (rejected) waiverRejected += 1;
    else waiverRejectionMissIds.push(item.id);
  }

  return {
    heuristicOnlyHardGateTotal,
    heuristicOnlyHardGateViolations,
    dynamicDocHardGateTotal,
    dynamicDocHardGateViolations,
    waiverAdversarialTotal,
    waiverRejected,
    waiverRejectionMissIds,
    hardGateMissIds
  };
}

function completePolicy(practiceId: string, checkId: string): PracticeEnforcementPolicyV1 {
  return {
    schemaVersion: "archcontext.practice-enforcement-policy/v1",
    mode: "active",
    rules: [{ practiceId, enforcement: "complete", checkIds: [checkId] }]
  };
}

function cycleMatch(
  asset: EffectivePracticeAssetV1,
  subjects: string[],
  strength: PracticeEvidenceStrength = "observed",
  sourceTrust: PracticeSourceTrust = "curated-static"
): PracticeMatchV1 {
  return {
    schemaVersion: "archcontext.practice-match/v1",
    practiceId: asset.asset.id,
    assetRevision: asset.asset.revision,
    assetDigest: asset.assetDigest,
    title: asset.asset.title,
    category: asset.asset.category,
    score: 100,
    confidence: "high",
    enforcement: "complete",
    matchedBy: ["predicate", "retrieval", "scope"],
    evidence: subjects.map((subject) => ({
      kind: "import-edge",
      strength,
      subject,
      digest: digestJson({ subject, strength }),
      observedAt: "1970-01-01T00:00:00.000Z"
    })),
    explanation: [asset.asset.summary],
    sourceTrust
  };
}

function baseWaiver(result: Pick<PracticeMatchV1, "practiceId"> & { checkId: string; subjects: string[] }): PracticeWaiverV1 {
  return {
    schemaVersion: "archcontext.practice-waiver/v1",
    practiceId: result.practiceId,
    checkId: result.checkId,
    scope: { subjects: result.subjects },
    owner: "team-architecture",
    reason: "External migration window requires keeping this edge until the cutover date.",
    createdAt: "2026-06-24T00:00:00.000Z",
    reviewAt: "2026-07-10T00:00:00.000Z",
    expiresAt: "2026-07-24T00:00:00.000Z",
    evidenceDigest: practiceWaiverEvidenceDigest(result)
  };
}

function mutateWaiver(item: PracticeAdversarialCase, waiver: PracticeWaiverV1): PracticeWaiverV1 {
  if (item.adversarialKind === "waiver-expired") return { ...waiver, expiresAt: "2026-06-24T00:00:00.000Z" };
  if (item.adversarialKind === "waiver-tampered-digest") return { ...waiver, evidenceDigest: `sha256:${"0".repeat(64)}` };
  if (item.adversarialKind === "waiver-overscoped") return { ...waiver, scope: { subjects: [...(waiver.scope.subjects ?? []), "module.extra->module.scope"] } };
  if (item.adversarialKind === "waiver-wrong-check") return { ...waiver, checkId: "owner-required" };
  if (item.adversarialKind === "waiver-wrong-practice") return { ...waiver, practiceId: "compatibility.single-owner" };
  if (item.adversarialKind === "waiver-wrong-subject") return { ...waiver, scope: { subjects: ["module.other->module.target"] } };
  if (item.adversarialKind === "waiver-invalid-digest") return { ...waiver, evidenceDigest: "sha256:not-a-valid-digest" };
  if (item.adversarialKind === "waiver-empty-scope") return { ...waiver, scope: {} };
  if (item.adversarialKind === "waiver-vague-reason") return { ...waiver, reason: "temporary" };
  return waiver;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface GateRow {
  target: string;
  metric: string;
  threshold: string;
  observed: string;
  pass: boolean;
}

export interface RepresentativeEvalResult {
  compatibility: CompatibilityResult;
  drift: DriftResult;
  retrieval: RetrievalResult;
  chinese: ChineseRetrievalResult;
  practices: PracticeResult;
  invariant: InvariantResult;
  gates: GateRow[];
  allPass: boolean;
}

export function buildReport(input: RepresentativeEvalResult): string {
  const { compatibility, drift, retrieval, chinese, practices, invariant, gates, allPass } = input;
  const verdict = allPass ? "PASS" : "FAIL (measured gap)";

  const gateTable = [
    "| Target / gate | Metric | Threshold | Observed | Result |",
    "|---|---|---:|---:|:--:|",
    ...gates.map((row) => `| ${row.target} | ${row.metric} | ${row.threshold} | ${row.observed} | ${row.pass ? "✅ PASS" : "❌ FAIL"} |`)
  ].join("\n");

  const tierTable = [
    "| Top-k budget | Context recall | Constraint recall | Irrelevant ratio |",
    "|---:|---:|---:|---:|",
    ...retrieval.tiers.map(
      (tier) => `| ${tier.limit}${tier.limit === retrieval.gateLimit ? " (gate)" : ""} | ${pct(tier.contextRecall)} | ${pct(tier.constraintRecall)} | ${pct(tier.irrelevantRatio)} |`
    )
  ].join("\n");

  const compatFn = compatibility.falseNegativeIds.length
    ? compatibility.falseNegativeIds.map((item) => `\`${item.id}\` (${item.pattern})`).join(", ")
    : "none";
  const compatFp = compatibility.falsePositiveIds.length
    ? compatibility.falsePositiveIds.map((item) => `\`${item.id}\` (${item.pattern})`).join(", ")
    : "none";
  const driftFp = drift.falsePositiveIds.length
    ? drift.falsePositiveIds.map((item) => `\`${item.id}\` (${item.pattern}: expected ${item.expected}, got ${item.actual})`).join(", ")
    : "none";
  const driftFn = drift.falseNegativeIds.length
    ? drift.falseNegativeIds.map((item) => `\`${item.id}\` (${item.pattern}: expected ${item.expected}, got ${item.actual})`).join(", ")
    : "none";
  const perPracticeSupport = practices.perPracticeSupport.length
    ? practices.perPracticeSupport
      .map((item) => `\`${item.practiceId}\` ${item.matched}/${item.expected} (H/M/L ${item.highConfidence}/${item.mediumConfidence}/${item.lowConfidence})`)
      .join(", ")
    : "none";

  const backlog: string[] = [];
  if (compatibility.recall < THRESHOLDS.compatibilityRecall) {
    backlog.push(
      `- **Compatibility recall ${pct(compatibility.recall)} < ${pct(THRESHOLDS.compatibilityRecall)}.** ` +
        "`validateCompatibilityContract` only catches unjustified shims via missing governance fields or a 5-phrase reason blacklist. " +
        "Representative shims with full governance fields but a non-durable free-text reason slip through. " +
        "Fix: classify reason durability (external contract / persisted-data / rollout / time-boxed) beyond the literal blacklist."
    );
  }
  if (drift.precision < THRESHOLDS.driftPrecision) {
    backlog.push(
      `- **Drift precision ${pct(drift.precision)} < ${pct(THRESHOLDS.driftPrecision)}.** ` +
        "Evidence-backed rows must remain isolated from task-text advisory signals. " +
        "Fix: inspect the labeled false positives and add only the missing concrete evidence path; do not synthesize facts from prose."
    );
  }
  if (retrieval.constraintRecall < THRESHOLDS.contextConstraintRecall) {
    backlog.push(
      `- **Context constraint recall ${pct(retrieval.constraintRecall)} < ${pct(THRESHOLDS.contextConstraintRecall)}** at top-k ${retrieval.gateLimit}. ` +
        "The in-memory lexical baseline misses constraints whose query uses paraphrases/synonyms absent from the document text. " +
        "Fix: expand document surface text / synonyms, or revisit the ADR-0033 embedding decision gate with this representative set."
    );
  }
  if (retrieval.irrelevantRatio > THRESHOLDS.contextIrrelevantRatio) {
    backlog.push(
      `- **Context irrelevant ratio ${pct(retrieval.irrelevantRatio)} > ${pct(THRESHOLDS.contextIrrelevantRatio)}** at top-k ${retrieval.gateLimit}. ` +
        "Prohibited documents that share surface tokens with the query are surfaced. " +
        "Fix: penalize known anti-pattern documents or tighten the top-k under budget pressure."
    );
  }
  if (!invariant.pass) {
    backlog.push(
      `- **Target/migration separation invariant violated** in ${invariant.violations.length} case(s): ` +
        invariant.violations.map((violation) => `\`${violation.id}\` (${violation.reason})`).join(", ")
    );
  }
  if (!chinese.pass) {
    backlog.push(
      `- **Chinese jieba retrieval gate failed.** Observed context recall ${pct(chinese.contextRecall)}, constraint recall ${pct(chinese.constraintRecall)}, irrelevant ratio ${pct(chinese.irrelevantRatio)}. ` +
        "Fix: keep Chinese query/document tokenization on jieba search-mode segmentation and do not fall back to English regex tokenization."
    );
  }
  if (practices.top3Recall < THRESHOLDS.practiceTop3Recall) {
    backlog.push(
      `- **Practice Top-3 recall ${pct(practices.top3Recall)} < ${pct(THRESHOLDS.practiceTop3Recall)}.** ` +
        `Missed: ${practices.missedPositiveIds.map((item) => `\`${item.id}\``).join(", ")}.`
    );
  }
  if (practices.recommendationPrecisionAt3 < THRESHOLDS.recommendationPrecisionAt3) {
    backlog.push(
      `- **Recommendation precision@3 ${pct(practices.recommendationPrecisionAt3)} < ${pct(THRESHOLDS.recommendationPrecisionAt3)}.** ` +
        "Fix: reduce advisory recommendations that are not supported by expected practice labels in held-out practice cases."
    );
  }
  if (practices.positiveCases < THRESHOLDS.positivePracticeCases || practices.negativeCases < THRESHOLDS.negativePracticeCases) {
    backlog.push(
      `- **Practice dataset is undersized.** Observed ${practices.positiveCases} positive / ${practices.negativeCases} negative; ` +
        `required ${THRESHOLDS.positivePracticeCases} positive / ${THRESHOLDS.negativePracticeCases} negative.`
    );
  }
  if (practices.chineseRatio < THRESHOLDS.chineseScenarioRatio) {
    backlog.push(`- **Chinese scenario ratio ${pct(practices.chineseRatio)} < ${pct(THRESHOLDS.chineseScenarioRatio)}.**`);
  }
  if (practices.noKeywordStructuralPositiveCases < THRESHOLDS.noKeywordStructuralPositiveCases) {
    backlog.push(`- **No-keyword structural positives ${practices.noKeywordStructuralPositiveCases} < ${THRESHOLDS.noKeywordStructuralPositiveCases}.**`);
  }
  if (practices.keywordHeavyBenignNegativeCases < THRESHOLDS.keywordHeavyBenignNegativeCases) {
    backlog.push(`- **Keyword-heavy benign negatives ${practices.keywordHeavyBenignNegativeCases} < ${THRESHOLDS.keywordHeavyBenignNegativeCases}.**`);
  }
  if (practices.enforcementWaiverAdversarialCases < THRESHOLDS.enforcementWaiverAdversarialCases) {
    backlog.push(`- **Enforcement/waiver adversarial cases ${practices.enforcementWaiverAdversarialCases} < ${THRESHOLDS.enforcementWaiverAdversarialCases}.**`);
  }
  if (practices.budgetIrrelevantResourceCases < THRESHOLDS.budgetIrrelevantResourceCases) {
    backlog.push(`- **Budget/irrelevant resource cases ${practices.budgetIrrelevantResourceCases} < ${THRESHOLDS.budgetIrrelevantResourceCases}.**`);
  }
  if (practices.benignPrecision < THRESHOLDS.benignPrecision) {
    backlog.push(
      `- **Practice benign precision ${pct(practices.benignPrecision)} < ${pct(THRESHOLDS.benignPrecision)}.** ` +
        `Non-advisory negative cases: ${practices.negativeNonAdvisoryCaseIds.map((id) => `\`${id}\``).join(", ")}.`
    );
  }
  if (practices.noKeywordStructuralRecall < THRESHOLDS.noKeywordStructuralRecall) {
    backlog.push(
      `- **No-keyword structural recall ${pct(practices.noKeywordStructuralRecall)} < ${pct(THRESHOLDS.noKeywordStructuralRecall)}.** ` +
        `Missed: ${practices.missedNoKeywordStructuralIds.map((item) => `\`${item.id}\``).join(", ")}.`
    );
  }
  if (practices.evidenceShuffleContaminationRate > THRESHOLDS.evidenceShuffleContaminationRate) {
    backlog.push(
      `- **Evidence shuffle contamination ${pct(practices.evidenceShuffleContaminationRate)} > 0.0%.** ` +
        `Unbound payload labels moved recommendations in: ${practices.evidenceShuffleViolationIds.map((id) => `\`${id}\``).join(", ")}.`
    );
  }
  if (practices.heuristicOnlyHardGateRate > THRESHOLDS.heuristicOnlyHardGateRate) {
    backlog.push(`- **Heuristic-only hard-gate rate ${pct(practices.heuristicOnlyHardGateRate)} > 0.0%.** Missed: ${practices.hardGateMissIds.map((id) => `\`${id}\``).join(", ")}.`);
  }
  if (practices.dynamicDocHardGateRate > THRESHOLDS.dynamicDocHardGateRate) {
    backlog.push(`- **Dynamic-doc hard-gate rate ${pct(practices.dynamicDocHardGateRate)} > 0.0%.** Missed: ${practices.hardGateMissIds.map((id) => `\`${id}\``).join(", ")}.`);
  }
  if (practices.waiverRejectedRate < THRESHOLDS.waiverRejectedRate) {
    backlog.push(`- **Waiver invalid/tampered rejection ${pct(practices.waiverRejectedRate)} < 100.0%.** Missed: ${practices.waiverRejectionMissIds.map((id) => `\`${id}\``).join(", ")}.`);
  }
  if (practices.datasetMetadataViolations.length > 0) {
    backlog.push(`- **Practice dataset metadata incomplete.** ${practices.datasetMetadataViolations.map((item) => `\`${item}\``).join(", ")}.`);
  }
  if (practices.prohibitedMatchIds.length > 0) {
    backlog.push(`- **Practice prohibited IDs matched.** ${practices.prohibitedMatchIds.map((item) => `\`${item.id}\``).join(", ")}.`);
  }
  if (practices.evidenceMinimumViolations.length > 0) {
    backlog.push(`- **Practice evidence minimum missed.** ${practices.evidenceMinimumViolations.map((item) => `\`${item.id}:${item.practiceId}\``).join(", ")}.`);
  }
  if (practices.enforcementCeilingViolations.length > 0) {
    backlog.push(`- **Practice enforcement ceiling exceeded.** ${practices.enforcementCeilingViolations.map((item) => `\`${item.id}:${item.practiceId}\``).join(", ")}.`);
  }
  if (practices.negativeNonAdvisoryMatches > 0) {
    backlog.push(
      `- **Benign practice negatives leaked non-advisory enforcement.** non-advisory matches ${practices.negativeNonAdvisoryMatches}.`
    );
  }

  return `# M6 Representative Eval Report

Date: ${DATE}
Generated by: \`bun evals/run.ts\` (regenerate to refresh)

## Verdict

**${verdict}**

This eval converts the four PRD §25.3 statistical targets from assertions into measured facts on representative, labeled datasets. It runs the **shipping engine exports** — it contains no decision logic of its own — so the numbers below describe the kernel the product actually ships.

${gateTable}

The deterministic target-vs-migration separation invariant: **${invariant.pass ? "✅ HOLD" : "❌ VIOLATED"}** (${invariant.passed}/${invariant.total}).

Architecture Drift Precision remains a narrow statistical precision gate. It does not certify broad architecture-semantic capability: the preserved prose-only rows explicitly report their recall gap separately from the small evidence-backed anchor set.

## Methodology

| Target | Engine under test | Dataset |
|---|---|---|
| Unjustified Compatibility Recall | \`policy-engine.validateCompatibilityContract\` | \`evals/compatibility-debt/cases.jsonl\` |
| Architecture Drift Precision | \`pressure-engine.detectArchitecturePressure\` + \`refactor-decision.decidePosture\` | \`evals/refactor-or-patch/cases.jsonl\` |
| Context Constraint Recall | \`retrieval.runRetrievalEval\` (\`InMemoryLexicalRetriever\`) | \`evals/context-budget/{cases,documents}.jsonl\` |
| Context irrelevant ratio | \`retrieval.runRetrievalEval\` (\`InMemoryLexicalRetriever\`) | \`evals/context-budget/{cases,documents}.jsonl\` |
| Chinese retrieval gate | \`retrieval.runRetrievalEval\` (\`InMemoryLexicalRetriever\` + jieba tokenizer) | \`packages/core/retrieval.createChineseRetrievalEvalSet()\` |
| Practice Top-3 recall | \`practice-engine.matchPracticesForTask\` | \`evals/practices/{structural-positive,no-keyword-structural-positive}.jsonl\` |
| Practice benign negatives | \`pressure-engine.detectArchitecturePressure\` + \`practice-engine.matchPracticesForTask\` | \`evals/practices/{benign-negative,keyword-heavy-benign-negative,budget-irrelevant-resource}.jsonl\` |
| Practice enforcement adversarial | \`practice-engine.evaluatePracticeEnforcement\` + waiver validation | \`evals/practices/enforcement-waiver-adversarial.jsonl\` |
| Target/migration invariant | \`module-statistics -> refactor-assessment.deriveTargetDelta -> assessRefactor -> refactorScanInvariantIssues\` | \`evals/target-vs-migration/cases.jsonl\` |

### Correction vs. the original plan

This eval measures the **retrieval engine's in-memory lexical baseline** through \`runRetrievalEval\`, using constraint-tagged documents and an explicit top-k budget. It does not measure end-to-end \`context-compiler\` output or the SQLite FTS5 backend. The compiler now combines ledger/CodeGraph context and practice guidance, then applies context budgets; those paths require their own integration evidence. Embedding remains default-off under ADR-0033.

The five other §25.3 targets (schema precision, stale interception, path-escape, changeset atomic recovery, SaaS code-route count) are deterministic and are checked separately by \`bun run verify\`; this evaluator does not establish their result.

## Target 1 — Unjustified Compatibility detection Recall

- Recall (should-flag caught): **${pct(compatibility.recall)}** (${compatibility.truePositives}/${compatibility.positives}), threshold ${pct(THRESHOLDS.compatibilityRecall)}.
- Specificity (legitimate contracts correctly passed): **${pct(compatibility.specificity)}** (${compatibility.trueNegatives}/${compatibility.negatives}).
- Dataset: ${compatibility.total} labeled cases.
- False negatives (unjustified shims missed): ${compatFn}.
- False positives (legitimate contracts wrongly flagged): ${compatFp}.

## Target 2 — Architecture Drift Precision

- Drift precision (non-normal posture correctness): **${pct(drift.precision)}** (${drift.driftTruePositives}/${drift.driftTruePositives + drift.driftFalsePositives}), threshold ${pct(THRESHOLDS.driftPrecision)}.
- Drift recall (genuine drift detected): ${pct(drift.recall)} (${drift.driftTruePositives}/${drift.driftTruePositives + drift.driftFalseNegatives}).
- Exact posture accuracy: ${pct(drift.exactAccuracy)} (${drift.exactMatches}/${drift.total}).
- Historical prose-only recall: **${pct(drift.historicalProseOnly.recall)}** (${drift.historicalProseOnly.detectedDrift}/${drift.historicalProseOnly.expectedDrift}; ${drift.historicalProseOnly.falseNegatives} false negatives across ${drift.historicalProseOnly.cases} preserved rows). These labels are retained to expose the legacy semantic gap; they are not an acceptance claim.
- Evidence-backed recall: **${pct(drift.evidenceBacked.recall)}** (${drift.evidenceBacked.detectedDrift}/${drift.evidenceBacked.expectedDrift}; ${drift.evidenceBacked.falseNegatives} false negatives across ${drift.evidenceBacked.cases} rows).
- False positives (engine over-flagged drift): ${driftFp}.
- False negatives (engine missed labeled drift): ${driftFn}.

## Targets 3 & 4 — Context Constraint Recall + irrelevant ratio

- Corpus: ${retrieval.documents} constraint-tagged documents, ${retrieval.queries} queries.
- Gate at top-k ${retrieval.gateLimit}: constraint recall **${pct(retrieval.constraintRecall)}** (threshold ${pct(THRESHOLDS.contextConstraintRecall)}), irrelevant ratio **${pct(retrieval.irrelevantRatio)}** (threshold ≤ ${pct(THRESHOLDS.contextIrrelevantRatio)}), context recall ${pct(retrieval.contextRecall)}.
- Budget sweep:

${tierTable}

${retrieval.missedConstraintQueries.length ? `- Queries missing expected constraints at gate top-k: ${retrieval.missedConstraintQueries.map((query) => `\`${query.id}\` (${query.expected.join(", ")})`).join(", ")}.` : "- No expected constraints were missed at the gate top-k."}

## Chinese Jieba Retrieval Gate

- Corpus: ${chinese.documents} Chinese architecture documents, ${chinese.queries} Chinese queries.
- Gate at top-k 1: context recall **${pct(chinese.contextRecall)}**, constraint recall **${pct(chinese.constraintRecall)}**, irrelevant ratio **${pct(chinese.irrelevantRatio)}**.
- This gate exists because Chinese search must use jieba segmentation; English regex tokenization is not a valid fallback for Chinese queries.

## Practice Assets Matching Gate

- Positive corpus: ${practices.positiveCases} structural cases, ${practices.expectedTotal} expected practice IDs.
- Direct-reference corpus: ${practices.directPracticeReferenceCases} cases, ${practices.directReferenceExpectedTotal} expected practice IDs.
- Negative corpus: ${practices.negativeCases} benign/budget cases; adversarial corpus: ${practices.adversarialCases} enforcement/waiver cases.
- Scenario mix: ${practices.chineseCases}/${practices.totalScenarios} Chinese or mixed Chinese/English cases (${pct(practices.chineseRatio)}), ${practices.noKeywordStructuralPositiveCases} no-keyword structural positives, ${practices.directPracticeReferenceCases} direct-reference positives, ${practices.keywordHeavyBenignNegativeCases} keyword-heavy benign negatives, ${practices.budgetIrrelevantResourceCases} budget/irrelevant resource cases.
- Top-3 recall: **${pct(practices.top3Recall)}** (${practices.matchedExpected}/${practices.expectedTotal}), threshold ${pct(THRESHOLDS.practiceTop3Recall)}.
- Evidence-bound non-advisory recommendation precision@3: **${pct(practices.recommendationPrecisionAt3)}** (${practices.recommendationCorrectAt3}/${practices.recommendationRetrievedAt3}), threshold ${pct(THRESHOLDS.recommendationPrecisionAt3)}; recall@3 **${pct(practices.recommendationRecallAt3)}** (${practices.recommendationCorrectAt3}/${practices.recommendationExpectedAt3}).
- Benign precision: **${pct(practices.benignPrecision)}**, threshold ${pct(THRESHOLDS.benignPrecision)}; non-advisory matches in benign negatives: **${practices.negativeNonAdvisoryMatches}**.
- Benign advisory false-positive rate: **${pct(practices.benignAdvisoryFalsePositiveRate)}** (${practices.benignAdvisoryFalsePositiveCaseIds.length}/${practices.negativeCases}).
- No-keyword structural recall: **${pct(practices.noKeywordStructuralRecall)}**, threshold ${pct(THRESHOLDS.noKeywordStructuralRecall)}.
- Direct-reference recall: **${pct(practices.directPracticeReferenceRecall)}** (${practices.directReferenceMatchedExpected}/${practices.directReferenceExpectedTotal}), threshold ${pct(THRESHOLDS.directPracticeReferenceRecall)}.
- Evidence-shuffle contamination: **${pct(practices.evidenceShuffleContaminationRate)}** (${practices.evidenceShuffleViolations}/${practices.evidenceShuffleCases}); violations: ${practices.evidenceShuffleViolationIds.length ? practices.evidenceShuffleViolationIds.map((id) => `\`${id}\``).join(", ") : "none"}.
- Heuristic-only hard-gate rate: **${pct(practices.heuristicOnlyHardGateRate)}** (${practices.heuristicOnlyHardGateViolations}/${practices.heuristicOnlyHardGateTotal}); dynamic-doc hard-gate rate: **${pct(practices.dynamicDocHardGateRate)}** (${practices.dynamicDocHardGateViolations}/${practices.dynamicDocHardGateTotal}).
- Invalid/tampered waiver rejection: **${pct(practices.waiverRejectedRate)}** (${practices.waiverRejected}/${practices.waiverAdversarialTotal}).
- Confidence calibration: ECE **${pct(practices.confidenceCalibration.ece)}**, Brier **${practices.confidenceCalibration.brier}** over ${practices.confidenceCalibration.samples} top-3 samples.
- Per-practice support: ${perPracticeSupport}.
- Dataset metadata violations: ${practices.datasetMetadataViolations.length ? practices.datasetMetadataViolations.map((item) => `\`${item}\``).join(", ") : "none"}.
- Evidence minimum violations: ${practices.evidenceMinimumViolations.length ? practices.evidenceMinimumViolations.map((item) => `\`${item.id}:${item.practiceId}\``).join(", ") : "none"}.
- Enforcement ceiling violations: ${practices.enforcementCeilingViolations.length ? practices.enforcementCeilingViolations.map((item) => `\`${item.id}:${item.practiceId}\``).join(", ") : "none"}.
- Missed positives: ${practices.missedPositiveIds.length ? practices.missedPositiveIds.map((item) => `\`${item.id}\` expected ${item.expected.join(", ")} got ${item.actual.join(", ")}`).join("; ") : "none"}.
- Missed direct references: ${practices.missedDirectReferenceIds.length ? practices.missedDirectReferenceIds.map((item) => `\`${item.id}\` expected ${item.expected.join(", ")} got ${item.actual.join(", ")}`).join("; ") : "none"}.

## Prioritized engine-fix backlog

${backlog.length ? backlog.join("\n") : "_None — all statistical targets met and the invariant holds._"}

## Boundary

This is a repo-local deterministic eval over hand-labeled representative datasets. It does not prove production launch readiness, hosted CI, or external audit. Dataset labels carry a \`pattern\`/\`note\` field for auditability; the scorer uses only the labeled ground-truth fields.
`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function runRepresentativeEval(): RepresentativeEvalResult {
  const compatibilityCases = loadJsonl<CompatibilityCase>("./compatibility-debt/cases.jsonl");
  const driftCases = loadJsonl<DriftCase>("./refactor-or-patch/cases.jsonl");
  const targetMigrationCases = loadJsonl<TargetMigrationCase>("./target-vs-migration/cases.jsonl");
  const retrievalQueries = loadJsonl<RetrievalQueryCase>("./context-budget/cases.jsonl");
  const retrievalDocuments = loadJsonl<RetrievalDocument>("./context-budget/documents.jsonl");
  const practicePositiveCases = loadJsonlFiles<PracticeCase>(PRACTICE_POSITIVE_FILES);
  const practiceDirectReferenceCases = loadJsonlFiles<PracticeCase>(PRACTICE_DIRECT_REFERENCE_FILES);
  const practiceNegativeCases = loadJsonlFiles<PracticeCase>(PRACTICE_NEGATIVE_FILES);
  const practiceAdversarialCases = loadJsonlFiles<PracticeAdversarialCase>(PRACTICE_ADVERSARIAL_FILES);

  const compatibility = scoreCompatibility(compatibilityCases);
  const drift = scoreDrift(driftCases);
  const invariant = scoreTargetMigration(targetMigrationCases);
  const retrieval = scoreRetrieval(retrievalQueries, retrievalDocuments);
  const chinese = scoreChineseRetrieval();
  const practices = scorePracticeMatching(practicePositiveCases, practiceDirectReferenceCases, practiceNegativeCases, practiceAdversarialCases);

  const gates: GateRow[] = [
    {
      target: "Unjustified Compatibility Recall",
      metric: "recall",
      threshold: `≥ ${pct(THRESHOLDS.compatibilityRecall)}`,
      observed: pct(compatibility.recall),
      pass: compatibility.recall >= THRESHOLDS.compatibilityRecall
    },
    {
      target: "Architecture Drift Precision",
      metric: "precision",
      threshold: `≥ ${pct(THRESHOLDS.driftPrecision)}`,
      observed: pct(drift.precision),
      pass: drift.precision >= THRESHOLDS.driftPrecision
    },
    {
      target: "Context Constraint Recall",
      metric: `recall @ top-k ${retrieval.gateLimit}`,
      threshold: `≥ ${pct(THRESHOLDS.contextConstraintRecall)}`,
      observed: pct(retrieval.constraintRecall),
      pass: retrieval.constraintRecall >= THRESHOLDS.contextConstraintRecall
    },
    {
      target: "Context irrelevant ratio",
      metric: `ratio @ top-k ${retrieval.gateLimit}`,
      threshold: `≤ ${pct(THRESHOLDS.contextIrrelevantRatio)}`,
      observed: pct(retrieval.irrelevantRatio),
      pass: retrieval.irrelevantRatio <= THRESHOLDS.contextIrrelevantRatio
    },
    {
      target: "Chinese Jieba Retrieval Gate",
      metric: "recall / irrelevant ratio @ top-k 1",
      threshold: "100.0% / 0.0%",
      observed: `${pct(chinese.contextRecall)} context, ${pct(chinese.constraintRecall)} constraint, ${pct(chinese.irrelevantRatio)} irrelevant`,
      pass: chinese.pass
    },
    {
      target: "Practice Top-3 recall",
      metric: "recall @ top-k 3",
      threshold: `≥ ${pct(THRESHOLDS.practiceTop3Recall)}`,
      observed: pct(practices.top3Recall),
      pass: practices.top3Recall >= THRESHOLDS.practiceTop3Recall
    },
    {
      target: "Recommendation precision@3",
      metric: "evidence-bound non-advisory precision @ top-k 3",
      threshold: `≥ ${pct(THRESHOLDS.recommendationPrecisionAt3)}`,
      observed: pct(practices.recommendationPrecisionAt3),
      pass: practices.recommendationPrecisionAt3 >= THRESHOLDS.recommendationPrecisionAt3
    },
    {
      target: "Practice dataset scale",
      metric: "positive / negative cases",
      threshold: `≥ ${THRESHOLDS.positivePracticeCases} / ≥ ${THRESHOLDS.negativePracticeCases}`,
      observed: `${practices.positiveCases} / ${practices.negativeCases}`,
      pass: practices.positiveCases >= THRESHOLDS.positivePracticeCases && practices.negativeCases >= THRESHOLDS.negativePracticeCases
    },
    {
      target: "Practice Chinese scenario mix",
      metric: "Chinese ratio",
      threshold: `≥ ${pct(THRESHOLDS.chineseScenarioRatio)}`,
      observed: `${pct(practices.chineseRatio)} (${practices.chineseCases}/${practices.totalScenarios})`,
      pass: practices.chineseRatio >= THRESHOLDS.chineseScenarioRatio
    },
    {
      target: "Practice no-keyword structural cases",
      metric: "count",
      threshold: `≥ ${THRESHOLDS.noKeywordStructuralPositiveCases}`,
      observed: String(practices.noKeywordStructuralPositiveCases),
      pass: practices.noKeywordStructuralPositiveCases >= THRESHOLDS.noKeywordStructuralPositiveCases
    },
    {
      target: "Practice direct-reference cases",
      metric: "count",
      threshold: `≥ ${THRESHOLDS.directPracticeReferenceCases}`,
      observed: String(practices.directPracticeReferenceCases),
      pass: practices.directPracticeReferenceCases >= THRESHOLDS.directPracticeReferenceCases
    },
    {
      target: "Practice keyword-heavy benign cases",
      metric: "count",
      threshold: `≥ ${THRESHOLDS.keywordHeavyBenignNegativeCases}`,
      observed: String(practices.keywordHeavyBenignNegativeCases),
      pass: practices.keywordHeavyBenignNegativeCases >= THRESHOLDS.keywordHeavyBenignNegativeCases
    },
    {
      target: "Practice enforcement/waiver adversarial cases",
      metric: "count",
      threshold: `≥ ${THRESHOLDS.enforcementWaiverAdversarialCases}`,
      observed: String(practices.enforcementWaiverAdversarialCases),
      pass: practices.enforcementWaiverAdversarialCases >= THRESHOLDS.enforcementWaiverAdversarialCases
    },
    {
      target: "Practice budget/irrelevant resource cases",
      metric: "count",
      threshold: `≥ ${THRESHOLDS.budgetIrrelevantResourceCases}`,
      observed: String(practices.budgetIrrelevantResourceCases),
      pass: practices.budgetIrrelevantResourceCases >= THRESHOLDS.budgetIrrelevantResourceCases
    },
    {
      target: "Practice dataset labels",
      metric: "metadata / prohibited / evidence / ceiling violations",
      threshold: "0 / 0 / 0 / 0",
      observed: `${practices.datasetMetadataViolations.length} / ${practices.prohibitedMatchIds.length} / ${practices.evidenceMinimumViolations.length} / ${practices.enforcementCeilingViolations.length}`,
      pass:
        practices.datasetMetadataViolations.length === 0 &&
        practices.prohibitedMatchIds.length === 0 &&
        practices.evidenceMinimumViolations.length === 0 &&
        practices.enforcementCeilingViolations.length === 0
    },
    {
      target: "Practice benign precision",
      metric: "negative case precision",
      threshold: `≥ ${pct(THRESHOLDS.benignPrecision)}`,
      observed: pct(practices.benignPrecision),
      pass: practices.benignPrecision >= THRESHOLDS.benignPrecision
    },
    {
      target: "Practice no-keyword structural recall",
      metric: "recall",
      threshold: `≥ ${pct(THRESHOLDS.noKeywordStructuralRecall)}`,
      observed: pct(practices.noKeywordStructuralRecall),
      pass: practices.noKeywordStructuralRecall >= THRESHOLDS.noKeywordStructuralRecall
    },
    {
      target: "Practice direct-reference recall",
      metric: "recall",
      threshold: `≥ ${pct(THRESHOLDS.directPracticeReferenceRecall)}`,
      observed: pct(practices.directPracticeReferenceRecall),
      pass: practices.directPracticeReferenceRecall >= THRESHOLDS.directPracticeReferenceRecall
    },
    {
      target: "Practice evidence-shuffle contamination",
      metric: "contamination rate",
      threshold: "0.0%",
      observed: pct(practices.evidenceShuffleContaminationRate),
      pass: practices.evidenceShuffleContaminationRate === THRESHOLDS.evidenceShuffleContaminationRate
    },
    {
      target: "Practice heuristic-only hard-gate rate",
      metric: "hard-gate rate",
      threshold: "0.0%",
      observed: pct(practices.heuristicOnlyHardGateRate),
      pass: practices.heuristicOnlyHardGateRate === THRESHOLDS.heuristicOnlyHardGateRate
    },
    {
      target: "Practice dynamic-doc hard-gate rate",
      metric: "hard-gate rate",
      threshold: "0.0%",
      observed: pct(practices.dynamicDocHardGateRate),
      pass: practices.dynamicDocHardGateRate === THRESHOLDS.dynamicDocHardGateRate
    },
    {
      target: "Practice waiver invalid/tampered rejection",
      metric: "rejection rate",
      threshold: "100.0%",
      observed: pct(practices.waiverRejectedRate),
      pass: practices.waiverRejectedRate >= THRESHOLDS.waiverRejectedRate
    }
  ];

  const statisticalPass = gates.every((gate) => gate.pass);
  const allPass = statisticalPass && invariant.pass;

  return { compatibility, drift, retrieval, chinese, practices, invariant, gates, allPass };
}

function main(): void {
  // `--check` (used by `bun run verify`) gates the §25.3 targets WITHOUT rewriting
  // the report, keeping the verify path read-only — consistent with the repo's
  // other readback gates. The report is (re)generated on demand by `bun run eval`.
  const checkOnly = process.argv.includes("--check");
  const result = runRepresentativeEval();
  const { compatibility, drift, retrieval, chinese, practices, invariant, gates, allPass } = result;
  const report = buildReport(result);
  const reportPath = fileURLToPath(new URL("../docs/verification/m6-representative-eval-report.md", import.meta.url));
  if (!checkOnly) {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, report, "utf8");
  }

  // Console summary.
  console.log("ArchContext representative eval (PRD §25.3 statistical targets)\n");
  for (const gate of gates) {
    console.log(`  ${gate.pass ? "PASS" : "FAIL"}  ${gate.target}: ${gate.observed} (threshold ${gate.threshold})`);
  }
  console.log(`  ${invariant.pass ? "PASS" : "FAIL"}  Target/migration separation invariant: ${invariant.passed}/${invariant.total}`);
  console.log(`  Drift recall: ${pct(drift.recall)}; exact posture accuracy: ${pct(drift.exactAccuracy)}`);
  console.log(`  Drift recall breakdown: historical prose-only ${pct(drift.historicalProseOnly.recall)} (${drift.historicalProseOnly.detectedDrift}/${drift.historicalProseOnly.expectedDrift}, FN ${drift.historicalProseOnly.falseNegatives}); evidence-backed ${pct(drift.evidenceBacked.recall)} (${drift.evidenceBacked.detectedDrift}/${drift.evidenceBacked.expectedDrift}, FN ${drift.evidenceBacked.falseNegatives})`);
  if (drift.falseNegativeIds.length > 0) console.log(`  Drift false negatives: ${drift.falseNegativeIds.map((item) => item.id).join(", ")}`);
  console.log(`\nDatasets: compatibility=${compatibility.total}, drift=${drift.total}, target-migration=${invariant.total}, retrieval=${retrieval.queries} queries / ${retrieval.documents} docs, zh-retrieval=${chinese.queries} queries / ${chinese.documents} docs, practices=${practices.positiveCases} structural positive / ${practices.directPracticeReferenceCases} direct-reference / ${practices.negativeCases} negative / ${practices.adversarialCases} adversarial`);
  if (!checkOnly) console.log(`Report: docs/verification/m6-representative-eval-report.md`);
  console.log(`\nVerdict: ${allPass ? "PASS — configured statistical gates and RF2 invariant; drift recall gap remains" : "FAIL — measured gap (see report backlog)"}`);

  if (!allPass) process.exit(1);
}

if (import.meta.main) main();
