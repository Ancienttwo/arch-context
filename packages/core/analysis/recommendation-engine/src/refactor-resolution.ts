import {
  EVIDENCE_BINDING_SCHEMA_VERSION,
  EVIDENCE_ITEM_SCHEMA_VERSION,
  RECOMMENDATION_V3_SCHEMA_VERSION,
  REFACTOR_RESOLUTION_EVIDENCE_SCHEMA_VERSION,
  digestJson,
  moduleStatisticsSnapshotInvariantIssues,
  refactorResolutionEvidenceDigest,
  refactorResolutionEvidenceInvariantIssues,
  type ArchitectureActorKind,
  type ArchitectureEventV1,
  type ArchitectureRepositoryIdentityV1,
  type ArchitectureWorktreeIdentityV1,
  type EvidenceBindingV1,
  type EvidenceItemV2,
  type EvidenceLifecycleOperationV1,
  type EvidenceStateAtCursorV1,
  type Json,
  type ModuleStatisticsSnapshotV1,
  type RecommendationFeedbackV1,
  type RecommendationRunV1,
  type RecommendationV2,
  type RecommendationV3,
  type RefactorExecutionEvidenceRefV1,
  type RefactorProposalPayloadV1,
  type RefactorResolutionEvidenceV1,
  type StructuralObservationPayloadV1
} from "@archcontext/contracts";
import {
  ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION,
  architectureLedgerPayload,
  evidenceLifecycleValueDigest,
  type ArchitectureLedgerScope,
  type RecommendationLedgerRecordV1
} from "@archcontext/core/architecture-ledger";
import type { ModuleStatisticsTrackedFileV1 } from "@archcontext/core/module-statistics";
import type { NativeModel } from "@archcontext/core/projection-engine";
import {
  evaluateResolution,
  refactorOutcomeVocabularyIssues,
  type SymbolKillListResolutionFactV1
} from "@archcontext/core/refactor-assessment";
import {
  createRecommendationFeedback,
  digestSuffix,
  latestRecommendationsById,
  recommendationLifecycleLedgerPayload,
  refactorRecommendationId,
  sealEvidenceItem,
  transitionRecommendationLifecycle,
  type RecommendationFeedbackAction
} from "./index";

export const REFACTOR_RESOLUTION_EVENT_TYPE = "architecture.refactor.resolution" as const;
export const REFACTOR_RESOLUTION_EVIDENCE_KIND = "refactor-resolution-evidence" as const;
export const MODULE_STATISTICS_SNAPSHOT_EVIDENCE_KIND = "module-statistics-snapshot" as const;
export const DEFAULT_REFACTOR_IMPORT_NODE_READ_LIMIT = 64_000;

export interface RefactorVerifyInputV1 {
  recommendation: RecommendationV3;
  repository: ArchitectureRepositoryIdentityV1;
  worktree: ArchitectureWorktreeIdentityV1;
  beforeSnapshotDigest: string;
  beforeSnapshot?: ModuleStatisticsSnapshotV1;
  beforeSnapshotUnverifiable?: boolean;
  afterSnapshot: ModuleStatisticsSnapshotV1;
  afterModel: NativeModel;
  afterTrackedFiles: readonly ModuleStatisticsTrackedFileV1[];
  afterSymbolKillList?: ReadonlyMap<string, SymbolKillListResolutionFactV1>;
  executionEvidenceRefs?: readonly RefactorExecutionEvidenceRefV1[];
  evidenceState: EvidenceStateAtCursorV1;
  graphDigest: string;
  verifiedAt: string;
}

export interface RefactorVerifyPlanV1 {
  evidence: RefactorResolutionEvidenceV1;
  resolutionItem: EvidenceItemV2;
  afterSnapshotItem: EvidenceItemV2;
  binding: EvidenceBindingV1;
  evidenceOperations: EvidenceLifecycleOperationV1[];
  event: ArchitectureEventV1;
}

export function evidenceLifecycleOperations(
  previous: EvidenceStateAtCursorV1,
  items: readonly EvidenceItemV2[],
  bindings: readonly EvidenceBindingV1[]
): EvidenceLifecycleOperationV1[] {
  const currentItems = new Map(previous.evidenceItems.map((item) => [item.evidenceId, item]));
  const currentBindings = new Map(previous.evidenceBindings.map((binding) => [binding.bindingId, binding]));
  const operations: EvidenceLifecycleOperationV1[] = [];
  for (const item of [...items].sort((left, right) => left.evidenceId.localeCompare(right.evidenceId))) {
    const existing = currentItems.get(item.evidenceId);
    if (!existing) {
      operations.push({ target: "item", action: "create", evidenceId: item.evidenceId, value: item });
      continue;
    }
    const previousDigest = evidenceLifecycleValueDigest(existing);
    if (previousDigest === evidenceLifecycleValueDigest(item)) continue;
    operations.push({ target: "item", action: "update", evidenceId: item.evidenceId, previousDigest, value: item });
  }
  for (const binding of [...bindings].sort((left, right) => left.bindingId.localeCompare(right.bindingId))) {
    const existing = currentBindings.get(binding.bindingId);
    if (!existing) {
      operations.push({ target: "binding", action: "create", bindingId: binding.bindingId, value: binding });
      continue;
    }
    const previousDigest = evidenceLifecycleValueDigest(existing);
    if (previousDigest === evidenceLifecycleValueDigest(binding)) continue;
    operations.push({ target: "binding", action: "update", bindingId: binding.bindingId, previousDigest, value: binding });
  }
  return operations;
}

/**
 * Plans the single event that records one verification.
 * Pure and clock-free by construction.
 */
export function runRefactorVerify(input: RefactorVerifyInputV1): RefactorVerifyPlanV1 {
  const evidence = evaluateResolution({
    recommendation: input.recommendation,
    beforeSnapshotDigest: input.beforeSnapshotDigest,
    ...(input.beforeSnapshot ? { beforeSnapshot: input.beforeSnapshot } : {}),
    ...(input.beforeSnapshotUnverifiable ? { beforeSnapshotUnverifiable: true } : {}),
    afterSnapshot: input.afterSnapshot,
    afterModel: input.afterModel,
    afterTrackedFiles: input.afterTrackedFiles,
    ...(input.afterSymbolKillList ? { afterSymbolKillList: input.afterSymbolKillList } : {}),
    ...(input.executionEvidenceRefs ? { executionEvidenceRefs: input.executionEvidenceRefs } : {}),
    verifiedAt: input.verifiedAt
  });
  const items = resolutionEvidenceItems({
    evidence,
    afterSnapshot: input.afterSnapshot,
    repository: input.repository,
    evidenceState: input.evidenceState
  });
  const evidenceOperations = evidenceLifecycleOperations(
    input.evidenceState,
    [items.resolutionItem, items.afterSnapshotItem],
    [items.binding]
  );
  const inputDigest = digestJson({
    schemaVersion: "archcontext.refactor-resolution-event-input/v1",
    recommendationId: evidence.recommendationId,
    resolutionDigest: evidence.resolutionDigest,
    graphDigest: input.graphDigest
  } as unknown as Json);
  const event: ArchitectureEventV1 = {
    schemaVersion: "archcontext.architecture-event/v1",
    eventId: `architecture_event.refactor_resolution.${digestSuffix(inputDigest)}`,
    eventType: REFACTOR_RESOLUTION_EVENT_TYPE,
    payloadVersion: ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION,
    repository: input.repository,
    worktree: input.worktree,
    baseDigest: input.graphDigest,
    resultingDigest: input.graphDigest,
    headSha: input.worktree.headSha,
    actor: { kind: "daemon", id: "archctxd" },
    source: "refactor_scan",
    timestamp: input.verifiedAt,
    idempotencyKey: `refactor-resolution:${evidence.resolutionDigest}`,
    provenance: {
      producer: "runtime-daemon",
      command: "archctx refactor verify",
      inputDigest
    },
    payload: {
      recommendationRuns: [],
      recommendations: [],
      feedback: [],
      waivers: [],
      operations: [],
      evidenceOperations: evidenceOperations as unknown as Json,
      title: "Refactor resolution verification",
      summary: `Verified ${evidence.recommendationId} at ${evidence.verifiedHeadSha}: ${evidence.disposition}.`
    } as unknown as Json
  };
  return { evidence, ...items, evidenceOperations, event };
}

export function resolutionEvidenceItems(input: {
  evidence: RefactorResolutionEvidenceV1;
  afterSnapshot: ModuleStatisticsSnapshotV1;
  repository: ArchitectureRepositoryIdentityV1;
  evidenceState: EvidenceStateAtCursorV1;
}): { resolutionItem: EvidenceItemV2; afterSnapshotItem: EvidenceItemV2; binding: EvidenceBindingV1 } {
  const resolutionItem = sealEvidenceItem({
    schemaVersion: EVIDENCE_ITEM_SCHEMA_VERSION,
    evidenceId: `evidence.refactor_resolution.${digestSuffix(input.evidence.resolutionDigest)}`,
    kind: REFACTOR_RESOLUTION_EVIDENCE_KIND,
    strength: "verified",
    polarity: "positive",
    origin: "runtime-daemon",
    subject: input.evidence.recommendationId,
    selector: { kind: "repository", id: input.repository.repositoryId },
    summary: `Refactor resolution ${input.evidence.disposition} for ${input.evidence.recommendationId}.`,
    coverage: { level: input.afterSnapshot.codeFacts.coverage, scope: "refactor-resolution-evidence" },
    supports: ["recommendation", "complete"],
    provenance: {
      producer: "runtime-daemon",
      command: "archctx refactor verify",
      inputDigest: input.evidence.resolutionDigest
    },
    createdAt: input.afterSnapshot.createdAt,
    digest: "",
    extensions: { refactorResolution: input.evidence as unknown as Json }
  });
  const afterSnapshotEvidenceId = `evidence.module_statistics_snapshot.${digestSuffix(input.afterSnapshot.snapshotDigest)}`;
  const live = input.evidenceState.evidenceItems.find((item) => item.evidenceId === afterSnapshotEvidenceId);
  const afterSnapshotItem = live ?? sealEvidenceItem({
    schemaVersion: EVIDENCE_ITEM_SCHEMA_VERSION,
    evidenceId: afterSnapshotEvidenceId,
    kind: MODULE_STATISTICS_SNAPSHOT_EVIDENCE_KIND,
    strength: "observed",
    polarity: "positive",
    origin: "runtime-daemon",
    subject: `repository:${input.repository.repositoryId}`,
    selector: { kind: "snapshot", id: input.afterSnapshot.snapshotDigest },
    summary: `Module statistics after-state for ${input.afterSnapshot.repositorySummary.moduleCount} declared module(s).`,
    coverage: { level: input.afterSnapshot.codeFacts.coverage, scope: "module-statistics-snapshot" },
    supports: ["recommendation"],
    provenance: {
      producer: "runtime-daemon",
      command: "archctx refactor verify",
      inputDigest: input.afterSnapshot.snapshotDigest
    },
    createdAt: input.afterSnapshot.createdAt,
    digest: "",
    extensions: { moduleStatisticsSnapshot: input.afterSnapshot as unknown as Json }
  });
  const binding: EvidenceBindingV1 = {
    schemaVersion: EVIDENCE_BINDING_SCHEMA_VERSION,
    bindingId: `binding.${digestSuffix(digestJson({
      evidenceId: resolutionItem.evidenceId,
      recommendationId: input.evidence.recommendationId
    } as unknown as Json))}`,
    evidenceId: resolutionItem.evidenceId,
    target: { kind: "recommendation", id: input.evidence.recommendationId },
    bindingReason: "deterministic-check",
    authorityEffect: "complete-eligible",
    createdAt: input.afterSnapshot.createdAt,
    provenance: {
      producer: "runtime-daemon",
      command: "archctx refactor verify",
      inputDigest: resolutionItem.provenance.inputDigest
    }
  };
  return { resolutionItem, afterSnapshotItem, binding };
}

export function findResolutionEvidence(
  evidenceState: EvidenceStateAtCursorV1,
  resolutionDigest: string
): RefactorResolutionEvidenceV1 | undefined {
  return resolutionEvidenceRecords(evidenceState)
    .find((evidence) => evidence.resolutionDigest === resolutionDigest);
}

export function resolutionEvidenceForRecommendation(
  evidenceState: EvidenceStateAtCursorV1,
  recommendationId: string
): RefactorResolutionEvidenceV1[] {
  return resolutionEvidenceRecords(evidenceState)
    .filter((evidence) => evidence.recommendationId === recommendationId)
    .sort((left, right) => right.verifiedAt.localeCompare(left.verifiedAt)
      || right.resolutionDigest.localeCompare(left.resolutionDigest));
}

export function baselineSnapshotForRecommendation(
  evidenceState: EvidenceStateAtCursorV1,
  recommendationId: string
): { snapshotDigest: string; snapshot?: ModuleStatisticsSnapshotV1; unverifiable?: true } | undefined {
  const boundEvidenceIds = new Set(
    evidenceState.evidenceBindings
      .filter((binding) => binding.target.kind === "recommendation" && binding.target.id === recommendationId)
      .map((binding) => binding.evidenceId)
  );
  const items = evidenceState.evidenceItems
    .filter((candidate) => boundEvidenceIds.has(candidate.evidenceId) && candidate.kind === MODULE_STATISTICS_SNAPSHOT_EVIDENCE_KIND)
    .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
  for (const item of items) {
    const snapshot = snapshotBody(item);
    if (!snapshot || snapshot.snapshotDigest !== item.selector.id) continue;
    if (moduleStatisticsSnapshotInvariantIssues(snapshot).length > 0) {
      return { snapshotDigest: item.selector.id, unverifiable: true };
    }
    return { snapshotDigest: snapshot.snapshotDigest, snapshot };
  }
  return undefined;
}

export function baselineImportNodeLimit(
  snapshot: ModuleStatisticsSnapshotV1 | undefined,
  defaultLimit = DEFAULT_REFACTOR_IMPORT_NODE_READ_LIMIT
): number | undefined {
  if (snapshot === undefined || snapshot.codeFacts.importNodeCount === undefined) return undefined;
  const { edgeLimit } = snapshot.codeFacts;
  return edgeLimit === null || edgeLimit === defaultLimit ? undefined : edgeLimit;
}

export function refactorVerifyIngressIssues(recommendation: RecommendationV3): string[] {
  if (recommendation.category === "practice") {
    return [`recommendation ${recommendation.recommendationId} is a practice recommendation and carries no refactor outcome`];
  }
  const payload = recommendation.payload as { targetOutcomes?: unknown; derivedOutcomes?: unknown };
  const outcomes = recommendation.category === "refactor_proposal" ? payload.targetOutcomes : payload.derivedOutcomes;
  if (!Array.isArray(outcomes)) return [`recommendation ${recommendation.recommendationId} carries no outcome array`];
  return refactorOutcomeVocabularyIssues(outcomes, "recommendation.payload.outcomes");
}

export function recommendationArtifactsFromEvents(events: readonly ArchitectureEventV1[]): {
  recommendationRuns: RecommendationRunV1[];
  recommendations: RecommendationLedgerRecordV1[];
  feedback: RecommendationFeedbackV1[];
} {
  const recommendationRuns: RecommendationRunV1[] = [];
  const recommendations: RecommendationLedgerRecordV1[] = [];
  const feedback: RecommendationFeedbackV1[] = [];
  for (const event of events) {
    const payload = architectureLedgerPayload(event);
    recommendationRuns.push(...(payload.recommendationRuns ?? []) as unknown as RecommendationRunV1[]);
    recommendations.push(...(payload.recommendations ?? []) as unknown as RecommendationLedgerRecordV1[]);
    feedback.push(...(payload.feedback ?? []) as unknown as RecommendationFeedbackV1[]);
  }
  return { recommendationRuns, recommendations, feedback };
}

export function latestRecommendationById<T extends RecommendationV2 | RecommendationV3>(
  recommendations: readonly T[],
  recommendationId: string
): T | undefined {
  return latestRecommendationsById(recommendations.filter((recommendation) => recommendation.recommendationId === recommendationId))[0];
}

export function evidenceItemsFor(items: readonly EvidenceItemV2[], bindings: readonly EvidenceBindingV1[]): EvidenceItemV2[] {
  const evidenceIds = new Set(bindings.map((binding) => binding.evidenceId));
  return items.filter((item) => evidenceIds.has(item.evidenceId)).sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
}

export function recordedBaselineSnapshotDigest(recommendation: RecommendationV3): string {
  return recommendation.category === "refactor_proposal"
    ? (recommendation.payload as RefactorProposalPayloadV1).baselineSnapshotDigest
    : (recommendation.payload as StructuralObservationPayloadV1).baselineSnapshotDigest;
}

export function movedWorktreeIdentityFields(
  captured: { headSha: string; worktreeDigest: string },
  live: { headSha: string; worktreeDigest: string }
): string[] {
  const moved: string[] = [];
  if (captured.headSha !== live.headSha) moved.push("headSha");
  if (captured.worktreeDigest !== live.worktreeDigest) moved.push("worktreeDigest");
  return moved;
}

export function recommendationActorKind(input: {
  actorKind?: ArchitectureActorKind;
  source?: string;
}): ArchitectureActorKind {
  if (input.actorKind) return input.actorKind;
  if (input.source === "mcp") return "mcp";
  if (input.source === "daemon") return "daemon";
  if (input.source === "system") return "system";
  if (input.source === "subagent") return "subagent";
  return "cli";
}

export type PlanRecommendationLifecycleResult =
  | { ok: true; next: RecommendationLedgerRecordV1; feedback: RecommendationFeedbackV1; event: ArchitectureEventV1 }
  | { ok: false; kind: "same-status" }
  | { ok: false; kind: "operation-error"; error: unknown };

export function planRecommendationLifecycleEvent(input: {
  scope: ArchitectureLedgerScope;
  graphDigest: string;
  current: RecommendationLedgerRecordV1;
  command: RecommendationFeedbackAction;
  actor?: string;
  actorKind?: ArchitectureActorKind;
  source?: RecommendationFeedbackV1["actor"]["source"];
  reason?: string;
  agentJobId?: string;
  now: string;
  allowSameStatus?: boolean;
}): PlanRecommendationLifecycleResult {
  const { scope, graphDigest, current, command, now } = input;
  let next: RecommendationLedgerRecordV1;
  try {
    next = transitionRecommendationLifecycle(current, {
      action: command,
      now,
      actor: input.actor ?? "developer",
      reason: input.reason
    });
  } catch (error) {
    return { ok: false, kind: "operation-error", error };
  }
  if (next.status === current.status && !input.allowSameStatus) {
    return { ok: false, kind: "same-status" };
  }
  const feedback = createRecommendationFeedback({
    repository: scope.repository,
    worktree: scope.worktree,
    previous: current,
    next,
    action: command,
    now,
    actorId: input.actor ?? "developer",
    actorKind: recommendationActorKind(input),
    source: input.source ?? "cli",
    reason: (input.reason ?? "").trim(),
    ...(input.agentJobId ? { agentJobId: input.agentJobId } : {})
  });
  const inputDigest = digestJson({
    schemaVersion: "archcontext.recommendation-lifecycle-event-input/v1",
    recommendationId: current.recommendationId,
    runId: current.runId,
    action: command,
    previousStatus: current.status,
    nextStatus: next.status,
    feedbackId: feedback.feedbackId,
    graphDigest
  } as unknown as Json);
  const event: ArchitectureEventV1 = {
    schemaVersion: "archcontext.architecture-event/v1",
    eventId: `architecture_event.recommendation_lifecycle.${digestSuffix(inputDigest)}`,
    eventType: "architecture.recommendation.lifecycle",
    payloadVersion: "archcontext.recommendation-feedback/v1",
    repository: scope.repository,
    worktree: scope.worktree,
    baseDigest: graphDigest,
    resultingDigest: graphDigest,
    headSha: scope.worktree.headSha,
    actor: { kind: feedback.actor.kind, id: feedback.actor.id },
    source: "manual",
    timestamp: now,
    idempotencyKey: `architecture-ledger-recommendation-lifecycle:${feedback.feedbackId}:${current.status}:${next.status}`,
    provenance: {
      producer: "runtime-daemon",
      command: `archctx recommendations ${command}`,
      inputDigest
    },
    payload: {
      ...recommendationLifecycleLedgerPayload({ recommendation: next, feedback }),
      title: `Recommendation ${command}`,
      summary: `Recommendation ${current.recommendationId} transitioned from ${current.status} to ${next.status}.`,
      recommendationLifecycle: {
        schemaVersion: "archcontext.recommendation-lifecycle-transition/v1",
        recommendationId: current.recommendationId,
        runId: current.runId,
        action: command,
        previousStatus: current.status,
        nextStatus: next.status,
        feedbackId: feedback.feedbackId
      }
    } as unknown as Json
  };
  return { ok: true, next, feedback, event };
}

export function evaluateRefactorResolveGate(
  recommendation: RecommendationLedgerRecordV1,
  evidenceDigest: string | undefined,
  evidenceState: EvidenceStateAtCursorV1,
  worktree: { headSha: string; worktreeDigest: string }
): {
  code: "AC_PRECONDITION_FAILED" | "AC_REFACTOR_EVIDENCE_REQUIRED" | "AC_REFACTOR_STALE";
  message: string;
  reasonCode: string;
  details: Record<string, Json>;
} | undefined {
  if (recommendation.schemaVersion !== RECOMMENDATION_V3_SCHEMA_VERSION) {
    return {
      code: "AC_PRECONDITION_FAILED",
      message: `recommendation ${recommendation.recommendationId} is still ${recommendation.schemaVersion}; run archctx ledger migrate --recommendation-v3 --write before resolving`,
      reasonCode: "recommendation-v2-not-migrated",
      details: { recommendationId: recommendation.recommendationId }
    };
  }
  if (recommendation.category === "practice") return undefined;
  if (!evidenceDigest) {
    return {
      code: "AC_REFACTOR_EVIDENCE_REQUIRED",
      message: `recommendations resolve on category ${recommendation.category} requires --evidence-digest`,
      reasonCode: "evidence-digest-missing",
      details: { recommendationId: recommendation.recommendationId }
    };
  }
  const evidence = findResolutionEvidence(evidenceState, evidenceDigest);
  if (!evidence || evidence.recommendationId !== recommendation.recommendationId) {
    return {
      code: "AC_REFACTOR_EVIDENCE_REQUIRED",
      message: `no refactor resolution evidence ${evidenceDigest} is recorded for ${recommendation.recommendationId}; run archctx refactor verify`,
      reasonCode: "evidence-unknown",
      details: { recommendationId: recommendation.recommendationId, evidenceDigest }
    };
  }
  if (evidence.verifiedHeadSha !== worktree.headSha) {
    return {
      code: "AC_REFACTOR_STALE",
      message: `refactor resolution evidence ${evidenceDigest} was verified at ${evidence.verifiedHeadSha}, current HEAD is ${worktree.headSha}; run archctx refactor verify again`,
      reasonCode: "evidence-head-drift",
      details: {
        recommendationId: recommendation.recommendationId,
        evidenceDigest,
        expectedHeadSha: evidence.verifiedHeadSha,
        actualHeadSha: worktree.headSha
      }
    };
  }
  if (evidence.verifiedWorktreeDigest !== worktree.worktreeDigest) {
    return {
      code: "AC_REFACTOR_STALE",
      message: `refactor resolution evidence ${evidenceDigest} was verified over worktree ${evidence.verifiedWorktreeDigest}, current worktree is ${worktree.worktreeDigest}; run archctx refactor verify again`,
      reasonCode: "evidence-worktree-drift",
      details: {
        recommendationId: recommendation.recommendationId,
        evidenceDigest,
        expectedWorktreeDigest: evidence.verifiedWorktreeDigest,
        actualWorktreeDigest: worktree.worktreeDigest
      }
    };
  }
  if (evidence.disposition !== "resolved") {
    return {
      code: "AC_REFACTOR_EVIDENCE_REQUIRED",
      message: `refactor resolution evidence ${evidenceDigest} reports ${evidence.disposition}, not resolved`,
      reasonCode: "evidence-not-resolved",
      details: { recommendationId: recommendation.recommendationId, evidenceDigest, disposition: evidence.disposition }
    };
  }
  return undefined;
}

export function findCurrentGenerationForLedgerAudit(
  record: RecommendationV3,
  recommendations: readonly RecommendationLedgerRecordV1[],
  hasGitDecision: (recommendationId: string) => boolean,
  isLedgerAuditRecord: (recorded: RecommendationLedgerRecordV1) => boolean
): { currentRecommendationId: string; currentRecorded: boolean } {
  let head = record.recommendationId;
  let headIsAudit = true;
  for (;;) {
    const successor = refactorRecommendationId(record.fingerprint, head);
    const recorded = latestRecommendationById(recommendations, successor);
    if (!recorded && !hasGitDecision(successor)) break;
    head = successor;
    headIsAudit = recorded !== undefined && isLedgerAuditRecord(recorded);
  }
  const currentRecommendationId = headIsAudit ? refactorRecommendationId(record.fingerprint, head) : head;
  const currentRecorded = !headIsAudit && latestRecommendationById(recommendations, currentRecommendationId) !== undefined;
  return { currentRecommendationId, currentRecorded };
}

function resolutionEvidenceRecords(evidenceState: EvidenceStateAtCursorV1): RefactorResolutionEvidenceV1[] {
  const records: RefactorResolutionEvidenceV1[] = [];
  for (const item of evidenceState.evidenceItems) {
    if (item.kind !== REFACTOR_RESOLUTION_EVIDENCE_KIND) continue;
    if (item.strength !== "verified" || item.origin !== "runtime-daemon") continue;
    const evidence = validResolutionBody(item);
    if (!evidence) continue;
    if (!completeEligibleBinding(evidenceState, item.evidenceId, evidence.recommendationId)) continue;
    records.push(evidence);
  }
  return records;
}

function validResolutionBody(item: EvidenceItemV2): RefactorResolutionEvidenceV1 | undefined {
  const body = item.extensions?.refactorResolution;
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const evidence = body as unknown as RefactorResolutionEvidenceV1;
  if (evidence.schemaVersion !== REFACTOR_RESOLUTION_EVIDENCE_SCHEMA_VERSION) return undefined;
  if (refactorResolutionEvidenceInvariantIssues(evidence).length > 0) return undefined;
  if (refactorResolutionEvidenceDigest(evidence) !== evidence.resolutionDigest) return undefined;
  return evidence;
}

function completeEligibleBinding(
  evidenceState: EvidenceStateAtCursorV1,
  evidenceId: string,
  recommendationId: string
): boolean {
  return evidenceState.evidenceBindings.some((binding) => binding.evidenceId === evidenceId
    && binding.target.kind === "recommendation"
    && binding.target.id === recommendationId
    && binding.bindingReason === "deterministic-check"
    && binding.authorityEffect === "complete-eligible");
}

function snapshotBody(item: EvidenceItemV2 | undefined): ModuleStatisticsSnapshotV1 | undefined {
  const body = item?.extensions?.moduleStatisticsSnapshot;
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  return body as unknown as ModuleStatisticsSnapshotV1;
}
