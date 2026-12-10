import {
  EVIDENCE_BINDING_SCHEMA_VERSION,
  EVIDENCE_ITEM_SCHEMA_VERSION,
  RECOMMENDATION_FEEDBACK_SCHEMA_VERSION,
  RECOMMENDATION_RUN_SCHEMA_VERSION,
  RECOMMENDATION_SCHEMA_VERSION,
  RECOMMENDATION_V3_SCHEMA_VERSION,
  REFACTOR_OBSERVATION_EVIDENCE_LIMIT,
  REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION,
  digestJson,
  isRefactorDecisionStatus,
  refactorNamespaceIssues,
  refactorSnapshotScopeDigest,
  sampleRefactorPairEvidence,
  recommendationV3FingerprintInput,
  recommendationV3InvariantIssues,
  type ArchitectureEventSource,
  type ArchitectureActorKind,
  type ArchitectureRepositoryIdentityV1,
  type ArchitectureWorktreeIdentityV1,
  type ArchitectureMajorChangeReasonCode,
  type EvidenceBindingV1,
  type EvidenceItemV2,
  type Json,
  type ModuleStatisticsSnapshotV1,
  type PracticeRecommendationPayloadV1,
  type PracticeRecommendationSchedulerPolicyV1,
  type RecommendationAuthorV1,
  type RecommendationFeedbackV1,
  type RecommendationRelationsV1,
  type RecommendationRunV1,
  type RecommendationStatus as LedgerRecommendationStatus,
  type RecommendationV2,
  type RecommendationV3,
  type RefactorAssessmentV1,
  type RefactorEvidenceImportEdgeV1,
  type RefactorEvidencePathV1,
  type RefactorObservationEvidenceV1,
  type RefactorObservationKind,
  type RefactorObservationV1,
  type RefactorProposalPayloadV1,
  type RefactorProposalV1,
  type StructuralObservationPayloadV1
} from "@archcontext/contracts";
import { refactorSubjectSelectorId } from "@archcontext/core/architecture-delta";
import { observationSeverityWorsened } from "@archcontext/core/refactor-assessment";

export * from "./refactor-resolution";
export const RECOMMENDATION_SCHEDULER_ENGINE_VERSION = "archcontext.recommendation-scheduler/v1" as const;
export const RECOMMENDATION_EXPLANATION_TREE_SCHEMA_VERSION = "archcontext.recommendation-explanation-tree/v1" as const;

export type RecommendationSchedulerLevel = RecommendationRunV1["trigger"]["level"];
export type RecommendationPolicyMode = RecommendationRunV1["policyMode"];
/**
 * Re-exported from contracts so the engine, `RecommendationV2`, `RecommendationV3` and
 * `RecommendationFeedbackV1` all name one status union instead of forking it per module.
 */
export type RecommendationStatus = LedgerRecommendationStatus;
export type RecommendationRisk = RecommendationV2["risk"];
export type RecommendationUncertainty = RecommendationV2["uncertainty"];

export type RecommendationRiskSignal =
  | "boundary-change"
  | "ownership-change"
  | "persistence-change"
  | "external-contract-change"
  | "security-domain-change"
  | "payment-domain-change"
  | "cycle-detected"
  | "migration-state-progress"
  | "hotspot-growth";

export type RecommendationUncertaintySignal =
  | "low-confidence"
  | "mapping-ambiguity"
  | "missing-evidence"
  | "partial-evidence"
  | "low-coverage"
  | "subagent-report-needed";

export interface RecommendationSchedulerCandidate {
  subject: string;
  practiceId?: string;
  confidence: RecommendationV2["confidence"];
  enforcement: RecommendationV2["enforcement"];
  evidenceBindingIds: string[];
  explanation: string[];
  baselineDigest?: string;
  riskSignals?: RecommendationRiskSignal[];
  uncertaintySignals?: RecommendationUncertaintySignal[];
  score?: number;
}

export interface RecommendationCooldownState {
  practiceId?: string;
  subject?: string;
  lastRecommendedAt: string;
  cooldownUntil?: string;
}

export interface PreviousRecommendation {
  recommendationId: string;
  fingerprint: string;
  subject: string;
  practiceId?: string;
  status: RecommendationStatus;
  updatedAt: string;
}

export interface RecommendationSuppression {
  /**
   * `decided-fingerprint` is refactor-only: the latest record for the fingerprint is `rejected` or
   * `waived` and none of its severity metrics got worse since that decision.
   */
  reasonCode: "duplicate-active-fingerprint" | "decided-fingerprint" | "cooldown-active";
  fingerprint: string;
  subject: string;
  practiceId?: string;
  previousRecommendationId?: string;
  cooldownUntil?: string;
}

export interface RecommendationRunInputCursor {
  source: "candidate-delta" | "practice-match" | "architecture-delta" | "manual";
  baseDigest?: string;
  headDigest: string;
  headSha?: string;
  changedPathDigest?: string;
  candidateDeltaDigest?: string;
}

export interface PlanRecommendationRunInput {
  repository: ArchitectureRepositoryIdentityV1;
  worktree: ArchitectureWorktreeIdentityV1;
  triggerSource: ArchitectureEventSource;
  triggerLevel?: RecommendationSchedulerLevel;
  policyMode?: RecommendationPolicyMode;
  schedulerPolicy?: PracticeRecommendationSchedulerPolicyV1;
  catalogDigest: string;
  inputCursor: RecommendationRunInputCursor;
  candidates: RecommendationSchedulerCandidate[];
  previousRecommendations?: PreviousRecommendation[];
  cooldowns?: RecommendationCooldownState[];
  now?: string;
  engineVersion?: string;
}

export interface RecommendationExplanationTree {
  schemaVersion: typeof RECOMMENDATION_EXPLANATION_TREE_SCHEMA_VERSION;
  trigger: {
    level: RecommendationSchedulerLevel;
    source: ArchitectureEventSource;
  };
  subject: string;
  practiceId?: string;
  evidenceBindingIds: string[];
  baselineDigest?: string;
  score: number;
  risk: {
    level: RecommendationRisk;
    signals: RecommendationRiskSignal[];
    reasonCodes: string[];
  };
  uncertainty: {
    level: RecommendationUncertainty;
    signals: RecommendationUncertaintySignal[];
    reasonCodes: string[];
  };
  policyOutcome: {
    enforcement: RecommendationV2["enforcement"];
    l3InvestigationEligible: boolean;
  };
}

export interface RecommendationRunPlan {
  run: RecommendationRunV1;
  recommendations: RecommendationV2[];
  suppressed: RecommendationSuppression[];
  investigationEligibleRecommendationIds: string[];
  inputDigest: string;
  outputDigest: string;
}

export type RecommendationLifecycleAction =
  | "acknowledge"
  | "accept"
  | "reject"
  | "defer"
  | "waive"
  | "resolve"
  | "supersede"
  | "expire"
  | "reopen";

export interface RecommendationLifecycleTransitionInput {
  action: RecommendationLifecycleAction;
  now: string;
  actor?: string;
  reason?: string;
}

export type RecommendationFeedbackAction = RecommendationFeedbackV1["action"];
export type RecommendationFeedbackSource = RecommendationFeedbackV1["actor"]["source"];

export interface CreateRecommendationFeedbackInput {
  repository: ArchitectureRepositoryIdentityV1;
  worktree: ArchitectureWorktreeIdentityV1;
  previous: RecommendationV2 | RecommendationV3;
  next: RecommendationV2 | RecommendationV3;
  action: RecommendationFeedbackAction;
  now: string;
  actorId: string;
  actorKind?: ArchitectureActorKind;
  source?: RecommendationFeedbackSource;
  reason: string;
  agentJobId?: string;
}

export interface RecommendationLifecycleMetrics {
  schemaVersion: "archcontext.recommendation-lifecycle-metrics/v1";
  generatedAt: string;
  recommendationCount: number;
  feedbackCount: number;
  activeRecommendationCount: number;
  outcomeRecommendationCount: number;
  repeatedNoiseRate: number;
  acceptedRecommendationRate: number;
  agentAssistedResolutionRate: number;
  timeToResolution: {
    resolvedRecommendationCount: number;
    averageMs: number | null;
    p50Ms: number | null;
    maxMs: number | null;
  };
  statusCounts: Record<RecommendationStatus, number>;
  signalCounts: {
    totalRecommendationSignals: number;
    repeatedNoiseSignals: number;
    acceptedRecommendations: number;
    agentAssistedResolvedRecommendations: number;
  };
  reasonCodes: string[];
}

export interface NormalizedRecommendationSchedulerPolicy {
  enabled: boolean;
  policyMode: RecommendationPolicyMode;
  frequency: {
    minIntervalMs: number;
    cooldownMs: number;
  };
  budgets: {
    maxRecommendationsPerRun: number;
    maxL3InvestigationsPerRun: number;
    maxRunsPerTask: number;
    maxRunsPerRepositoryPerDay: number;
    maxRunsPerDay: number;
  };
  reasonCodes: string[];
}

const ACTIVE_RECOMMENDATION_STATUSES = new Set<RecommendationStatus>(["open", "acknowledged", "deferred"]);
/**
 * Refactor-category dedup window. It includes `accepted`, which the RF0-frozen
 * `ACTIVE_RECOMMENDATION_STATUSES` omits: an accepted refactor proposal is in flight, and
 * re-detecting its fingerprint must suppress, not duplicate it. Matches `open_recommendations_view`.
 */
export const REFACTOR_ACTIVE_RECOMMENDATION_STATUSES: ReadonlySet<RecommendationStatus> = new Set<RecommendationStatus>([
  "open",
  "acknowledged",
  "accepted",
  "deferred"
]);
/**
 * Refactor-category decisions that close a fingerprint without a fix. A re-detection of the same
 * fingerprint is suppressed unless the finding got worse, so a user's rejection or waiver outlives
 * later runs; see `refactorObservationWorsened` for what reopens it.
 */
export const REFACTOR_DECIDED_RECOMMENDATION_STATUSES: ReadonlySet<RecommendationStatus> = new Set<RecommendationStatus>([
  "rejected",
  "waived"
]);
const OUTCOME_RECOMMENDATION_STATUSES = new Set<RecommendationStatus>([
  "accepted",
  "rejected",
  "waived",
  "resolved",
  "superseded",
  "expired"
]);
const DEFAULT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_RECOMMENDATION_SCHEDULER_POLICY: NormalizedRecommendationSchedulerPolicy = {
  enabled: true,
  policyMode: "advisory",
  frequency: {
    minIntervalMs: 0,
    cooldownMs: DEFAULT_COOLDOWN_MS
  },
  budgets: {
    maxRecommendationsPerRun: 25,
    maxL3InvestigationsPerRun: 1,
    maxRunsPerTask: 1,
    maxRunsPerRepositoryPerDay: 25,
    maxRunsPerDay: 100
  },
  reasonCodes: ["safe-defaults"]
};

export function normalizeRecommendationSchedulerPolicy(policy?: PracticeRecommendationSchedulerPolicyV1): NormalizedRecommendationSchedulerPolicy {
  const reasonCodes = [policy ? "repo-local-policy" : "safe-defaults"];
  const normalized = {
    enabled: policy?.enabled ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.enabled,
    policyMode: policy?.policyMode ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.policyMode,
    frequency: {
      minIntervalMs: policy?.frequency?.minIntervalMs ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.frequency.minIntervalMs,
      cooldownMs: policy?.frequency?.cooldownMs ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.frequency.cooldownMs
    },
    budgets: {
      maxRecommendationsPerRun: policy?.budgets?.maxRecommendationsPerRun ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.budgets.maxRecommendationsPerRun,
      maxL3InvestigationsPerRun: policy?.budgets?.maxL3InvestigationsPerRun ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.budgets.maxL3InvestigationsPerRun,
      maxRunsPerTask: policy?.budgets?.maxRunsPerTask ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.budgets.maxRunsPerTask,
      maxRunsPerRepositoryPerDay: policy?.budgets?.maxRunsPerRepositoryPerDay ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.budgets.maxRunsPerRepositoryPerDay,
      maxRunsPerDay: policy?.budgets?.maxRunsPerDay ?? DEFAULT_RECOMMENDATION_SCHEDULER_POLICY.budgets.maxRunsPerDay
    },
    reasonCodes
  };
  for (const [name, value] of Object.entries(normalized.frequency)) assertNonNegativeInteger(value, `frequency.${name}`);
  for (const [name, value] of Object.entries(normalized.budgets)) assertNonNegativeInteger(value, `budgets.${name}`);
  return normalized;
}

export function recommendationFingerprint(input: {
  practiceId?: string;
  subject: string;
  evidenceBindingIds: string[];
  baselineDigest?: string;
}): string {
  return digestJson({
    schemaVersion: "archcontext.recommendation-fingerprint/v1",
    practiceId: input.practiceId ?? null,
    subject: input.subject,
    evidenceBindingIds: [...input.evidenceBindingIds].sort(),
    baselineDigest: input.baselineDigest ?? null
  });
}

export function computeRecommendationRisk(signals: readonly RecommendationRiskSignal[] = []): {
  risk: RecommendationRisk;
  reasonCodes: string[];
} {
  const unique = [...new Set(signals)].sort();
  const highSignals = new Set<RecommendationRiskSignal>([
    "security-domain-change",
    "payment-domain-change",
    "external-contract-change",
    "persistence-change",
    "cycle-detected"
  ]);
  const mediumSignals = new Set<RecommendationRiskSignal>([
    "boundary-change",
    "ownership-change",
    "migration-state-progress",
    "hotspot-growth"
  ]);
  const risk = unique.some((signal) => highSignals.has(signal))
    ? "high"
    : unique.some((signal) => mediumSignals.has(signal))
      ? "medium"
      : "low";
  return {
    risk,
    reasonCodes: unique.length === 0 ? ["risk:no-material-risk-signal"] : unique.map((signal) => `risk:${signal}`)
  };
}

export function computeRecommendationUncertainty(input: {
  confidence: RecommendationV2["confidence"];
  evidenceBindingIds: readonly string[];
  uncertaintySignals?: readonly RecommendationUncertaintySignal[];
}): {
  uncertainty: RecommendationUncertainty;
  reasonCodes: string[];
} {
  const signals = new Set(input.uncertaintySignals ?? []);
  if (input.confidence === "low") signals.add("low-confidence");
  if (input.evidenceBindingIds.length === 0) signals.add("missing-evidence");
  const unique = [...signals].sort();
  const highSignals = new Set<RecommendationUncertaintySignal>([
    "low-confidence",
    "mapping-ambiguity",
    "missing-evidence",
    "subagent-report-needed"
  ]);
  const mediumSignals = new Set<RecommendationUncertaintySignal>(["partial-evidence", "low-coverage"]);
  const uncertainty = unique.some((signal) => highSignals.has(signal))
    ? "high"
    : unique.some((signal) => mediumSignals.has(signal))
      ? "medium"
      : "low";
  return {
    uncertainty,
    reasonCodes: unique.length === 0 ? ["uncertainty:evidence-bound"] : unique.map((signal) => `uncertainty:${signal}`)
  };
}

export function scheduleRecommendationLevel(input: {
  source: ArchitectureEventSource;
  risk: RecommendationRisk;
  uncertainty: RecommendationUncertainty;
  policyMode?: RecommendationPolicyMode;
}): RecommendationSchedulerLevel {
  if (input.source === "manual") return "L4";
  if (input.risk === "high" && input.uncertainty === "high") return "L3";
  if (input.risk === "high" || input.policyMode === "checkpoint") return "L2";
  if (input.source === "git_hook" || input.source === "checkpoint" || input.source === "apply_update") return "L1";
  return "L0";
}

export function isL3InvestigationEligible(input: {
  level: RecommendationSchedulerLevel;
  risk: RecommendationRisk;
  uncertainty: RecommendationUncertainty;
}): boolean {
  return input.level === "L3" && input.risk === "high" && input.uncertainty === "high";
}

export function planRecommendationRun(input: PlanRecommendationRunInput): RecommendationRunPlan {
  const now = input.now ?? new Date().toISOString();
  const engineVersion = input.engineVersion ?? RECOMMENDATION_SCHEDULER_ENGINE_VERSION;
  const schedulerPolicy = normalizeRecommendationSchedulerPolicy(input.schedulerPolicy);
  const policyMode = input.policyMode ?? schedulerPolicy.policyMode;
  const selectedCandidates = schedulerPolicy.enabled
    ? budgetRecommendationCandidates(input.candidates, schedulerPolicy.budgets.maxRecommendationsPerRun)
    : [];
  const annotated = selectedCandidates.map((candidate) => {
    const fingerprint = recommendationFingerprint(candidate);
    const risk = computeRecommendationRisk(candidate.riskSignals);
    const uncertainty = computeRecommendationUncertainty(candidate);
    const level = input.triggerLevel ?? scheduleRecommendationLevel({
      source: input.triggerSource,
      risk: risk.risk,
      uncertainty: uncertainty.uncertainty,
      policyMode
    });
    const explanationTree = buildRecommendationExplanationTree({
      candidate,
      fingerprint,
      triggerSource: input.triggerSource,
      level,
      risk,
      uncertainty
    });
    return { candidate, fingerprint, risk, uncertainty, level, explanationTree };
  });
  const highestLevel = input.triggerLevel ?? (annotated.length === 0 ? "L0" : selectHighestLevel(annotated.map((item) => item.level)));
  const inputDigest = digestJson({
    schemaVersion: "archcontext.recommendation-run-input/v1",
    engineVersion,
    trigger: { level: highestLevel, source: input.triggerSource },
    policyMode,
    schedulerPolicy,
    catalogDigest: input.catalogDigest,
    inputCursor: input.inputCursor,
    candidates: input.candidates,
    previousRecommendations: (input.previousRecommendations ?? []).map((recommendation) => ({
      fingerprint: recommendation.fingerprint,
      subject: recommendation.subject,
      practiceId: recommendation.practiceId ?? null,
      status: recommendation.status,
      updatedAt: recommendation.updatedAt
    })),
    cooldowns: input.cooldowns ?? []
  } as unknown as Json);
  const runId = `recommendation_run.${digestSuffix(inputDigest)}`;
  const previousActiveByFingerprint = new Map(
    (input.previousRecommendations ?? [])
      .filter((recommendation) => ACTIVE_RECOMMENDATION_STATUSES.has(recommendation.status))
      .map((recommendation) => [recommendation.fingerprint, recommendation])
  );
  const recommendations: RecommendationV2[] = [];
  const suppressed: RecommendationSuppression[] = [];
  const eligibleRecommendationIds: string[] = [];

  for (const item of annotated) {
    const duplicate = previousActiveByFingerprint.get(item.fingerprint);
    if (duplicate) {
      suppressed.push({
        reasonCode: "duplicate-active-fingerprint",
        fingerprint: item.fingerprint,
        subject: item.candidate.subject,
        ...(item.candidate.practiceId ? { practiceId: item.candidate.practiceId } : {}),
        previousRecommendationId: duplicate.recommendationId
      });
      continue;
    }
    const cooldown = findActiveCooldown(input.cooldowns ?? [], item.candidate, now, schedulerPolicy.frequency.cooldownMs);
    if (cooldown) {
      suppressed.push({
        reasonCode: "cooldown-active",
        fingerprint: item.fingerprint,
        subject: item.candidate.subject,
        ...(item.candidate.practiceId ? { practiceId: item.candidate.practiceId } : {}),
        cooldownUntil: cooldown
      });
      continue;
    }
    const recommendationId = `recommendation.${digestSuffix(item.fingerprint)}`;
    const rawL3Eligible = isL3InvestigationEligible({
      level: item.level,
      risk: item.risk.risk,
      uncertainty: item.uncertainty.uncertainty
    });
    const l3Eligible = rawL3Eligible && eligibleRecommendationIds.length < schedulerPolicy.budgets.maxL3InvestigationsPerRun;
    const explanationTree = l3Eligible === rawL3Eligible
      ? item.explanationTree
      : {
          ...item.explanationTree,
          policyOutcome: {
            ...item.explanationTree.policyOutcome,
            l3InvestigationEligible: false
          }
        };
    if (l3Eligible) eligibleRecommendationIds.push(recommendationId);
    recommendations.push({
      schemaVersion: RECOMMENDATION_SCHEMA_VERSION,
      recommendationId,
      runId,
      fingerprint: item.fingerprint,
      subject: item.candidate.subject,
      ...(item.candidate.practiceId ? { practiceId: item.candidate.practiceId } : {}),
      status: "open",
      confidence: item.candidate.confidence,
      enforcement: item.candidate.enforcement,
      risk: item.risk.risk,
      uncertainty: item.uncertainty.uncertainty,
      evidenceBindingIds: [...item.candidate.evidenceBindingIds].sort(),
      explanation: [...item.candidate.explanation],
      createdAt: now,
      updatedAt: now,
      extensions: {
        baselineDigest: item.candidate.baselineDigest ?? null,
        riskSignals: explanationTree.risk.signals,
        uncertaintySignals: explanationTree.uncertainty.signals,
        explanationTree: explanationTree as unknown as Json,
        l3InvestigationEligible: l3Eligible,
        l3InvestigationSuppressedByBudget: rawL3Eligible && !l3Eligible
      }
    });
  }

  const outputDigest = digestJson({
    schemaVersion: "archcontext.recommendation-run-output/v1",
    recommendationIds: recommendations.map((recommendation) => recommendation.recommendationId).sort(),
    fingerprints: recommendations.map((recommendation) => recommendation.fingerprint).sort(),
    suppressed: suppressed.map((entry) => ({
      reasonCode: entry.reasonCode,
      fingerprint: entry.fingerprint,
      subject: entry.subject,
      practiceId: entry.practiceId ?? null
    })),
    budget: {
      maxRecommendationsPerRun: schedulerPolicy.budgets.maxRecommendationsPerRun,
      inputCandidateCount: input.candidates.length,
      selectedCandidateCount: selectedCandidates.length,
      omittedCandidateCount: Math.max(0, input.candidates.length - selectedCandidates.length),
      maxL3InvestigationsPerRun: schedulerPolicy.budgets.maxL3InvestigationsPerRun,
      l3InvestigationEligibleCount: eligibleRecommendationIds.length
    }
  } as Json);
  const run: RecommendationRunV1 = {
    schemaVersion: RECOMMENDATION_RUN_SCHEMA_VERSION,
    runId,
    repository: input.repository,
    worktree: input.worktree,
    trigger: {
      level: highestLevel,
      source: input.triggerSource
    },
    engineVersion,
    catalogDigest: input.catalogDigest,
    inputDigest,
    outputDigest,
    policyMode,
    status: "succeeded",
    startedAt: now,
    completedAt: now,
    recommendationIds: recommendations.map((recommendation) => recommendation.recommendationId),
    metrics: {
      matchCount: input.candidates.length,
      evidenceBindingCount: input.candidates.reduce((sum, candidate) => sum + candidate.evidenceBindingIds.length, 0),
      unboundEvidenceCount: input.candidates.filter((candidate) => candidate.evidenceBindingIds.length === 0).length
    },
    extensions: {
      inputCursor: input.inputCursor as unknown as Json,
      suppressed: suppressed as unknown as Json,
      investigationEligibleRecommendationIds: eligibleRecommendationIds,
      schedulerLevelMatrix: "L0=status,L1=hook,L2=high-risk,L3=high-risk-high-uncertainty,L4=manual",
      cooldownMs: schedulerPolicy.frequency.cooldownMs,
      schedulerPolicy: schedulerPolicy as unknown as Json,
      schedulerBudget: {
        maxRecommendationsPerRun: schedulerPolicy.budgets.maxRecommendationsPerRun,
        inputCandidateCount: input.candidates.length,
        selectedCandidateCount: selectedCandidates.length,
        omittedCandidateCount: Math.max(0, input.candidates.length - selectedCandidates.length),
        maxL3InvestigationsPerRun: schedulerPolicy.budgets.maxL3InvestigationsPerRun,
        l3InvestigationEligibleCount: eligibleRecommendationIds.length,
        enabled: schedulerPolicy.enabled
      }
    }
  };
  return {
    run,
    recommendations,
    suppressed,
    investigationEligibleRecommendationIds: eligibleRecommendationIds,
    inputDigest,
    outputDigest
  };
}

export function transitionRecommendationLifecycle<T extends RecommendationV2 | RecommendationV3>(
  recommendation: T,
  input: RecommendationLifecycleTransitionInput
): T {
  const nextStatus = lifecycleStatus(recommendation.status, input.action);
  return {
    ...recommendation,
    status: nextStatus,
    updatedAt: input.now,
    extensions: {
      ...(recommendation.extensions ?? {}),
      lifecycle: {
        previousStatus: recommendation.status,
        status: nextStatus,
        action: input.action,
        actor: input.actor ?? null,
        reason: input.reason ?? null,
        transitionedAt: input.now
      }
    }
  } as T;
}

export function createRecommendationFeedback(input: CreateRecommendationFeedbackInput): RecommendationFeedbackV1 {
  const idDigest = digestJson({
    schemaVersion: "archcontext.recommendation-feedback-id/v1",
    recommendationId: input.previous.recommendationId,
    runId: input.previous.runId,
    action: input.action,
    previousStatus: input.previous.status,
    nextStatus: input.next.status,
    reason: input.reason,
    actorId: input.actorId,
    actorKind: input.actorKind ?? "cli",
    createdAt: input.now,
    worktreeDigest: input.worktree.worktreeDigest
  } as unknown as Json);
  return {
    schemaVersion: RECOMMENDATION_FEEDBACK_SCHEMA_VERSION,
    feedbackId: `recommendation_feedback.${digestSuffix(idDigest)}`,
    recommendationId: input.previous.recommendationId,
    runId: input.previous.runId,
    action: input.action,
    previousStatus: input.previous.status,
    nextStatus: input.next.status,
    actor: {
      kind: input.actorKind ?? "cli",
      id: input.actorId,
      source: input.source ?? "cli"
    },
    reason: input.reason,
    explicit: true,
    implicitAcceptance: false,
    repository: input.repository,
    worktree: input.worktree,
    createdAt: input.now,
    ...(input.agentJobId ? { extensions: { agentJobId: input.agentJobId } } : {})
  };
}

export function recommendationLifecycleLedgerPayload(input: {
  recommendation: RecommendationV2 | RecommendationV3;
  feedback: RecommendationFeedbackV1;
}): Record<string, Json> {
  return {
    recommendationRuns: [],
    recommendations: [input.recommendation as unknown as Json],
    feedback: [input.feedback as unknown as Json],
    waivers: []
  };
}

export function aggregateRecommendationLifecycleMetrics(input: {
  recommendationRuns?: readonly RecommendationRunV1[];
  recommendations: readonly (RecommendationV2 | RecommendationV3)[];
  feedback?: readonly RecommendationFeedbackV1[];
  generatedAt: string;
}): RecommendationLifecycleMetrics {
  const latestRecommendations = latestRecommendationsById(input.recommendations);
  const feedback = input.feedback ?? [];
  const statusCounts = emptyStatusCounts();
  for (const recommendation of latestRecommendations) statusCounts[recommendation.status] += 1;

  const totalRecommendationSignals = recommendationSignalCount(input.recommendationRuns ?? [], latestRecommendations.length);
  const repeatedNoiseSignals =
    repeatedSuppressionCount(input.recommendationRuns ?? [])
    + feedback.filter((entry) => isRepeatedNoiseFeedback(entry)).length;
  const acceptedRecommendations = latestRecommendations.filter((recommendation) => recommendation.status === "accepted").length;
  const outcomeRecommendations = latestRecommendations.filter((recommendation) => OUTCOME_RECOMMENDATION_STATUSES.has(recommendation.status));
  const resolutionDurations = outcomeRecommendations
    .map((recommendation) => Date.parse(recommendation.updatedAt) - Date.parse(recommendation.createdAt))
    .filter((duration) => Number.isFinite(duration) && duration >= 0)
    .sort((left, right) => left - right);
  const agentAssistedResolvedIds = new Set(
    feedback
      .filter((entry) => OUTCOME_RECOMMENDATION_STATUSES.has(entry.nextStatus))
      .filter((entry) => entry.actor.kind === "subagent" || entry.actor.source === "subagent" || typeof entry.extensions?.agentJobId === "string")
      .map((entry) => entry.recommendationId)
  );
  const reasonCodes = [
    "explicit-feedback-only",
    "local-ledger-replay",
    totalRecommendationSignals === 0 ? "no-recommendation-signals" : "recommendation-signals-present",
    resolutionDurations.length === 0 ? "no-resolved-recommendations" : "resolved-recommendations-present"
  ];

  return {
    schemaVersion: "archcontext.recommendation-lifecycle-metrics/v1",
    generatedAt: input.generatedAt,
    recommendationCount: latestRecommendations.length,
    feedbackCount: feedback.length,
    activeRecommendationCount: latestRecommendations.filter((recommendation) => ACTIVE_RECOMMENDATION_STATUSES.has(recommendation.status)).length,
    outcomeRecommendationCount: outcomeRecommendations.length,
    repeatedNoiseRate: rate(repeatedNoiseSignals, totalRecommendationSignals),
    acceptedRecommendationRate: rate(acceptedRecommendations, latestRecommendations.length),
    agentAssistedResolutionRate: rate(agentAssistedResolvedIds.size, outcomeRecommendations.length),
    timeToResolution: {
      resolvedRecommendationCount: resolutionDurations.length,
      averageMs: average(resolutionDurations),
      p50Ms: percentile(resolutionDurations, 0.5),
      maxMs: resolutionDurations.at(-1) ?? null
    },
    statusCounts,
    signalCounts: {
      totalRecommendationSignals,
      repeatedNoiseSignals,
      acceptedRecommendations,
      agentAssistedResolvedRecommendations: agentAssistedResolvedIds.size
    },
    reasonCodes
  };
}

export function recommendationRunLedgerPayload(plan: RecommendationRunPlan): Record<string, Json> {
  return {
    recommendationRuns: [plan.run as unknown as Json],
    recommendations: plan.recommendations as unknown as Json,
    feedback: [],
    waivers: []
  };
}

export function isActiveRecommendationStatus(status: RecommendationStatus): boolean {
  return ACTIVE_RECOMMENDATION_STATUSES.has(status);
}

function buildRecommendationExplanationTree(input: {
  candidate: RecommendationSchedulerCandidate;
  fingerprint: string;
  triggerSource: ArchitectureEventSource;
  level: RecommendationSchedulerLevel;
  risk: ReturnType<typeof computeRecommendationRisk>;
  uncertainty: ReturnType<typeof computeRecommendationUncertainty>;
}): RecommendationExplanationTree {
  return {
    schemaVersion: RECOMMENDATION_EXPLANATION_TREE_SCHEMA_VERSION,
    trigger: {
      level: input.level,
      source: input.triggerSource
    },
    subject: input.candidate.subject,
    ...(input.candidate.practiceId ? { practiceId: input.candidate.practiceId } : {}),
    evidenceBindingIds: [...input.candidate.evidenceBindingIds].sort(),
    ...(input.candidate.baselineDigest ? { baselineDigest: input.candidate.baselineDigest } : {}),
    score: input.candidate.score ?? scoreRecommendation(input.risk.risk, input.uncertainty.uncertainty),
    risk: {
      level: input.risk.risk,
      signals: [...new Set(input.candidate.riskSignals ?? [])].sort(),
      reasonCodes: input.risk.reasonCodes
    },
    uncertainty: {
      level: input.uncertainty.uncertainty,
      signals: [...new Set(input.candidate.uncertaintySignals ?? [])].sort(),
      reasonCodes: input.uncertainty.reasonCodes
    },
    policyOutcome: {
      enforcement: input.candidate.enforcement,
      l3InvestigationEligible: isL3InvestigationEligible({
        level: input.level,
        risk: input.risk.risk,
        uncertainty: input.uncertainty.uncertainty
      })
    }
  };
}

function scoreRecommendation(risk: RecommendationRisk, uncertainty: RecommendationUncertainty): number {
  const riskScore = risk === "high" ? 3 : risk === "medium" ? 2 : 1;
  const uncertaintyScore = uncertainty === "high" ? 3 : uncertainty === "medium" ? 2 : 1;
  return riskScore * 10 + uncertaintyScore;
}

function selectHighestLevel(levels: readonly RecommendationSchedulerLevel[]): RecommendationSchedulerLevel {
  const order: RecommendationSchedulerLevel[] = ["L0", "L1", "L2", "L3", "L4"];
  return levels.reduce<RecommendationSchedulerLevel>(
    (highest, level) => order.indexOf(level) > order.indexOf(highest) ? level : highest,
    "L0"
  );
}

function budgetRecommendationCandidates(
  candidates: readonly RecommendationSchedulerCandidate[],
  maxRecommendationsPerRun: number
): RecommendationSchedulerCandidate[] {
  if (maxRecommendationsPerRun <= 0) return [];
  return [...candidates]
    .sort((left, right) =>
      (right.score ?? 0) - (left.score ?? 0)
      || left.subject.localeCompare(right.subject)
      || (left.practiceId ?? "").localeCompare(right.practiceId ?? "")
      || recommendationFingerprint(left).localeCompare(recommendationFingerprint(right))
    )
    .slice(0, maxRecommendationsPerRun);
}

function findActiveCooldown(
  cooldowns: readonly RecommendationCooldownState[],
  candidate: { subject: string; practiceId?: string },
  now: string,
  defaultCooldownMs = DEFAULT_COOLDOWN_MS
): string | undefined {
  const nowMs = Date.parse(now);
  for (const cooldown of cooldowns) {
    if (cooldown.practiceId && cooldown.practiceId !== candidate.practiceId) continue;
    if (cooldown.subject && cooldown.subject !== candidate.subject) continue;
    const until = cooldown.cooldownUntil ?? new Date(Date.parse(cooldown.lastRecommendedAt) + defaultCooldownMs).toISOString();
    if (Date.parse(until) > nowMs) return until;
  }
  return undefined;
}

function assertNonNegativeInteger(value: number, path: string): void {
  if (!Number.isInteger(value) || value < 0) throw new Error(`recommendation-scheduler-policy-invalid:${path}`);
}

function lifecycleStatus(current: RecommendationStatus, action: RecommendationLifecycleAction): RecommendationStatus {
  if (action === "reopen") return "open";
  if (["resolved", "superseded", "expired"].includes(current)) {
    throw new Error(`recommendation-lifecycle-terminal-status: ${current}`);
  }
  const next: Record<Exclude<RecommendationLifecycleAction, "reopen">, RecommendationStatus> = {
    acknowledge: "acknowledged",
    accept: "accepted",
    reject: "rejected",
    defer: "deferred",
    waive: "waived",
    resolve: "resolved",
    supersede: "superseded",
    expire: "expired"
  };
  return next[action];
}

export function latestRecommendationsById<T extends RecommendationV2 | RecommendationV3>(
  recommendations: readonly T[]
): T[] {
  const latest = new Map<string, T>();
  for (const recommendation of recommendations) {
    const current = latest.get(recommendation.recommendationId);
    if (!current || recommendation.updatedAt.localeCompare(current.updatedAt) >= 0) {
      latest.set(recommendation.recommendationId, recommendation);
    }
  }
  return [...latest.values()].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || left.recommendationId.localeCompare(right.recommendationId)
  );
}

function emptyStatusCounts(): Record<RecommendationStatus, number> {
  return {
    open: 0,
    acknowledged: 0,
    accepted: 0,
    rejected: 0,
    deferred: 0,
    waived: 0,
    resolved: 0,
    superseded: 0,
    expired: 0
  };
}

function recommendationSignalCount(runs: readonly RecommendationRunV1[], fallback: number): number {
  const total = runs.reduce((sum, run) => sum + run.metrics.matchCount, 0);
  return total > 0 ? total : fallback;
}

function repeatedSuppressionCount(runs: readonly RecommendationRunV1[]): number {
  let count = 0;
  for (const run of runs) {
    const suppressed = Array.isArray(run.extensions?.suppressed) ? run.extensions.suppressed : [];
    count += suppressed.filter((entry) =>
      typeof entry === "object"
      && entry !== null
      && (entry as { reasonCode?: unknown }).reasonCode === "duplicate-active-fingerprint"
    ).length;
  }
  return count;
}

function isRepeatedNoiseFeedback(feedback: RecommendationFeedbackV1): boolean {
  return (feedback.action === "reject" || feedback.action === "waive")
    && /\b(noise|duplicate|repeated)\b/i.test(feedback.reason);
}

function rate(numerator: number, denominator: number): number {
  return denominator <= 0 ? 0 : Number((numerator / denominator).toFixed(6));
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function percentile(values: readonly number[], percentileValue: number): number | null {
  if (values.length === 0) return null;
  const index = Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * percentileValue)));
  return values[index] ?? null;
}

export function digestSuffix(digest: string): string {
  return digest.replace(/^sha256:/, "").slice(0, 16);
}

/** Owned by contracts, beside the Git decision contract that records it. */
export { REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION };

export interface PreviousRecommendationV3 {
  recommendationId: string;
  fingerprint: string;
  status: RecommendationStatus;
  updatedAt: string;
  /** The generation this one regresses from; generations of one fingerprint form one chain. */
  regressesFrom: string | null;
  /**
   * Where `status` comes from (ADR-0046). `git` is a decision file in the current checkout, the only
   * authority for a human status. `ledger` is a SQLite record: authoritative for the machine
   * statuses (`open`, `superseded`, `expired`) only. A human status with `ledger` authority is audit
   * of a decision that is not in this checkout; it suppresses nothing, and its fingerprint is
   * emitted as a new generation that regresses from it, never as `open` under the decided id.
   */
  decisionAuthority: "git" | "ledger";
  /**
   * The prior record's `payload.metrics` when it is a `structural_observation` that carries them,
   * otherwise `null`: the measurement a `rejected` or `waived` decision was taken against.
   */
  observationMetrics: Record<string, number | null> | null;
  observationScopeDigest?: string;
}

export interface PlanRefactorRecommendationRunInput {
  repository: ArchitectureRepositoryIdentityV1;
  worktree: ArchitectureWorktreeIdentityV1;
  snapshot: ModuleStatisticsSnapshotV1;
  assessment: RefactorAssessmentV1;
  /** The proposal returned by `assessRefactor`, carrying resolved `unresolvedTargets`. */
  proposal?: RefactorProposalV1;
  /**
   * The manifest `product.id` every refactor subject selector is scoped by (ADR-0046). The runtime
   * reads and validates it; the planner never derives it from `repository`, whose `repositoryId`
   * is a digest of the worktree path.
   */
  recommendationNamespace: string;
  /** Digest of the Git decision set `previousRecommendations` was materialized from. */
  decisionSetDigest: string;
  previousRecommendations?: PreviousRecommendationV3[];
  cooldowns?: RecommendationCooldownState[];
  catalogDigest: string;
  now: string;
  policyMode?: RecommendationPolicyMode;
  schedulerPolicy?: PracticeRecommendationSchedulerPolicyV1;
  engineVersion?: string;
  /**
   * The one sample limit every recorded observation's evidence is cut to, 0..
   * `REFACTOR_OBSERVATION_EVIDENCE_LIMIT` (the default). The recorder lowers it until the run's
   * event fits the ledger's persisted-JSON ceiling. A cut keeps `totalCount` and sets `truncated`;
   * it never reaches a fingerprint, an id or the assessment, which keeps its full evidence.
   */
  evidenceSampleLimit?: number;
  /**
   * Optional observation kind filter applied before ranking, suppression, and the
   * `maxRecommendationsPerRun` cap, so out-of-scope observation kinds do not consume cap slots
   * or inflate `candidateBudget`.
   */
  allowedObservationKinds?: readonly RefactorObservationKind[];
}

export interface RefactorRecommendationRunPlan {
  run: RecommendationRunV1;
  recommendations: RecommendationV3[];
  /**
   * Always carries the measured baseline snapshot, so RF4 can compute `direction` and `regressed`
   * against the state the recommendation was raised from. A `model_adoption_required` proposal
   * adds a second item and records no proposal.
   */
  evidenceItems: EvidenceItemV2[];
  /** One binding per emitted recommendation, pointing at the baseline snapshot item. */
  evidenceBindings: EvidenceBindingV1[];
  suppressed: RecommendationSuppression[];
  /** The one sample limit every observation's evidence was cut to in this plan. */
  evidenceSampleLimit: number;
  /** How the scheduler's `maxRecommendationsPerRun` cap applied to this run's candidates. */
  candidateBudget: RefactorCandidateBudget;
  inputDigest: string;
  outputDigest: string;
}

export interface RefactorCandidateBudget {
  maxRecommendationsPerRun: number;
  candidateCount: number;
  /**
   * Candidates the cap cut, after active and decided suppression; they are neither recorded nor
   * reported as suppressed.
   */
  omittedCandidateCount: number;
}

/**
 * `practice` delegates to the RF0-frozen hasher: `recommendationId` is derived from
 * `fingerprint`, so a migrated v2 record must keep the identity it was written with. Refactor
 * categories hash the contract-owned canonical input under a v3 fingerprint schema tag; v3 is the
 * first whose subject selector is scoped by the product namespace rather than the worktree path.
 */
export function recommendationV3Fingerprint(
  recommendation: Pick<RecommendationV3, "category" | "subject" | "subjectSelectorId" | "practiceId" | "payload" | "evidenceBindingIds">
): string {
  if (recommendation.category === "practice") {
    const payload = recommendation.payload as PracticeRecommendationPayloadV1;
    return recommendationFingerprint({
      ...(recommendation.practiceId ? { practiceId: recommendation.practiceId } : {}),
      subject: recommendation.subject,
      evidenceBindingIds: [...recommendation.evidenceBindingIds],
      ...(payload.baselineDigest ? { baselineDigest: payload.baselineDigest } : {})
    });
  }
  return digestJson({
    schemaVersion: REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION,
    ...recommendationV3FingerprintInput(recommendation)
  } as unknown as Json);
}

/**
 * Materializes one assessment as `RecommendationV3` records.
 *
 * Additive beside `planRecommendationRun`, which stays byte-frozen. Every emitted record is
 * checked against `recommendationV3InvariantIssues` and the planner throws rather than handing
 * the daemon a record the ledger would have to trust unchecked.
 */
export function planRefactorRecommendationRun(input: PlanRefactorRecommendationRunInput): RefactorRecommendationRunPlan {
  const engineVersion = input.engineVersion ?? RECOMMENDATION_SCHEDULER_ENGINE_VERSION;
  const schedulerPolicy = normalizeRecommendationSchedulerPolicy(input.schedulerPolicy);
  const policyMode = input.policyMode ?? schedulerPolicy.policyMode;
  const now = input.now;
  const namespaceIssues = refactorNamespaceIssues(input.recommendationNamespace, "recommendationNamespace");
  if (namespaceIssues.length > 0) throw new Error(`AC_SCHEMA_INVALID: ${namespaceIssues.join("; ")}`);
  const evidenceSampleLimit = input.evidenceSampleLimit ?? REFACTOR_OBSERVATION_EVIDENCE_LIMIT;
  if (!Number.isInteger(evidenceSampleLimit) || evidenceSampleLimit < 0 || evidenceSampleLimit > REFACTOR_OBSERVATION_EVIDENCE_LIMIT) {
    throw new Error(`AC_SCHEMA_INVALID: evidenceSampleLimit must be an integer between 0 and ${REFACTOR_OBSERVATION_EVIDENCE_LIMIT}`);
  }
  const baselineEvidence = baselineSnapshotEvidenceItem(input);
  const evidenceItems = [baselineEvidence, ...modelAdoptionEvidenceItems(input)];
  const allowedObservationKinds = input.allowedObservationKinds === undefined
    ? undefined
    : [...new Set(input.allowedObservationKinds)].sort();
  const candidateDrafts = [...observationDrafts(input, evidenceSampleLimit, allowedObservationKinds), ...proposalDrafts(input)];
  const observationScopeDigest = refactorSnapshotScopeDigest(input.snapshot.scope);

  // Active and decided suppression run before the cap, so a fingerprint the ledger already holds
  // never takes a slot from a new candidate; the cap then counts only what could be emitted.
  const latestByFingerprint = latestRecommendationV3ByFingerprint(input.previousRecommendations ?? []);
  const suppressed: RecommendationSuppression[] = [];
  const eligible: { draft: RefactorRecommendationDraft; previous: PreviousRecommendationV3 | undefined }[] = [];
  if (schedulerPolicy.enabled) {
    for (const draft of rankRefactorDrafts(candidateDrafts)) {
      const previous = latestByFingerprint.get(draft.fingerprint);
      if (previous && unbackedHumanDecision(previous)) {
        eligible.push({ draft, previous });
        continue;
      }
      if (previous && REFACTOR_ACTIVE_RECOMMENDATION_STATUSES.has(previous.status)) {
        suppressed.push({
          reasonCode: "duplicate-active-fingerprint",
          fingerprint: draft.fingerprint,
          subject: draft.subjectSelectorId,
          previousRecommendationId: previous.recommendationId
        });
        continue;
      }
      if (previous && REFACTOR_DECIDED_RECOMMENDATION_STATUSES.has(previous.status) && !refactorObservationWorsened(previous, draft, observationScopeDigest)) {
        suppressed.push({
          reasonCode: "decided-fingerprint",
          fingerprint: draft.fingerprint,
          subject: draft.subjectSelectorId,
          previousRecommendationId: previous.recommendationId
        });
        continue;
      }
      eligible.push({ draft, previous });
    }
  }
  const selected = eligible.slice(0, Math.max(0, schedulerPolicy.budgets.maxRecommendationsPerRun));
  // Disabled, nothing is evaluated and every candidate is omitted; enabled, only the cap omits.
  const omittedCandidateCount = schedulerPolicy.enabled ? eligible.length - selected.length : candidateDrafts.length;

  const inputDigest = digestJson({
    schemaVersion: "archcontext.refactor-recommendation-run-input/v1",
    engineVersion,
    trigger: { level: "L2", source: "refactor_scan" },
    policyMode,
    schedulerPolicy,
    ...(allowedObservationKinds === undefined ? {} : { allowedObservationKinds }),
    catalogDigest: input.catalogDigest,
    recommendationNamespace: input.recommendationNamespace,
    decisionSetDigest: input.decisionSetDigest,
    snapshotDigest: input.snapshot.snapshotDigest,
    assessmentDigest: input.assessment.assessmentDigest,
    proposalDigest: input.assessment.proposalDigest,
    candidates: candidateDrafts.map((draft) => ({
      category: draft.category,
      subjectSelectorId: draft.subjectSelectorId,
      fingerprint: draft.fingerprint,
      score: draft.score
    })),
    selectedFingerprints: selected.map(({ draft }) => draft.fingerprint),
    evidenceItemIds: evidenceItems.map((item) => item.evidenceId),
    previousRecommendations: (input.previousRecommendations ?? []).map((recommendation) => ({
      fingerprint: recommendation.fingerprint,
      status: recommendation.status,
      updatedAt: recommendation.updatedAt,
      regressesFrom: recommendation.regressesFrom,
      decisionAuthority: recommendation.decisionAuthority,
      observationMetrics: recommendation.observationMetrics,
      ...(recommendation.observationScopeDigest === undefined ? {} : { observationScopeDigest: recommendation.observationScopeDigest })
    })),
    cooldowns: input.cooldowns ?? [],
    // The invocation clock is part of the run's identity. Without it two scans at the same HEAD
    // whose candidates are all suppressed derive the same runId, and therefore the same event id
    // and idempotency key, with different timestamps — an idempotency conflict on append rather
    // than a second run that honestly reports "everything was already open".
    now
  } as unknown as Json);
  const runId = `recommendation_run.${digestSuffix(inputDigest)}`;

  const recommendations: RecommendationV3[] = [];
  const evidenceBindings: EvidenceBindingV1[] = [];

  for (const { draft, previous } of selected) {
    const cooldown = findActiveCooldown(
      input.cooldowns ?? [],
      { subject: draft.subjectSelectorId },
      now,
      schedulerPolicy.frequency.cooldownMs
    );
    if (cooldown) {
      suppressed.push({
        reasonCode: "cooldown-active",
        fingerprint: draft.fingerprint,
        subject: draft.subjectSelectorId,
        cooldownUntil: cooldown
      });
      continue;
    }
    // A resolved prior, or a rejected/waived one that got worse, is never touched:
    // the re-detection is a new record that points back at it, never `open` under the old id.
    const relations: RecommendationRelationsV1 = previous !== undefined
      && (previous.status === "resolved" || REFACTOR_DECIDED_RECOMMENDATION_STATUSES.has(previous.status) || unbackedHumanDecision(previous))
      ? { regressesFrom: previous.recommendationId }
      : {};
    const recommendationId = refactorRecommendationId(draft.fingerprint, relations.regressesFrom ?? null);
    const binding = baselineEvidenceBinding(baselineEvidence, recommendationId, now);
    evidenceBindings.push(binding);
    const evidenceBindingIds = [binding.bindingId];
    const record = {
      schemaVersion: RECOMMENDATION_V3_SCHEMA_VERSION,
      recommendationId,
      runId,
      fingerprint: draft.fingerprint,
      subject: draft.subject,
      status: "open",
      confidence: draft.confidence,
      enforcement: draft.enforcement,
      risk: draft.risk,
      uncertainty: draft.uncertainty,
      evidenceBindingIds,
      explanation: draft.explanation,
      authoredBy: draft.authoredBy,
      subjectSelectorId: draft.subjectSelectorId,
      relations,
      createdAt: now,
      updatedAt: now,
      category: draft.category,
      payload: draft.payload,
      extensions: {
        assessmentDigest: input.assessment.assessmentDigest,
        baselineSnapshotDigest: input.snapshot.snapshotDigest,
        ...(observationScopeDigest === undefined ? {} : { baselineScopeDigest: observationScopeDigest }),
        riskSignals: [...draft.riskSignals].sort(),
        uncertaintySignals: [...draft.uncertaintySignals].sort(),
        // The scheduler's ordering key, recorded so a truncated run is auditable.
        score: draft.score
      }
    } as RecommendationV3;
    const issues = recommendationV3InvariantIssues(record);
    if (issues.length > 0) throw new Error(`AC_SCHEMA_INVALID: ${issues.join("; ")}`);
    recommendations.push(record);
  }

  const outputDigest = digestJson({
    schemaVersion: "archcontext.refactor-recommendation-run-output/v1",
    recommendationIds: recommendations.map((recommendation) => recommendation.recommendationId).sort(),
    fingerprints: recommendations.map((recommendation) => recommendation.fingerprint).sort(),
    evidenceItemIds: evidenceItems.map((item) => item.evidenceId).sort(),
    evidenceBindingIds: evidenceBindings.map((binding) => binding.bindingId).sort(),
    suppressed: suppressed.map((entry) => ({
      reasonCode: entry.reasonCode,
      fingerprint: entry.fingerprint,
      subject: entry.subject
    })),
    budget: refactorSchedulerBudget(schedulerPolicy, candidateDrafts.length, selected.length, omittedCandidateCount)
  } as unknown as Json);

  const run: RecommendationRunV1 = {
    schemaVersion: RECOMMENDATION_RUN_SCHEMA_VERSION,
    runId,
    repository: input.repository,
    worktree: input.worktree,
    trigger: { level: "L2", source: "refactor_scan" },
    engineVersion,
    catalogDigest: input.catalogDigest,
    inputDigest,
    outputDigest,
    policyMode,
    status: "succeeded",
    startedAt: now,
    completedAt: now,
    recommendationIds: recommendations.map((recommendation) => recommendation.recommendationId),
    metrics: {
      matchCount: candidateDrafts.length,
      evidenceBindingCount: evidenceBindings.length,
      unboundEvidenceCount: evidenceItems.filter(
        (item) => !evidenceBindings.some((binding) => binding.evidenceId === item.evidenceId)
      ).length
    },
    extensions: {
      suppressed: suppressed as unknown as Json,
      assessmentDigest: input.assessment.assessmentDigest,
      baselineSnapshotDigest: input.snapshot.snapshotDigest,
      proposalDigest: input.assessment.proposalDigest,
      scale: input.assessment.scale,
      evidenceItemIds: evidenceItems.map((item) => item.evidenceId),
      evidenceBindingIds: evidenceBindings.map((binding) => binding.bindingId),
      schedulerPolicy: schedulerPolicy as unknown as Json,
      schedulerBudget: refactorSchedulerBudget(schedulerPolicy, candidateDrafts.length, selected.length, omittedCandidateCount),
      // Recorded so a run whose evidence was cut to fit the ledger says so.
      evidenceSampleLimit
    }
  };

  return {
    run,
    recommendations,
    evidenceItems,
    evidenceBindings,
    suppressed,
    evidenceSampleLimit,
    candidateBudget: {
      maxRecommendationsPerRun: schedulerPolicy.budgets.maxRecommendationsPerRun,
      candidateCount: candidateDrafts.length,
      omittedCandidateCount
    },
    inputDigest,
    outputDigest
  };
}

/**
 * Whether a `rejected` or `waived` observation got worse since the decision: a severity metric of
 * its kind (`REFACTOR_OBSERVATION_SEVERITY_METRICS`) is now higher than in the decided record's
 * `payload.metrics` measured in the same scope. Module size, the evidence sample, the baseline
 * digest and HEAD never reopen a decision. A `refactor_proposal` fingerprints every material field already
 * (`proposalDigest`, scale, affected nodes, major-change reasons), so its decided fingerprint never
 * reopens; nor does a prior that carries no metrics.
 */
function refactorObservationWorsened(
  previous: PreviousRecommendationV3,
  draft: RefactorRecommendationDraft,
  observationScopeDigest: string | undefined
): boolean {
  if (draft.category !== "structural_observation" || previous.observationMetrics === null
    || previous.observationScopeDigest !== observationScopeDigest) return false;
  const payload = draft.payload as StructuralObservationPayloadV1;
  return observationSeverityWorsened(payload.kind, previous.observationMetrics, payload.metrics);
}

export function refactorRecommendationRunLedgerPayload(plan: RefactorRecommendationRunPlan): Record<string, Json> {
  return {
    recommendationRuns: [plan.run as unknown as Json],
    recommendations: plan.recommendations as unknown as Json,
    feedback: [],
    waivers: []
  };
}

/**
 * `recommendation.<digest(fingerprint)>` would collide with — and `INSERT OR REPLACE` — the
 * resolved record a regression points back at. Binding `regressesFrom` into the id keeps every
 * link in a regression chain a distinct row.
 */
export function refactorRecommendationId(fingerprint: string, regressesFrom: string | null): string {
  return `recommendation.${digestSuffix(digestJson({ fingerprint, regressesFrom } as unknown as Json))}`;
}

interface RefactorRecommendationDraft {
  category: RecommendationV3["category"];
  subject: string;
  subjectSelectorId: string;
  payload: RecommendationV3["payload"];
  authoredBy: RecommendationAuthorV1;
  enforcement: RecommendationV2["enforcement"];
  confidence: RecommendationV2["confidence"];
  explanation: string[];
  riskSignals: RecommendationRiskSignal[];
  uncertaintySignals: RecommendationUncertaintySignal[];
  fingerprint: string;
  risk: RecommendationRisk;
  uncertainty: RecommendationUncertainty;
  score: number;
}

/**
 * Same order as `budgetRecommendationCandidates`: highest score first, then stable tiebreakers so
 * truncation is deterministic. Within an equal score, bidirectional pairs come first, cheapest cut
 * first (`thinDirectionEdgeCount`, `totalEdgeCount`, then the two ends); every other draft follows
 * by the lowest `subjectSelectorId`, then the lowest `fingerprint`. When the cap bites, the
 * surviving drafts are the highest-scoring unsuppressed ones in that order.
 */
function rankRefactorDrafts(drafts: readonly RefactorRecommendationDraft[]): RefactorRecommendationDraft[] {
  return [...drafts].sort((left, right) => {
    const leftPair = pairRankKey(left);
    const rightPair = pairRankKey(right);
    return right.score - left.score
      || (leftPair ? 0 : 1) - (rightPair ? 0 : 1)
      || (leftPair && rightPair
        ? leftPair.thin - rightPair.thin
          || leftPair.total - rightPair.total
          || leftPair.first.localeCompare(rightPair.first)
          || leftPair.second.localeCompare(rightPair.second)
        : 0)
      || left.subjectSelectorId.localeCompare(right.subjectSelectorId)
      || left.fingerprint.localeCompare(right.fingerprint);
  });
}

function pairRankKey(draft: RefactorRecommendationDraft): { thin: number; total: number; first: string; second: string } | undefined {
  if (draft.category !== "structural_observation") return undefined;
  const payload = draft.payload as StructuralObservationPayloadV1;
  if (payload.kind !== "cycle") return undefined;
  return {
    thin: payload.metrics.thinDirectionEdgeCount ?? 0,
    total: payload.metrics.totalEdgeCount ?? 0,
    first: payload.affectedNodeIds[0] ?? "",
    second: payload.affectedNodeIds[1] ?? ""
  };
}

function refactorSchedulerBudget(
  schedulerPolicy: NormalizedRecommendationSchedulerPolicy,
  candidateCount: number,
  selectedCount: number,
  omittedCount: number
): Json {
  return {
    maxRecommendationsPerRun: schedulerPolicy.budgets.maxRecommendationsPerRun,
    inputCandidateCount: candidateCount,
    selectedCandidateCount: selectedCount,
    omittedCandidateCount: omittedCount,
    enabled: schedulerPolicy.enabled
  } as unknown as Json;
}

/**
 * Seals a draft: the fingerprint, the risk/uncertainty levels and the budget score are all derived
 * here so the scheduler can order and truncate before any record is built.
 */
function sealDraft(
  draft: Omit<RefactorRecommendationDraft, "fingerprint" | "risk" | "uncertainty" | "score">,
  baselineEvidenceId: string
): RefactorRecommendationDraft {
  const risk = computeRecommendationRisk(draft.riskSignals);
  // Every emitted record carries exactly one baseline-snapshot binding, so uncertainty is scored
  // against that one binding rather than against an empty list.
  const uncertainty = computeRecommendationUncertainty({
    confidence: draft.confidence,
    evidenceBindingIds: [baselineEvidenceId],
    uncertaintySignals: draft.uncertaintySignals
  });
  return {
    ...draft,
    fingerprint: draftFingerprint(draft),
    risk: risk.risk,
    uncertainty: uncertainty.uncertainty,
    score: scoreRecommendation(risk.risk, uncertainty.uncertainty)
  };
}

const DAEMON_AUTHOR: RecommendationAuthorV1 = { kind: "daemon", id: "archctxd", source: "daemon" };

const OBSERVATION_RISK_SIGNALS: Readonly<Record<RefactorObservationKind, readonly RecommendationRiskSignal[]>> = {
  "co-change-coupling": ["boundary-change"],
  "cycle": ["cycle-detected"],
  "residual-cycle": ["cycle-detected"],
  "direction-violation": ["boundary-change"],
  "entrypoint-bypass": ["boundary-change"],
  "evidence-gap": [],
  "low-cohesion-god-file": [],
  "ownership-ambiguous": ["ownership-change"],
  "undeclared-footprint": ["ownership-change"],
  "unowned-paths": ["ownership-change"],
  "unstable-dependency": ["boundary-change"]
};

const MAJOR_CHANGE_RISK_SIGNALS: Readonly<Record<ArchitectureMajorChangeReasonCode, RecommendationRiskSignal>> = {
  "constraint-changed": "boundary-change",
  "entrypoint-changed": "external-contract-change",
  "interface-changed": "external-contract-change",
  "lifecycle-changed": "boundary-change",
  "node-added": "boundary-change",
  "node-moved": "boundary-change",
  "node-removed": "boundary-change",
  "node-renamed": "boundary-change",
  "ownership-changed": "ownership-change",
  "relation-changed": "boundary-change",
  "responsibility-changed": "ownership-change",
  "risk-boundary-changed": "boundary-change",
  "verified-flow-proof-changed": "external-contract-change"
};

function observationDrafts(
  input: PlanRefactorRecommendationRunInput,
  evidenceSampleLimit: number,
  allowedObservationKinds?: readonly RefactorObservationKind[]
): RefactorRecommendationDraft[] {
  const baselineEvidenceId = baselineSnapshotEvidenceItem(input).evidenceId;
  const allowed = allowedObservationKinds === undefined ? undefined : new Set(allowedObservationKinds);
  const observations = allowed === undefined
    ? input.assessment.observations
    : input.assessment.observations.filter((assessed) => allowed.has(assessed.kind));
  return observations.map((assessed) => {
    const observation = { ...assessed, evidence: limitEvidenceSample(assessed.evidence, evidenceSampleLimit) };
    // Producer-authored: the assessment measured which nodes the observation is about.
    const affectedNodeIds = [...observation.affectedNodeIds];
    const payload: StructuralObservationPayloadV1 = {
      assessmentDigest: input.assessment.assessmentDigest,
      kind: observation.kind,
      affectedNodeIds,
      baselineSnapshotDigest: input.snapshot.snapshotDigest,
      // RF4 owns the kind-to-outcome derivation in refactor-assessment; RF3 records the fact, not
      // the acceptance test for it, so this stays empty rather than forking a second definition.
      derivedOutcomes: [],
      // Copied verbatim so the record is self-contained; none of them is fingerprinted.
      metrics: { ...observation.metrics },
      signalIds: [...observation.signalIds],
      evidence: observation.evidence
    };
    return sealDraft({
      category: "structural_observation" as const,
      // `subject` keeps the v2 meaning: the graph subject a reader searches for. It is the raw
      // RF2 observation subject, not the selector digest, so FTS and `open_recommendations_view`
      // stay readable.
      subject: observation.subjectSelectorId,
      subjectSelectorId: observationSubjectSelectorId(input, observation),
      payload,
      authoredBy: DAEMON_AUTHOR,
      enforcement: "advisory" as const,
      confidence: input.assessment.confidence.level,
      explanation: observationExplanation(observation, affectedNodeIds),
      riskSignals: [...OBSERVATION_RISK_SIGNALS[observation.kind]],
      uncertaintySignals: coverageUncertaintySignals(input.snapshot)
    }, baselineEvidenceId);
  });
}

/**
 * Cuts one observation's evidence sample to its first `limit` entries. The sample is already in
 * canonical order, so the cut is a prefix: deterministic, still sorted, `totalCount` unchanged and
 * `truncated` true exactly when entries were left out. Id lists are bounded by the contract.
 */
function limitEvidenceSample(evidence: RefactorObservationEvidenceV1, limit: number): RefactorObservationEvidenceV1 {
  if (evidenceLength(evidence) <= limit) return evidence;
  const truncated = evidence.totalCount > limit;
  switch (evidence.kind) {
    case "cycle":
      // A pair is cut by direction, thin first, so its cheapest cut is never the part cut away.
      return sampleRefactorPairEvidence(evidence, limit);
    case "residual-cycle":
      return { ...evidence, edges: evidence.edges.slice(0, limit), truncated };
    case "direction-violation":
      return { ...evidence, violations: evidence.violations.slice(0, limit), truncated };
    case "evidence-gap":
      return { ...evidence, unresolvedImports: evidence.unresolvedImports.slice(0, limit), truncated };
    case "low-cohesion-god-file":
      return { ...evidence, files: evidence.files.slice(0, limit), truncated };
    case "entrypoint-bypass":
      return { ...evidence, edges: evidence.edges.slice(0, limit), truncated };
    case "unstable-dependency":
      return { ...evidence, targets: evidence.targets.slice(0, limit), truncated };
    case "co-change-coupling":
      return { ...evidence, pairs: evidence.pairs.slice(0, limit), truncated };
    default:
      return { ...evidence, paths: evidence.paths.slice(0, limit), truncated };
  }
}

/** How many evidence entries the explanation names inline; the payload carries the full sample. */
const EXPLANATION_EXAMPLE_LIMIT = 3;

/**
 * Kind-specific prose built from the observation's own evidence: what was measured, how much of
 * it, and the first few concrete locations. Paths, lines, specifiers and node ids only.
 */
export function observationExplanation(observation: RefactorObservationV1, affectedNodeIds: readonly string[]): string[] {
  const evidence = observation.evidence;
  const more = (shown: number): string[] => evidence.totalCount > shown
    ? [`… and ${evidence.totalCount - shown} more (${evidence.truncated ? `evidence lists the first ${evidenceLength(evidence)}` : "listed in the evidence"}).`]
    : [];
  switch (evidence.kind) {
    case "cycle": {
      // The contract requires these for a pair; the record validator rejects one without them.
      const [thin, thick] = evidence.directions;
      const thinEdges = evidence.edges.filter((edge) => edge.fromNodeId === thin!.fromNodeId && edge.toNodeId === thin!.toNodeId);
      const thickEdges = evidence.edges.filter((edge) => edge.fromNodeId === thick!.fromNodeId && edge.toNodeId === thick!.toNodeId);
      const examples = [...thinEdges, ...thickEdges].slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${evidence.memberNodeIds[0]} and ${evidence.memberNodeIds[1]} import each other: ${observation.metrics.forwardEdgeCount} file edge(s) ${evidence.memberNodeIds[0]} → ${evidence.memberNodeIds[1]}, ${observation.metrics.backwardEdgeCount} back.`,
        `The thinner direction is ${thin!.fromNodeId} → ${thin!.toNodeId} (${observation.metrics.thinDirectionEdgeCount} file edge(s)); removing it breaks this pair. It is a cost hint, not an approved change.`,
        ...examples.map((edge) => `${edgeText(edge)} (${edge.fromNodeId} → ${edge.toNodeId}).`),
        ...more(examples.length)
      ];
    }
    case "residual-cycle": {
      const memberCount = observation.metrics.memberCount as number;
      const examples = evidence.edges.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `Import cycle between ${memberCount} modules (${idListText(evidence.memberNodeIds, memberCount)}) that remains even after the thinner direction of every mutually importing pair is removed: ${observation.metrics.cycleEdgeCount} module dependency edge(s) keep it closed.`,
        ...examples.map((edge) => `${edgeText(edge)} (${edge.fromNodeId} → ${edge.toNodeId}).`),
        ...more(examples.length)
      ];
    }
    case "direction-violation": {
      const examples = evidence.violations.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${observation.subjectSelectorId} breaks ${evidence.totalCount} declared dependency direction rule edge(s) (${idListText(evidence.constraintIds, evidence.constraintCount)}).`,
        ...examples.map((violation) => `${violation.constraintId}: ${edgeText(violation)} (${violation.fromNodeId} → ${violation.toNodeId}).`),
        ...more(examples.length)
      ];
    }
    case "ownership-ambiguous": {
      const examples = evidence.paths.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${evidence.totalCount} file(s) owned by ${observation.subjectSelectorId} are also claimed by a node outside its parent chain.`,
        ...examples.map((entry) => `${entry.path} is claimed by ${ownerText(entry)}.`),
        ...more(examples.length)
      ];
    }
    case "undeclared-footprint": {
      const examples = evidence.paths.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${observation.subjectSelectorId} declares no source.include footprint, so none of its files or imports are measured.`,
        ...(evidence.totalCount === 0
          ? ["It declares no entrypoint paths either."]
          : examples.map((entry) => `Declared entrypoint ${entry.path} is ${entry.candidateOwnerNodeIds.length === 0 ? "owned by no node" : `owned by ${ownerText(entry)}`}.`)),
        ...(evidence.totalCount === 0 ? [] : more(examples.length))
      ];
    }
    case "unowned-paths": {
      const examples = evidence.paths.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${evidence.totalCount} tracked file(s) under a declared source root are owned by no declared node.`,
        ...examples.map((entry) => entry.candidateOwnerNodeIds.length === 0
          ? `${entry.path} (no node owns a file in its directory).`
          : `${entry.path} (its directory also holds files owned by ${ownerText(entry)}).`),
        ...more(examples.length)
      ];
    }
    case "evidence-gap": {
      const examples = evidence.unresolvedImports.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `Code facts coverage is ${evidence.coverage} (${evidence.reasonCodes.join(", ")}), so structural metrics${affectedNodeIds.length > 0 ? ` for ${affectedNodeIds.join(", ")}` : ""} are incomplete.`,
        ...(evidence.reasonCodes.includes("code-facts-import-limit") ? [importLimitText(observation.metrics)] : []),
        ...(evidence.totalCount === 0
          ? []
          : [`${evidence.totalCount} import specifier(s) did not resolve to a tracked file.`, ...examples.map((entry) => `${locationText(entry.fromPath, entry.fromLine)} imports ${entry.specifier}.`), ...more(examples.length)])
      ];
    }
    case "low-cohesion-god-file": {
      const examples = evidence.files.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${observation.subjectSelectorId} owns ${evidence.totalCount} low-cohesion oversized file(s) with disconnected symbol clusters.`,
        ...examples.map((entry) => `${entry.path} (${entry.lineCount} lines, ${entry.topLevelSymbolCount} top-level symbols, ${entry.clusterCount} clusters).`),
        ...more(examples.length)
      ];
    }
    case "entrypoint-bypass": {
      const examples = evidence.edges.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${observation.subjectSelectorId} has ${evidence.totalCount} cross-module import(s) bypassing declared entrypoints.`,
        ...examples.map((edge) => `${edgeText(edge)} (${edge.fromNodeId} → ${edge.toNodeId}).`),
        ...more(examples.length)
      ];
    }
    case "unstable-dependency": {
      const examples = evidence.targets.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${observation.subjectSelectorId} (fanIn=${evidence.sourceFanIn}, I=${evidence.sourceInstability}) depends on ${evidence.totalCount} markedly more unstable module(s).`,
        ...examples.map((target) => `${target.targetNodeId} (I=${target.targetInstability}, delta=${target.delta}, edges=${target.edgeCount}).`),
        ...more(examples.length)
      ];
    }
    case "co-change-coupling": {
      const examples = evidence.pairs.slice(0, EXPLANATION_EXAMPLE_LIMIT);
      return [
        `${evidence.memberNodeIds.join(" and ")} show ${evidence.totalCount} high co-change file pair(s) over ${evidence.observedCommitCount} commits (window=${evidence.windowLimit}).`,
        ...examples.map((pair) => `${pair.pathA} <-> ${pair.pathB} (coChanges=${pair.coChangeCount}, jaccard=${pair.jaccard}).`),
        ...more(examples.length)
      ];
    }
  }
}

/** The index is complete; the scan limit cut the read, so the fix is a larger limit, not a new index. */
function importLimitText(metrics: RefactorObservationV1["metrics"]): string {
  const count = typeof metrics.importNodeCount === "number" ? `${metrics.importNodeCount} import nodes` : "more import nodes";
  return `The index holds ${count}, more than the scan import node limit of ${metrics.edgeLimit ?? "unknown"}. Run archctx refactor scan --import-node-limit <n> with a larger limit; a new CodeGraph index does not change this.`;
}

function evidenceLength(evidence: RefactorObservationEvidenceV1): number {
  switch (evidence.kind) {
    case "cycle":
    case "residual-cycle":
      return evidence.edges.length;
    case "direction-violation":
      return evidence.violations.length;
    case "evidence-gap":
      return evidence.unresolvedImports.length;
    case "low-cohesion-god-file":
      return evidence.files.length;
    case "entrypoint-bypass":
      return evidence.edges.length;
    case "unstable-dependency":
      return evidence.targets.length;
    case "co-change-coupling":
      return evidence.pairs.length;
    default:
      return evidence.paths.length;
  }
}

/** A bounded id list as prose: the listed prefix, then how many the contract cap left out. */
function idListText(ids: readonly string[], count: number): string {
  return count > ids.length ? `${ids.join(", ")} and ${count - ids.length} more` : ids.join(", ");
}

function ownerText(entry: RefactorEvidencePathV1): string {
  return idListText(entry.candidateOwnerNodeIds, entry.candidateOwnerCount);
}

function edgeText(edge: RefactorEvidenceImportEdgeV1): string {
  return `${locationText(edge.fromPath, edge.fromLine)} → ${edge.toPath} via ${edge.specifier}`;
}

function locationText(path: string, line: number | null): string {
  return line === null ? path : `${path}:${line}`;
}

/**
 * Canonical refactor selector identity for an observation subject, scoped by the product namespace
 * (ADR-0046). Subjects come in four shapes: a declared node id, `repository:<id>`, `pair:A|B` and
 * `cycle:<componentId>`. A pair or a residual cycle is not a declared node, so it is addressed as a
 * repository-kind selector whose stableKey is the subject itself: a pair's key is its two ends and
 * nothing else, so a module joining the surrounding component never moves it. A repository-wide
 * fact keys on the constant `repository`, never on the worktree-path `repositoryId`.
 */
function observationSubjectSelectorId(
  input: PlanRefactorRecommendationRunInput,
  observation: RefactorObservationV1
): string {
  const key = refactorRecommendationSubjectKey("structural_observation", observation.subjectSelectorId, observation.affectedNodeIds);
  return refactorSubjectSelectorId(key.selectorKind, input.recommendationNamespace, key.stableKey);
}

/**
 * The selector kind and stable key a refactor recommendation's subject is hashed under, from the
 * record alone: a proposal addresses its node set (`nodes:<sorted>|...`) or the repository; an
 * observation on a pair or a residual component is a repository-level fact keyed by that subject,
 * a repository observation is keyed `repository`, and any other observation subject is a module
 * node keyed `node:<id>`. The planner and the Git decision reader share this one rule.
 */
export function refactorRecommendationSubjectKey(
  category: "refactor_proposal" | "structural_observation",
  subject: string,
  affectedNodeIds: readonly string[]
): { selectorKind: "node" | "repository"; stableKey: string } {
  if (category === "refactor_proposal") {
    return affectedNodeIds.length === 0
      ? { selectorKind: "repository", stableKey: "repository" }
      : { selectorKind: "node", stableKey: `nodes:${[...affectedNodeIds].sort().join("|")}` };
  }
  if (subject.startsWith("pair:") || subject.startsWith("cycle:")) return { selectorKind: "repository", stableKey: subject };
  if (subject.startsWith("repository:")) return { selectorKind: "repository", stableKey: "repository" };
  return { selectorKind: "node", stableKey: `node:${subject}` };
}

function proposalDrafts(input: PlanRefactorRecommendationRunInput): RefactorRecommendationDraft[] {
  const proposal = input.proposal;
  if (!proposal) return [];
  const scale = input.assessment.scale;
  if (scale === null) throw new Error("AC_SCHEMA_INVALID: assessment.scale must be set when a proposal is recorded");
  // `model_adoption_required` names a gap in the declared model, not a refactor the ledger can
  // hold as a proposal; it is recorded as evidence instead (PRD RF3 Recommended Defaults).
  if (scale === "model_adoption_required") return [];
  const payload: RefactorProposalPayloadV1 = {
    assessmentDigest: input.assessment.assessmentDigest,
    proposalDigest: proposal.proposalDigest,
    scale,
    affectedNodeIds: input.assessment.affectedNodeIds,
    majorChangeReasons: input.assessment.majorChangeReasons,
    baselineSnapshotDigest: input.snapshot.snapshotDigest,
    ...(proposal.targetDelta ? { targetDelta: proposal.targetDelta } : {}),
    targetOutcomes: proposal.targetOutcomes,
    killList: proposal.killList
  };
  const riskSignals = new Set<RecommendationRiskSignal>(
    input.assessment.majorChangeReasons.map((reason) => MAJOR_CHANGE_RISK_SIGNALS[reason])
  );
  if (scale === "architecture" || scale === "cross_module") riskSignals.add("boundary-change");
  const uncertaintySignals = new Set<RecommendationUncertaintySignal>(coverageUncertaintySignals(input.snapshot));
  if (scale === "insufficient_evidence") uncertaintySignals.add("missing-evidence");
  if (input.assessment.confidence.unresolvedEvidence.length > 0) uncertaintySignals.add("partial-evidence");
  return [sealDraft({
    category: "refactor_proposal" as const,
    // One affected node is a node subject; anything else has no smaller true common subject than
    // the repository. `subject` is a search key, not an identity field: the fingerprint hashes
    // `subjectSelectorId`, never this.
    subject: input.assessment.affectedNodeIds.length === 1
      ? input.assessment.affectedNodeIds[0]!
      : `repository:${input.repository.repositoryId}`,
    subjectSelectorId: proposalSubjectSelectorId(input.recommendationNamespace, input.assessment.affectedNodeIds),
    payload,
    authoredBy: proposal.authoredBy,
    enforcement: scale === "architecture" ? ("complete" as const) : ("checkpoint" as const),
    confidence: input.assessment.confidence.level,
    explanation: [
      `Agent refactor proposal classified as ${scale}.`,
      `Measured from module statistics snapshot ${input.snapshot.snapshotDigest}.`
    ],
    riskSignals: [...riskSignals].sort(),
    uncertaintySignals: [...uncertaintySignals].sort()
  }, baselineSnapshotEvidenceItem(input).evidenceId)];
}

/**
 * The measured BEFORE state, persisted once per snapshot. RF4 re-measures against it to decide
 * `direction` and `regressed`, so without this item a resolution verdict would have nothing to
 * compare to and could only ever report `unknown`. The snapshot body rides in `extensions`, which
 * the digest deliberately excludes: `selector.id` is the snapshot digest, so the item's identity
 * is already bound to the measurement it carries.
 */
function baselineSnapshotEvidenceItem(input: PlanRefactorRecommendationRunInput): EvidenceItemV2 {
  return sealEvidenceItem({
    schemaVersion: EVIDENCE_ITEM_SCHEMA_VERSION,
    evidenceId: `evidence.module_statistics_snapshot.${digestSuffix(input.snapshot.snapshotDigest)}`,
    kind: "module-statistics-snapshot",
    strength: "observed",
    polarity: "positive",
    origin: "runtime-daemon",
    subject: `repository:${input.repository.repositoryId}`,
    selector: { kind: "snapshot", id: input.snapshot.snapshotDigest },
    summary: `Module statistics baseline for ${input.snapshot.repositorySummary.moduleCount} declared module(s).`,
    coverage: { level: input.snapshot.codeFacts.coverage, scope: "module-statistics-snapshot" },
    supports: ["recommendation"],
    provenance: {
      producer: "recommendation-engine",
      command: "archctx refactor record",
      inputDigest: input.snapshot.snapshotDigest
    },
    // Bound to the measurement, not to the clock: re-recording the same snapshot must produce the
    // same evidence item instead of an update operation that changes nothing but a timestamp.
    createdAt: input.snapshot.createdAt,
    digest: "",
    extensions: { moduleStatisticsSnapshot: input.snapshot as unknown as Json }
  });
}

/**
 * Links the baseline snapshot item to one recommendation. The binding is derived from the same
 * input as the item it binds, so it carries that item's `provenance.inputDigest` (the snapshot
 * digest) — a `sha256:` digest per the published evidence-binding schema, never the evidence id.
 */
function baselineEvidenceBinding(evidence: EvidenceItemV2, recommendationId: string, now: string): EvidenceBindingV1 {
  const evidenceId = evidence.evidenceId;
  return {
    schemaVersion: EVIDENCE_BINDING_SCHEMA_VERSION,
    bindingId: `binding.${digestSuffix(digestJson({ evidenceId, recommendationId } as unknown as Json))}`,
    evidenceId,
    target: { kind: "recommendation", id: recommendationId },
    bindingReason: "deterministic-check",
    authorityEffect: "context-only",
    createdAt: now,
    provenance: {
      producer: "recommendation-engine",
      command: "archctx refactor record",
      inputDigest: evidence.provenance.inputDigest
    }
  };
}

export function sealEvidenceItem(draft: EvidenceItemV2): EvidenceItemV2 {
  const { digest: _digest, extensions: _extensions, ...hashable } = draft;
  return { ...draft, digest: digestJson(hashable as unknown as Json) };
}

function modelAdoptionEvidenceItems(input: PlanRefactorRecommendationRunInput): EvidenceItemV2[] {
  if (!input.proposal || input.assessment.scale !== "model_adoption_required") return [];
  const subject = proposalSubjectSelectorId(input.recommendationNamespace, input.assessment.affectedNodeIds);
  return [sealEvidenceItem({
    schemaVersion: EVIDENCE_ITEM_SCHEMA_VERSION,
    evidenceId: `evidence.refactor_model_adoption.${digestSuffix(input.assessment.assessmentDigest)}`,
    kind: "refactor-model-adoption-required",
    strength: "observed",
    polarity: "absence",
    origin: "runtime-daemon",
    subject,
    selector: { kind: "repository", id: input.repository.repositoryId },
    summary: "Refactor proposal requires declared-model adoption before it can be recorded as a recommendation.",
    coverage: { level: input.snapshot.codeFacts.coverage, scope: "module-statistics-snapshot" },
    supports: ["recommendation"],
    provenance: {
      producer: "recommendation-engine",
      command: "archctx refactor record",
      inputDigest: input.assessment.assessmentDigest
    },
    createdAt: input.assessment.createdAt,
    digest: ""
  })];
}

function draftFingerprint(
  draft: Omit<RefactorRecommendationDraft, "fingerprint" | "risk" | "uncertainty" | "score">
): string {
  return recommendationV3Fingerprint({
    category: draft.category,
    subject: draft.subject,
    subjectSelectorId: draft.subjectSelectorId,
    payload: draft.payload,
    evidenceBindingIds: []
  } as Pick<RecommendationV3, "category" | "subject" | "subjectSelectorId" | "practiceId" | "payload" | "evidenceBindingIds">);
}

function proposalSubjectSelectorId(namespace: string, affectedNodeIds: readonly string[]): string {
  const key = refactorRecommendationSubjectKey("refactor_proposal", "", affectedNodeIds);
  return refactorSubjectSelectorId(key.selectorKind, namespace, key.stableKey);
}

function coverageUncertaintySignals(snapshot: ModuleStatisticsSnapshotV1): RecommendationUncertaintySignal[] {
  return snapshot.codeFacts.coverage === "complete" ? [] : ["low-coverage"];
}

/** A human status the current checkout does not back with a decision file: audit only. */
function unbackedHumanDecision(previous: PreviousRecommendationV3): boolean {
  return previous.decisionAuthority === "ledger" && isRefactorDecisionStatus(previous.status);
}

/**
 * The head generation of each fingerprint. Generations of one fingerprint form one chain
 * (`recommendationId` is derived from `fingerprint` and `regressesFrom`), so the head is decided by
 * lineage, never by comparing clocks of different machines or stores: it is the generation no other
 * generation regresses from. Within one generation (one id), a Git decision wins over every ledger
 * record of it; among ledger records the latest `updatedAt` wins, then the later entry. If a gap
 * leaves several unreferenced generations, the deepest chain wins, then the latest `updatedAt`.
 */
function latestRecommendationV3ByFingerprint(
  previous: readonly PreviousRecommendationV3[]
): Map<string, PreviousRecommendationV3> {
  const byFingerprint = new Map<string, Map<string, PreviousRecommendationV3>>();
  for (const recommendation of previous) {
    const generations = byFingerprint.get(recommendation.fingerprint) ?? new Map<string, PreviousRecommendationV3>();
    const current = generations.get(recommendation.recommendationId);
    if (
      !current
      || (current.decisionAuthority === "ledger" && recommendation.decisionAuthority === "git")
      || (current.decisionAuthority === recommendation.decisionAuthority
        && recommendation.updatedAt.localeCompare(current.updatedAt) >= 0)
    ) {
      generations.set(recommendation.recommendationId, recommendation);
    }
    byFingerprint.set(recommendation.fingerprint, generations);
  }
  const latest = new Map<string, PreviousRecommendationV3>();
  for (const [fingerprint, generations] of byFingerprint) {
    const referenced = new Set([...generations.values()].map((generation) => generation.regressesFrom).filter((id): id is string => id !== null));
    const depth = (generation: PreviousRecommendationV3): number => {
      let count = 0;
      const seen = new Set<string>();
      for (let cursor: PreviousRecommendationV3 | undefined = generation; cursor && !seen.has(cursor.recommendationId);) {
        seen.add(cursor.recommendationId);
        count += 1;
        cursor = cursor.regressesFrom === null ? undefined : generations.get(cursor.regressesFrom);
      }
      return count;
    };
    const heads = [...generations.values()]
      .filter((generation) => !referenced.has(generation.recommendationId))
      .sort((left, right) => depth(right) - depth(left)
        || right.updatedAt.localeCompare(left.updatedAt)
        || left.recommendationId.localeCompare(right.recommendationId));
    if (heads[0]) latest.set(fingerprint, heads[0]);
  }
  return latest;
}
