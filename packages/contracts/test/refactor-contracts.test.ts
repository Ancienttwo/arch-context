import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { publishedSchemaResolver } from "./published-schemas";
import {
  ERROR_CATALOG,
  type ArchContextErrorCode
} from "../src/schema";
import {
  RECOMMENDATION_CATEGORIES,
  RECOMMENDATION_V3_SCHEMA_VERSION,
  type RecommendationV2,
  type RecommendationV3,
  type RecommendationV3Base,
  type RecommendationV3CategoryPayloadV1,
  type RefactorProposalPayloadV1,
  type StructuralObservationPayloadV1
} from "../src/ledger";
import {
  MODULE_DYNAMIC_INVOCATION_LEVELS,
  MODULE_STATISTICS_SCHEMA_VERSION,
  MODULE_TESTS_COVERAGE_STATUSES,
  REFACTOR_ASSESSMENT_SCHEMA_VERSION,
  REFACTOR_EVIDENCE_ID_LIST_LIMIT,
  REFACTOR_EVIDENCE_SPECIFIER_MAX_LENGTH,
  REFACTOR_EXECUTION_EVIDENCE_KINDS,
  REFACTOR_OBSERVATION_EVIDENCE_LIMIT,
  REFACTOR_KILL_LIST_KINDS,
  REFACTOR_OBSERVATION_KINDS,
  REFACTOR_OUTCOME_DIRECTIONS,
  REFACTOR_OUTCOME_OPERATORS,
  REFACTOR_PROPOSAL_AUTHOR_PAIRS,
  REFACTOR_PROPOSAL_AUTHOR_SOURCES,
  REFACTOR_PROPOSAL_SCHEMA_VERSION,
  REFACTOR_REQUEST_SCHEMA_VERSION,
  REFACTOR_RESOLUTION_DISPOSITIONS,
  REFACTOR_RESOLUTION_EVIDENCE_SCHEMA_VERSION,
  REFACTOR_SCALES,
  REFACTOR_SCALE_REASON_CODES,
  REFACTOR_VERIFICATION_REQUEST_SCHEMA_VERSION,
  architectureTargetDeltaInterventionId,
  architectureTargetDeltaInvariantIssues,
  moduleStatisticsDigest,
  moduleStatisticsInvariantIssues,
  moduleStatisticsSnapshotDigest,
  moduleStatisticsSnapshotInvariantIssues,
  recommendationV3FingerprintInput,
  recommendationV3InvariantIssues,
  refactorVerificationRequestInvariantIssues,
  refactorAssessmentDigest,
  refactorAssessmentInvariantIssues,
  refactorObservationEvidenceIssues,
  refactorPairSampleAllocation,
  sampleRefactorPairEvidence,
  REFACTOR_DECISION_FILE_PATTERN,
  REFACTOR_DECISION_STATUSES,
  REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION,
  refactorRecommendationStatusView,
  isRefactorDecisionStatus,
  parseRefactorDecisionFile,
  refactorDecisionInvariantIssues,
  refactorDecisionPath,
  refactorNamespaceIssues,
  serializeRefactorDecision,
  type RefactorDecisionV1,
  refactorProposalDigest,
  refactorProposalInvariantIssues,
  refactorRequestInvariantIssues,
  refactorResolutionEvidenceDigest,
  refactorResolutionEvidenceInvariantIssues,
  refactorScanInvariantIssues,
  refactorVerifyInvariantIssues,
  type ArchitectureTargetDeltaV1,
  type ModuleStatisticsSnapshotV1,
  type ModuleStatisticsV1,
  type RefactorAssessmentV1,
  type RefactorEvidenceImportEdgeV1,
  type RefactorObservationEvidenceV1,
  type RefactorObservationV1,
  type RefactorProposalV1,
  type RefactorRequestV1,
  type RefactorVerificationRequestV1,
  type RefactorResolutionEvidenceV1,
  type RefactorTargetOutcomeV1
} from "../src/refactor";
import { digestJson, type Json } from "../src/schema";
import { validateJsonSchema } from "../src/validator";
import { ARCHITECTURE_MAJOR_CHANGE_REASON_CODES } from "../src/projection";
import { RECOMMENDATION_STATUSES } from "../src/ledger";

const ZERO_DIGEST = `sha256:${"0".repeat(64)}`;

function digestOf(seed: string): string {
  return digestJson({ seed });
}

function fingerprintDigest(recommendation: RecommendationV3): string {
  return digestJson(recommendationV3FingerprintInput(recommendation) as unknown as Json);
}

function reverseKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => reverseKeys(item)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).reverse();
    return Object.fromEntries(entries.map(([key, entry]) => [key, reverseKeys(entry)])) as T;
  }
  return value;
}

function makeOutcome(overrides: Partial<RefactorTargetOutcomeV1> = {}): RefactorTargetOutcomeV1 {
  return {
    outcomeId: "outcome.cycle-count",
    metric: "cycleCount",
    subjectSelectorId: "selector.node.core",
    nodeId: "component.core",
    operator: "less_than",
    value: 1,
    required: true,
    ...overrides
  };
}

function makeTargetDelta(overrides: Partial<ArchitectureTargetDeltaV1> = {}): ArchitectureTargetDeltaV1 {
  const draft: ArchitectureTargetDeltaV1 = {
    interventionId: "intervention.unbound",
    trigger: ["bidirectional edge between core and local-runtime"],
    thesis: "collapse the duplicated serializer into a single owning module",
    targetState: {
      owners: { "component.core.serializer": "component.core" },
      requiredRelations: ["relation.core-owns-serializer"],
      removedConcepts: ["symbol.legacySerializerBridge"]
    },
    migrationState: {
      active: true,
      compatibilityContracts: [],
      temporaryRelations: []
    },
    completionCriteria: [makeOutcome()],
    falsifiers: ["cycleCount stays above zero after the merge"],
    benefitLedger: {
      benefits: ["single serializer owner"],
      costs: ["one migration window"],
      rollbackPoint: "revert the cutover commit"
    },
    unresolvedTargets: [],
    ...overrides
  };
  return { ...draft, interventionId: architectureTargetDeltaInterventionId(draft) };
}

function makeProposal(overrides: Partial<RefactorProposalV1> = {}): RefactorProposalV1 {
  const draft: RefactorProposalV1 = {
    schemaVersion: REFACTOR_PROPOSAL_SCHEMA_VERSION,
    authoredBy: { kind: "subagent", id: "agent.codex", source: "subagent" },
    intent: "merge the duplicated serializer implementations",
    scopePaths: ["packages/core/serializer", "packages/local-runtime/serializer"],
    targetDelta: makeTargetDelta(),
    targetOutcomes: [makeOutcome()],
    killList: [{ kind: "symbol", selectorId: "symbol.legacySerializerBridge", required: true }],
    proposalDigest: ZERO_DIGEST,
    ...overrides
  };
  return { ...draft, proposalDigest: refactorProposalDigest(draft) };
}

function makeModule(overrides: Partial<ModuleStatisticsV1> = {}): ModuleStatisticsV1 {
  const draft: ModuleStatisticsV1 = {
    nodeId: "component.core",
    nodeDigest: digestOf("node.component.core"),
    parentNodeId: null,
    footprintDeclared: true,
    footprint: {
      fileCount: 12,
      lineCount: 2400,
      sourceFilesDigest: digestOf("files.component.core"),
      includePatterns: ["packages/core/**"],
      excludePatterns: []
    },
    surfaces: {
      declaredEntrypoints: ["packages/core/src/index.ts"],
      observedEntrypoints: [],
      lifecycleOwners: [],
      datastoreSubjects: []
    },
    dependencyGraph: {
      internalEdgeCount: 40,
      inboundModuleEdges: 3,
      outboundModuleEdges: 2,
      fanIn: 3,
      fanOut: 2,
      stronglyConnectedComponentId: null,
      cycleCount: 0,
      instability: null,
      directionViolationCount: null
    },
    tests: { testFileCount: 4, observedTestEdges: 9, callerCoverage: 0.75, coverageStatus: "measured" },
    uncertainty: { unresolvedImports: 1, dynamicInvocation: "none_observed", ambiguousOwnership: false },
    moduleDigest: ZERO_DIGEST,
    ...overrides
  };
  return { ...draft, moduleDigest: moduleStatisticsDigest(draft) };
}

function makeSnapshot(overrides: Partial<ModuleStatisticsSnapshotV1> = {}): ModuleStatisticsSnapshotV1 {
  const draft: ModuleStatisticsSnapshotV1 = {
    schemaVersion: MODULE_STATISTICS_SCHEMA_VERSION,
    repository: { repositoryId: "repo.archcontext", storageRepositoryId: "storage.repo.archcontext" },
    worktree: {
      workspaceId: "workspace.main",
      storageWorkspaceId: "storage.workspace.main",
      branch: "main",
      headSha: "83636c7c1f6a4a0b9d2e5f7081a3b4c6d8e9f012",
      worktreeDigest: digestOf("worktree.main")
    },
    modelDigest: digestOf("model"),
    codeFacts: {
      provider: "codegraph",
      version: "0.9.1",
      binaryDigest: digestOf("codegraph-binary"),
      indexedWorktreeDigest: digestOf("worktree.main"),
      coverage: "complete",
      truncated: false,
      edgeLimit: 20000,
      reasonCodes: []
    },
    modules: [makeModule()],
    moduleDependencies: [],
    repositorySummary: {
      moduleCount: 1,
      undeclaredFootprintNodeCount: 0,
      ownedFileCount: 12,
      unownedFileCount: 3,
      multiplyOwnedFileCount: 0,
      crossModuleEdgeCount: 0,
      crossModuleCycleCount: 0,
      stronglyConnectedComponentCount: 0,
      unresolvedImportCount: 1,
      dynamicInvocationRiskCount: 0
    },
    createdAt: "2026-09-03T03:05:00.000Z",
    snapshotDigest: ZERO_DIGEST,
    ...overrides
  };
  return { ...draft, snapshotDigest: moduleStatisticsSnapshotDigest(draft) };
}

function makeEdge(overrides: Partial<RefactorEvidenceImportEdgeV1> = {}): RefactorEvidenceImportEdgeV1 {
  return {
    fromPath: "packages/core/src/index.ts",
    fromLine: 3,
    toPath: "packages/local-runtime/src/index.ts",
    specifier: "@archcontext/local-runtime",
    fromNodeId: "component.core",
    toNodeId: "component.local-runtime",
    ...overrides
  };
}

const PAIR_METRICS = { backwardEdgeCount: 1, forwardEdgeCount: 1, thinDirectionEdgeCount: 1, totalEdgeCount: 2 };

function makeCycleEvidence(overrides: Partial<Extract<RefactorObservationEvidenceV1, { kind: "cycle" }>> = {}): RefactorObservationEvidenceV1 {
  return {
    kind: "cycle",
    memberNodeIds: ["component.core", "component.local-runtime"],
    directions: [
      { fromNodeId: "component.core", toNodeId: "component.local-runtime", totalCount: 1, sampledCount: 1 },
      { fromNodeId: "component.local-runtime", toNodeId: "component.core", totalCount: 1, sampledCount: 1 }
    ],
    edges: [
      makeEdge(),
      makeEdge({
        fromPath: "packages/local-runtime/src/index.ts",
        fromLine: 7,
        toPath: "packages/core/src/index.ts",
        specifier: "@archcontext/core",
        fromNodeId: "component.local-runtime",
        toNodeId: "component.core"
      })
    ],
    totalCount: 2,
    truncated: false,
    ...overrides
  };
}

function makeResidualObservation(
  evidence: Partial<Extract<RefactorObservationEvidenceV1, { kind: "residual-cycle" }>> = {},
  metrics: Record<string, number | null> = { memberCount: 2, cycleEdgeCount: 2 }
): RefactorObservationV1 {
  const pair = makeCycleEvidence() as Extract<RefactorObservationEvidenceV1, { kind: "cycle" }>;
  return {
    kind: "residual-cycle",
    subjectSelectorId: "cycle:scc.core-runtime",
    affectedNodeIds: ["component.core", "component.local-runtime"],
    signalIds: ["signal.residual-cycle.core-runtime"],
    metrics,
    evidence: {
      kind: "residual-cycle",
      memberNodeIds: ["component.core", "component.local-runtime"],
      edges: pair.edges,
      totalCount: 2,
      truncated: false,
      ...evidence
    },
  };
}

function makeObservation(overrides: Partial<RefactorObservationV1> = {}): RefactorObservationV1 {
  return {
    kind: "cycle",
    subjectSelectorId: "pair:component.core|component.local-runtime",
    affectedNodeIds: ["component.core", "component.local-runtime"],
    signalIds: ["signal.cycle.core-runtime"],
    metrics: PAIR_METRICS,
    evidence: makeCycleEvidence(),
    ...overrides
  };
}

function makeObservationPayload(overrides: Partial<StructuralObservationPayloadV1> = {}): StructuralObservationPayloadV1 {
  return {
    assessmentDigest: makeAssessment().assessmentDigest,
    kind: "cycle",
    affectedNodeIds: ["component.core", "component.local-runtime"],
    baselineSnapshotDigest: makeSnapshot().snapshotDigest,
    derivedOutcomes: [makeOutcome()],
    metrics: PAIR_METRICS,
    signalIds: ["signal.cycle.core-runtime"],
    evidence: makeCycleEvidence(),
    ...overrides
  };
}

function makeAssessment(overrides: Partial<RefactorAssessmentV1> = {}): RefactorAssessmentV1 {
  const draft: RefactorAssessmentV1 = {
    schemaVersion: REFACTOR_ASSESSMENT_SCHEMA_VERSION,
    requestId: "request.refactor.1",
    statisticsSnapshotDigest: makeSnapshot().snapshotDigest,
    modelDigest: digestOf("model"),
    codeFactsDigest: digestOf("code-facts"),
    requestedScope: { kind: "repository" },
    proposalDigest: makeProposal().proposalDigest,
    observations: [makeObservation()],
    scale: "cross_module",
    scaleReasonCodes: ["multi-node-scope"],
    affectedNodeIds: ["component.core", "component.local-runtime"],
    majorChangeReasons: [],
    pressure: { level: "medium", score: 42, signalIds: ["signal.cycle.core-runtime"] },
    confidence: {
      level: "medium",
      callerCoverage: 0.75,
      testsObserved: true,
      rollbackObserved: null,
      unresolvedEvidence: []
    },
    createdAt: "2026-09-03T03:06:00.000Z",
    assessmentDigest: ZERO_DIGEST,
    ...overrides
  };
  return { ...draft, assessmentDigest: refactorAssessmentDigest(draft) };
}

function makeResolutionEvidence(overrides: Partial<RefactorResolutionEvidenceV1> = {}): RefactorResolutionEvidenceV1 {
  const draft: RefactorResolutionEvidenceV1 = {
    schemaVersion: REFACTOR_RESOLUTION_EVIDENCE_SCHEMA_VERSION,
    recommendationId: "recommendation.abc123",
    recommendationDigest: digestOf("recommendation.abc123"),
    beforeSnapshotDigest: digestOf("snapshot.before"),
    afterSnapshotDigest: makeSnapshot().snapshotDigest,
    verifiedHeadSha: "83636c7c1f6a4a0b9d2e5f7081a3b4c6d8e9f012",
    verifiedWorktreeDigest: digestOf("worktree.main"),
    expectedOutcomes: [makeOutcome()],
    observedOutcomes: [{ outcomeId: "outcome.cycle-count", observedValue: 0, satisfied: true, direction: "improved" }],
    residuals: [],
    executionEvidenceRefs: [
      { kind: "merge_receipt", locator: "pr:124", sha256: "a".repeat(64) }
    ],
    disposition: "resolved",
    verifiedAt: "2026-09-03T04:00:00.000Z",
    resolutionDigest: ZERO_DIGEST,
    ...overrides
  };
  return { ...draft, resolutionDigest: refactorResolutionEvidenceDigest(draft) };
}

function makeRefactorProposalPayload(overrides: Partial<RefactorProposalPayloadV1> = {}): RefactorProposalPayloadV1 {
  const proposal = makeProposal();
  return {
    assessmentDigest: makeAssessment().assessmentDigest,
    proposalDigest: proposal.proposalDigest,
    scale: "cross_module",
    affectedNodeIds: ["component.core", "component.local-runtime"],
    majorChangeReasons: [],
    baselineSnapshotDigest: makeSnapshot().snapshotDigest,
    targetDelta: proposal.targetDelta,
    targetOutcomes: proposal.targetOutcomes,
    killList: proposal.killList,
    ...overrides
  };
}

function makeRecommendationV3(
  overrides: Partial<RecommendationV3Base> = {},
  categoryPayload: RecommendationV3CategoryPayloadV1 = {
    category: "refactor_proposal",
    payload: makeRefactorProposalPayload()
  }
): RecommendationV3 {
  const base: RecommendationV3Base = {
    schemaVersion: RECOMMENDATION_V3_SCHEMA_VERSION,
    recommendationId: "recommendation.abc123",
    runId: "run.refactor.1",
    fingerprint: digestOf("fingerprint.abc123"),
    subject: "component.core",
    status: "open",
    confidence: "medium",
    enforcement: "checkpoint",
    risk: "medium",
    uncertainty: "medium",
    evidenceBindingIds: ["binding.1", "binding.2"],
    explanation: ["two serializer implementations own the same paths"],
    authoredBy: { kind: "subagent", id: "agent.codex", source: "subagent" },
    subjectSelectorId: "selector.node.core",
    relations: {},
    createdAt: "2026-09-03T03:07:00.000Z",
    updatedAt: "2026-09-03T03:07:00.000Z"
  };
  return { ...base, ...categoryPayload, ...overrides };
}

describe("refactor contract digest determinism", () => {
  test("every digest is stable across repeated calls and key reordering", () => {
    const proposal = makeProposal();
    const snapshot = makeSnapshot();
    const assessment = makeAssessment();
    const evidence = makeResolutionEvidence();
    const delta = makeTargetDelta();
    const module = makeModule();

    expect(refactorProposalDigest(proposal)).toBe(refactorProposalDigest(reverseKeys(proposal)));
    expect(moduleStatisticsDigest(module)).toBe(moduleStatisticsDigest(reverseKeys(module)));
    expect(moduleStatisticsSnapshotDigest(snapshot)).toBe(moduleStatisticsSnapshotDigest(reverseKeys(snapshot)));
    expect(refactorAssessmentDigest(assessment)).toBe(refactorAssessmentDigest(reverseKeys(assessment)));
    expect(refactorResolutionEvidenceDigest(evidence)).toBe(refactorResolutionEvidenceDigest(reverseKeys(evidence)));
    expect(architectureTargetDeltaInterventionId(delta)).toBe(architectureTargetDeltaInterventionId(reverseKeys(delta)));

    expect(refactorProposalDigest(proposal)).toBe(proposal.proposalDigest);
    expect(moduleStatisticsSnapshotDigest(snapshot)).toBe(snapshot.snapshotDigest);
    expect(refactorAssessmentDigest(assessment)).toBe(assessment.assessmentDigest);
    expect(refactorResolutionEvidenceDigest(evidence)).toBe(evidence.resolutionDigest);
  });

  test("extensions and timestamps are excluded from every digest", () => {
    const proposal = makeProposal();
    const snapshot = makeSnapshot();
    const assessment = makeAssessment();
    const evidence = makeResolutionEvidence();
    const delta = makeTargetDelta();

    expect(refactorProposalDigest({ ...proposal, extensions: { note: "ignored" } })).toBe(proposal.proposalDigest);
    expect(
      moduleStatisticsSnapshotDigest({ ...snapshot, createdAt: "2030-01-01T00:00:00.000Z", extensions: { note: "ignored" } })
    ).toBe(snapshot.snapshotDigest);
    expect(
      refactorAssessmentDigest({ ...assessment, createdAt: "2030-01-01T00:00:00.000Z", extensions: { note: "ignored" } })
    ).toBe(assessment.assessmentDigest);
    expect(
      refactorResolutionEvidenceDigest({ ...evidence, verifiedAt: "2030-01-01T00:00:00.000Z", extensions: { note: "ignored" } })
    ).toBe(evidence.resolutionDigest);
    expect(architectureTargetDeltaInterventionId({ ...delta, extensions: { note: "ignored" } })).toBe(delta.interventionId);
  });

  test("assessmentDigest excludes the per-invocation requestId but binds the measured payload", () => {
    const assessment = makeAssessment();
    expect(refactorAssessmentDigest({ ...assessment, requestId: "request.refactor.999" })).toBe(assessment.assessmentDigest);
    expect(refactorAssessmentDigest({ ...assessment, scale: "architecture" })).not.toBe(assessment.assessmentDigest);
  });

  test("proposalDigest is bound to the authoring actor", () => {
    const proposal = makeProposal();
    const reauthored = { ...proposal, authoredBy: { ...proposal.authoredBy, id: "agent.claude" } };
    expect(refactorProposalDigest(reauthored)).not.toBe(proposal.proposalDigest);
    expect(refactorProposalDigest({ ...proposal, intent: "something else" })).not.toBe(proposal.proposalDigest);
  });

  test("interventionId ignores ArchContext-filled unresolvedTargets", () => {
    const delta = makeTargetDelta();
    const resolvedByArchContext = { ...delta, unresolvedTargets: ["component.unknown"] };
    expect(architectureTargetDeltaInterventionId(resolvedByArchContext)).toBe(delta.interventionId);
    expect(delta.interventionId).toMatch(/^intervention\.[a-f0-9]{16}$/);
    expect(architectureTargetDeltaInterventionId({ ...delta, thesis: "a different thesis" })).not.toBe(delta.interventionId);
  });

  test("proposalDigest ignores ArchContext-filled targetDelta.unresolvedTargets", () => {
    const proposal = makeProposal();
    const afterAssessment = {
      ...proposal,
      targetDelta: { ...proposal.targetDelta!, unresolvedTargets: ["component.unknown"] }
    };
    expect(refactorProposalDigest(afterAssessment)).toBe(proposal.proposalDigest);
  });

  test("proposalDigest moves with every other targetDelta field", () => {
    const proposal = makeProposal();
    const rethought = { ...proposal, targetDelta: { ...proposal.targetDelta!, thesis: "a different thesis" } };
    const refalsified = { ...proposal, targetDelta: { ...proposal.targetDelta!, falsifiers: ["a different falsifier"] } };
    const recriteria = {
      ...proposal,
      targetDelta: { ...proposal.targetDelta!, completionCriteria: [makeOutcome({ value: 2 })] }
    };
    expect(refactorProposalDigest(rethought)).not.toBe(proposal.proposalDigest);
    expect(refactorProposalDigest(refalsified)).not.toBe(proposal.proposalDigest);
    expect(refactorProposalDigest(recriteria)).not.toBe(proposal.proposalDigest);
  });

  test("nested extensions are hashed content; only top-level extensions are excluded", () => {
    const snapshot = makeSnapshot();
    const annotatedModule = { ...snapshot.modules[0]!, extensions: { note: "nested and hashed" } };
    expect(moduleStatisticsSnapshotDigest({ ...snapshot, modules: [annotatedModule] })).not.toBe(snapshot.snapshotDigest);
    // The exclusion is relative to the record being hashed: the same field is
    // top-level, and therefore excluded, when the module is hashed on its own.
    expect(moduleStatisticsDigest(annotatedModule)).toBe(snapshot.modules[0]!.moduleDigest);
  });

  test("module and snapshot digests move with the measured payload", () => {
    const snapshot = makeSnapshot();
    const module = makeModule();
    expect(moduleStatisticsDigest({ ...module, footprint: { ...module.footprint!, lineCount: 2401 } })).not.toBe(module.moduleDigest);
    expect(
      moduleStatisticsSnapshotDigest({
        ...snapshot,
        repositorySummary: { ...snapshot.repositorySummary, unownedFileCount: 4 }
      })
    ).not.toBe(snapshot.snapshotDigest);
  });
});

describe("refactor contract enums", () => {
  test("every closed enum is sorted and unique", () => {
    const enums: Record<string, readonly string[]> = {
      REFACTOR_SCALES,
      REFACTOR_SCALE_REASON_CODES,
      REFACTOR_OBSERVATION_KINDS,
      REFACTOR_RESOLUTION_DISPOSITIONS,
      REFACTOR_OUTCOME_OPERATORS,
      REFACTOR_OUTCOME_DIRECTIONS,
      REFACTOR_KILL_LIST_KINDS,
      REFACTOR_EXECUTION_EVIDENCE_KINDS,
      REFACTOR_PROPOSAL_AUTHOR_SOURCES,
      MODULE_DYNAMIC_INVOCATION_LEVELS,
      MODULE_TESTS_COVERAGE_STATUSES,
      RECOMMENDATION_CATEGORIES
    };
    for (const [name, values] of Object.entries(enums)) {
      expect([...values].sort(), name).toEqual([...values]);
      expect(new Set(values).size, name).toBe(values.length);
    }
  });

  test("schema version constants are frozen", () => {
    expect(REFACTOR_REQUEST_SCHEMA_VERSION).toBe("archcontext.refactor-request/v1");
    expect(REFACTOR_PROPOSAL_SCHEMA_VERSION).toBe("archcontext.refactor-proposal/v1");
    expect(MODULE_STATISTICS_SCHEMA_VERSION).toBe("archcontext.module-statistics/v1");
    expect(REFACTOR_ASSESSMENT_SCHEMA_VERSION).toBe("archcontext.refactor-assessment/v1");
    expect(REFACTOR_RESOLUTION_EVIDENCE_SCHEMA_VERSION).toBe("archcontext.refactor-resolution-evidence/v1");
    expect(RECOMMENDATION_V3_SCHEMA_VERSION).toBe("archcontext.recommendation/v3");
  });

  test("refactor proposal author sources exclude system and daemon", () => {
    expect(REFACTOR_PROPOSAL_AUTHOR_SOURCES).not.toContain("system");
    expect(REFACTOR_PROPOSAL_AUTHOR_SOURCES).not.toContain("daemon");
  });
});

describe("refactor proposal and target delta validators", () => {
  test("an agent-authored proposal is valid", () => {
    expect(refactorProposalInvariantIssues(makeProposal())).toEqual([]);
    expect(architectureTargetDeltaInvariantIssues(makeTargetDelta())).toEqual([]);
    const request: RefactorRequestV1 = {
      schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
      scope: { kind: "paths", paths: ["packages/core/serializer"] },
      proposal: makeProposal()
    };
    expect(refactorRequestInvariantIssues(request)).toEqual([]);
  });

  test("a daemon-authored proposal is rejected", () => {
    const proposal = makeProposal({ authoredBy: { kind: "daemon", id: "archctx-daemon", source: "daemon" } });
    expect(refactorProposalInvariantIssues(proposal)).toContain(
      "proposal.authoredBy.source must not be daemon; refactor proposals are agent or human authored"
    );
  });

  test("a system-authored proposal is rejected", () => {
    const proposal = makeProposal({ authoredBy: { kind: "system", id: "archctx", source: "system" } });
    expect(refactorProposalInvariantIssues(proposal).some((issue) => issue.includes("must not be system"))).toBe(true);
  });

  test("a proposal with a stale digest is rejected", () => {
    const proposal = { ...makeProposal(), proposalDigest: ZERO_DIGEST };
    expect(refactorProposalInvariantIssues(proposal)).toContain("proposal.proposalDigest must bind the authored proposal payload");
  });

  test("absolute scope paths are rejected", () => {
    const proposal = makeProposal({ scopePaths: ["/tmp/packages/core"] });
    expect(refactorProposalInvariantIssues(proposal).some((issue) => issue.includes("repo-relative POSIX"))).toBe(true);
  });

  test("a target delta without falsifiers is rejected", () => {
    const delta = makeTargetDelta({ falsifiers: [] });
    expect(architectureTargetDeltaInvariantIssues(delta)).toContain("targetDelta.falsifiers must state at least one falsifier");
  });

  test("a migration-only relation cannot also be required target state", () => {
    const delta = makeTargetDelta({
      targetState: {
        owners: {},
        requiredRelations: ["relation.temporary-bridge"],
        removedConcepts: []
      },
      migrationState: {
        active: true,
        compatibilityContracts: [],
        temporaryRelations: ["relation.temporary-bridge"]
      }
    });
    const proposal = makeProposal({ targetDelta: delta });
    const request: RefactorRequestV1 = {
      schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
      scope: { kind: "paths", paths: ["packages/core/serializer"] },
      proposal
    };

    expect(architectureTargetDeltaInvariantIssues(delta)).toContain(
      "targetDelta.targetState.requiredRelations must not contain migration-only relation: relation.temporary-bridge"
    );
    expect(refactorProposalInvariantIssues(proposal)).toContain(
      "proposal.targetDelta.targetState.requiredRelations must not contain migration-only relation: relation.temporary-bridge"
    );
    expect(refactorRequestInvariantIssues(request)).toContain(
      "request.proposal.targetDelta.targetState.requiredRelations must not contain migration-only relation: relation.temporary-bridge"
    );
  });

  test("distinct target and temporary relations remain valid", () => {
    const delta = makeTargetDelta({
      targetState: {
        owners: {},
        requiredRelations: ["relation.target-boundary"],
        removedConcepts: []
      },
      migrationState: {
        active: true,
        compatibilityContracts: [],
        temporaryRelations: ["relation.temporary-bridge"]
      }
    });
    const proposal = makeProposal({ targetDelta: delta });
    const request: RefactorRequestV1 = {
      schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
      scope: { kind: "paths", paths: ["packages/core/serializer"] },
      proposal
    };

    expect(architectureTargetDeltaInvariantIssues(delta)).toEqual([]);
    expect(refactorProposalInvariantIssues(proposal)).toEqual([]);
    expect(refactorRequestInvariantIssues(request)).toEqual([]);
  });

  test("a hand-written interventionId is rejected", () => {
    const delta = { ...makeTargetDelta(), interventionId: "intervention.merge-serializers" };
    expect(architectureTargetDeltaInvariantIssues(delta)).toContain(
      "targetDelta.interventionId must be derived from the authored delta"
    );
  });

  test("a daemon actor kind cannot author a proposal even with an allowed source", () => {
    const proposal = makeProposal({ authoredBy: { kind: "daemon", id: "archctx-daemon", source: "subagent" } });
    expect(refactorProposalInvariantIssues(proposal)).toContain(
      "proposal.authoredBy.kind must not be daemon; refactor proposals are agent or human authored"
    );
  });

  test("an actor kind incompatible with its source is rejected", () => {
    const proposal = makeProposal({ authoredBy: { kind: "cli", id: "archctx-cli", source: "mcp" } });
    expect(refactorProposalInvariantIssues(proposal)).toContain(
      "proposal.authoredBy.kind cli is not compatible with source mcp"
    );
  });

  test("the declared kind and source pairs are accepted", () => {
    for (const [kind, sources] of Object.entries(REFACTOR_PROPOSAL_AUTHOR_PAIRS)) {
      for (const source of sources) {
        const proposal = makeProposal({ authoredBy: { kind: kind as "cli", id: `actor.${kind}`, source } });
        expect(refactorProposalInvariantIssues(proposal), `${kind}/${source}`).toEqual([]);
      }
    }
  });

  test("an outcome with a value-free operator carrying a value is rejected", () => {
    const proposal = makeProposal({ targetOutcomes: [makeOutcome({ operator: "absent", value: 3 })] });
    expect(refactorProposalInvariantIssues(proposal).some((issue) => issue.includes("must not carry a value"))).toBe(true);
  });
});

describe("module statistics validators", () => {
  test("a measured snapshot is valid", () => {
    expect(moduleStatisticsInvariantIssues(makeModule())).toEqual([]);
    expect(moduleStatisticsSnapshotInvariantIssues(makeSnapshot())).toEqual([]);
  });

  test("an undeclared footprint must not carry footprint numbers", () => {
    const module = makeModule({ footprintDeclared: false });
    expect(moduleStatisticsInvariantIssues(module)).toContain(
      "module.footprint must be present exactly when footprintDeclared is true"
    );
  });

  test("an import-limit snapshot carries partial coverage and a count above the limit", () => {
    const limited = (codeFacts: Partial<ModuleStatisticsSnapshotV1["codeFacts"]>) => makeSnapshot({
      codeFacts: { ...makeSnapshot().codeFacts, coverage: "partial", edgeLimit: 5000, importNodeCount: 6124, reasonCodes: ["code-facts-import-limit"], ...codeFacts }
    });
    expect(moduleStatisticsSnapshotInvariantIssues(limited({}))).toEqual([]);
    expect(moduleStatisticsSnapshotInvariantIssues(limited({ coverage: "complete" }))).toContain(
      "snapshot.codeFacts.coverage must be partial when the import limit was reached"
    );
    expect(moduleStatisticsSnapshotInvariantIssues(limited({ importNodeCount: 4000 }))).toContain(
      "snapshot.codeFacts.importNodeCount must exceed edgeLimit when the import limit was reached"
    );
    expect(moduleStatisticsSnapshotInvariantIssues(limited({ importNodeCount: -1, reasonCodes: [] , coverage: "complete" }))).toContain(
      "snapshot.codeFacts.importNodeCount must be a non-negative integer"
    );
  });

  test("a request import node limit must be a positive integer", () => {
    const request = (importNodeLimit: number): RefactorRequestV1 => ({
      schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
      scope: { kind: "repository" },
      importNodeLimit
    });
    expect(refactorRequestInvariantIssues(request(100_000))).toEqual([]);
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      expect(refactorRequestInvariantIssues(request(invalid))).toContain("request.importNodeLimit must be a positive integer");
    }
  });

  test("unknown code-facts coverage forbids a dependency graph", () => {
    const draft = makeSnapshot({
      codeFacts: {
        provider: "codegraph",
        version: "0.9.1",
        binaryDigest: digestOf("codegraph-binary"),
        indexedWorktreeDigest: null,
        coverage: "unknown",
        truncated: true,
        edgeLimit: null,
        reasonCodes: ["code-facts-missing"]
      }
    });
    const issues = moduleStatisticsSnapshotInvariantIssues(draft);
    expect(issues).toContain("snapshot.modules[0].dependencyGraph must be null when codeFacts.coverage is unknown");
  });

  test("a stale code-facts index is rejected once coverage is claimed", () => {
    const snapshot = makeSnapshot();
    const stale = {
      ...snapshot,
      codeFacts: { ...snapshot.codeFacts, indexedWorktreeDigest: digestOf("worktree.older-head") }
    };
    expect(moduleStatisticsSnapshotInvariantIssues(stale)).toContain(
      "snapshot.codeFacts.indexedWorktreeDigest must match the measured worktreeDigest"
    );
    const unindexed = { ...snapshot, codeFacts: { ...snapshot.codeFacts, indexedWorktreeDigest: null } };
    expect(moduleStatisticsSnapshotInvariantIssues(unindexed)).toContain(
      "snapshot.codeFacts.indexedWorktreeDigest must be present when coverage is complete"
    );
  });

  test("negative and fractional counts are rejected", () => {
    const negativeEdges = makeModule({
      dependencyGraph: {
        internalEdgeCount: -1,
        inboundModuleEdges: 3,
        outboundModuleEdges: 2,
        fanIn: 3,
        fanOut: 2,
        stronglyConnectedComponentId: null,
        cycleCount: 0,
        instability: null,
        directionViolationCount: null
      }
    });
    expect(moduleStatisticsInvariantIssues(negativeEdges)).toContain(
      "module.dependencyGraph.internalEdgeCount must be a non-negative integer"
    );
    const overCoverage = makeModule({
      tests: { testFileCount: 4, observedTestEdges: 9, callerCoverage: 2, coverageStatus: "measured" }
    });
    expect(moduleStatisticsInvariantIssues(overCoverage)).toContain("module.tests.callerCoverage must be a ratio between 0 and 1");
    const snapshot = makeSnapshot();
    expect(
      moduleStatisticsSnapshotInvariantIssues({
        ...snapshot,
        repositorySummary: { ...snapshot.repositorySummary, unownedFileCount: 1.5 }
      })
    ).toContain("snapshot.repositorySummary.unownedFileCount must be a non-negative integer");
  });

  test("callerCoverage is a boundary ratio independent of coverageStatus, bounded but never coupled", () => {
    // A producer that resolved the inbound call boundary but observed no test evidence is a
    // legal measurement: `coverageStatus: "unknown"` must not force `callerCoverage` to null.
    const unknownWithRatio = makeModule({
      tests: { testFileCount: null, observedTestEdges: null, callerCoverage: 0.4, coverageStatus: "unknown" }
    });
    expect(moduleStatisticsInvariantIssues(unknownWithRatio)).toEqual([]);

    // The ratio bound still applies under every coverageStatus.
    const outOfBounds = makeModule({
      tests: { testFileCount: null, observedTestEdges: null, callerCoverage: 1.5, coverageStatus: "unknown" }
    });
    expect(moduleStatisticsInvariantIssues(outOfBounds)).toContain("module.tests.callerCoverage must be a ratio between 0 and 1");

    // The RF1 producer shape (everything unknown/null) stays legal too.
    const allUnknown = makeModule({
      tests: { testFileCount: null, observedTestEdges: null, callerCoverage: null, coverageStatus: "unknown" }
    });
    expect(moduleStatisticsInvariantIssues(allUnknown)).toEqual([]);
  });

  test("a repositorySummary that disagrees with the measured modules is rejected", () => {
    const snapshot = makeSnapshot();
    const drifted = {
      ...snapshot,
      repositorySummary: { ...snapshot.repositorySummary, moduleCount: 9 }
    };
    expect(moduleStatisticsSnapshotInvariantIssues(drifted)).toContain(
      "snapshot.repositorySummary.moduleCount must equal the module count"
    );
  });
});

describe("refactor assessment validators", () => {
  test("a scored assessment is valid", () => {
    expect(refactorAssessmentInvariantIssues(makeAssessment())).toEqual([]);
  });

  test("a scan without a proposal must not carry a scale", () => {
    const assessment = makeAssessment({ proposalDigest: null });
    expect(refactorAssessmentInvariantIssues(assessment)).toContain(
      "assessment.scale must be null exactly when proposalDigest is null"
    );
  });

  test("an observation-only assessment is valid", () => {
    const assessment = makeAssessment({ proposalDigest: null, scale: null, scaleReasonCodes: [] });
    expect(refactorAssessmentInvariantIssues(assessment)).toEqual([]);
  });

  test("architecture scale requires a major change reason", () => {
    const assessment = makeAssessment({ scale: "architecture", majorChangeReasons: [] });
    expect(refactorAssessmentInvariantIssues(assessment)).toContain(
      "assessment.architecture scale requires at least one majorChangeReason"
    );
  });

  test("major change reasons are constrained to the shared vocabulary", () => {
    const assessment = makeAssessment({
      scale: "architecture",
      majorChangeReasons: ["migration-target-state-changed" as never]
    });
    expect(refactorAssessmentInvariantIssues(assessment).some((issue) => issue.includes("unsupported reason"))).toBe(true);
  });

  test("a pressure score outside 0-100 is rejected", () => {
    for (const score of [-5, 101, 42.5]) {
      const assessment = makeAssessment({ pressure: { level: "medium", score, signalIds: ["signal.cycle.core-runtime"] } });
      expect(refactorAssessmentInvariantIssues(assessment), String(score)).toContain(
        "assessment.pressure.score must be an integer between 0 and 100"
      );
    }
    const boundary = makeAssessment({ pressure: { level: "high", score: 100, signalIds: [] } });
    expect(refactorAssessmentInvariantIssues(boundary)).toEqual([]);
  });

  test("an accepted major change reason passes", () => {
    const assessment = makeAssessment({ scale: "architecture", majorChangeReasons: ["ownership-changed"] });
    expect(refactorAssessmentInvariantIssues(assessment)).toEqual([]);
  });
});

describe("observation evidence validators", () => {
  test("a well-formed cycle sample passes, inside an assessment and on its own", () => {
    expect(refactorObservationEvidenceIssues(makeObservation())).toEqual([]);
    expect(refactorAssessmentInvariantIssues(makeAssessment())).toEqual([]);
  });

  test("evidence is required and must describe the observation's own kind", () => {
    const { evidence: _evidence, ...bare } = makeObservation();
    expect(refactorObservationEvidenceIssues(bare as RefactorObservationV1)).toEqual(["observation.evidence is required"]);
    expect(refactorObservationEvidenceIssues(makeObservation({ kind: "direction-violation" }))).toEqual([
      "observation.evidence.kind must equal the observation kind direction-violation"
    ]);
  });

  test("truncated must be honest and the sample stays within the fixed bound", () => {
    expect(refactorObservationEvidenceIssues(makeObservation({ evidence: makeCycleEvidence({ totalCount: 5 }) }))).toContain(
      "observation.evidence.truncated must be true exactly when totalCount exceeds the edges length"
    );
    expect(refactorObservationEvidenceIssues(makeObservation({ evidence: makeCycleEvidence({ totalCount: 1 }) }))).toContain(
      "observation.evidence.totalCount must be an integer no smaller than the edges length"
    );
    const edges = Array.from({ length: REFACTOR_OBSERVATION_EVIDENCE_LIMIT + 1 }, (_, index) => makeEdge({ fromLine: index + 1 }));
    expect(refactorObservationEvidenceIssues(makeObservation({ evidence: makeCycleEvidence({ edges, totalCount: edges.length }) }))).toContain(
      `observation.evidence.edges must hold at most ${REFACTOR_OBSERVATION_EVIDENCE_LIMIT} entries`
    );
  });

  test("entries are sorted, unique, located by repo-relative path and positive line", () => {
    const [first, second] = (makeCycleEvidence() as Extract<RefactorObservationEvidenceV1, { kind: "cycle" }>).edges;
    expect(refactorObservationEvidenceIssues(makeObservation({ evidence: makeCycleEvidence({ edges: [second!, first!] }) }))).toContain(
      "observation.evidence.edges must be sorted and unique"
    );
    const located = refactorObservationEvidenceIssues(makeObservation({
      evidence: makeCycleEvidence({ edges: [makeEdge({ fromPath: "/abs/core.ts", fromLine: 0 })], totalCount: 1 })
    }));
    expect(located).toContain("observation.evidence.edges.fromPath must be a repo-relative POSIX path");
    expect(located).toContain("observation.evidence.edges.fromLine must be null or a positive integer");
    expect(refactorObservationEvidenceIssues(makeObservation({
      evidence: makeCycleEvidence({ edges: [makeEdge({ fromLine: null }), second!] })
    }))).toEqual([]);
  });

  test("a specifier is a one-line bounded reference, never a body", () => {
    for (const specifier of ["", "line one\nline two", "x".repeat(REFACTOR_EVIDENCE_SPECIFIER_MAX_LENGTH + 1)]) {
      const issues = refactorObservationEvidenceIssues(makeObservation({
        evidence: makeCycleEvidence({ edges: [makeEdge({ specifier })], totalCount: 1 })
      }));
      expect(issues).toContain(
        `observation.evidence.edges.specifier must be a single-line specifier of 1-${REFACTOR_EVIDENCE_SPECIFIER_MAX_LENGTH} characters`
      );
    }
  });

  test("pair edges run between the pair's two ends; residual edges stay inside the component", () => {
    const [, back] = (makeCycleEvidence() as Extract<RefactorObservationEvidenceV1, { kind: "cycle" }>).edges;
    const pair = refactorObservationEvidenceIssues(makeObservation({
      evidence: makeCycleEvidence({ edges: [makeEdge({ toNodeId: "component.outside" }), back!] })
    }));
    expect(pair).toContain("observation.evidence.edges must run between the pair's two ends");
    const residual = refactorObservationEvidenceIssues(makeResidualObservation({
      edges: [makeEdge({ toNodeId: "component.outside" })]
    }));
    expect(residual).toContain("observation.evidence.edges must stay inside the component's member nodes");
  });

  test("a pair names its thin direction first and its metrics agree with both directions", () => {
    expect(refactorObservationEvidenceIssues(makeObservation())).toEqual([]);
    const [thin, thick] = (makeCycleEvidence() as Extract<RefactorObservationEvidenceV1, { kind: "cycle" }>).directions;
    expect(refactorObservationEvidenceIssues(makeObservation({ evidence: makeCycleEvidence({ directions: [thick!, thin!] }) })))
      .toContain("observation.evidence.directions must be [thin, thick] by the pair's distinct file edge counts");
    expect(refactorObservationEvidenceIssues(makeObservation({ metrics: { ...PAIR_METRICS, thinDirectionEdgeCount: 2 } })))
      .toContain("observation.evidence requires metrics.thinDirectionEdgeCount = min(forwardEdgeCount, backwardEdgeCount)");
    expect(refactorObservationEvidenceIssues(makeObservation({ affectedNodeIds: ["component.core", "component.other"] })))
      .toContain("observation.evidence.memberNodeIds must equal the observation affectedNodeIds");
  });

  test("a single thin edge survives thirty thick edges in the sample", () => {
    const thinEdge = makeEdge({ fromNodeId: "component.local-runtime", toNodeId: "component.core", fromPath: "packages/local-runtime/src/thin.ts", toPath: "packages/core/src/index.ts", specifier: "@archcontext/core" });
    const thickEdges = Array.from({ length: 30 }, (_, index) => makeEdge({ fromPath: `packages/core/src/f${String(index).padStart(2, "0")}.ts` }));
    const population = {
      kind: "cycle" as const,
      memberNodeIds: ["component.core", "component.local-runtime"],
      directions: [
        { fromNodeId: "component.local-runtime", toNodeId: "component.core", totalCount: 1, sampledCount: 1 },
        { fromNodeId: "component.core", toNodeId: "component.local-runtime", totalCount: 30, sampledCount: 30 }
      ],
      edges: [...thickEdges, thinEdge].sort((left, right) => left.fromPath.localeCompare(right.fromPath)),
      totalCount: 31,
      truncated: false
    };
    const sampled = sampleRefactorPairEvidence(population, REFACTOR_OBSERVATION_EVIDENCE_LIMIT);
    expect(sampled.edges).toHaveLength(REFACTOR_OBSERVATION_EVIDENCE_LIMIT);
    expect(sampled.edges).toContainEqual(thinEdge);
    expect(sampled.directions.map((direction) => direction.sampledCount)).toEqual([1, REFACTOR_OBSERVATION_EVIDENCE_LIMIT - 1]);
    expect(sampled.truncated).toBe(true);
    // A planner cut to two entries still keeps one of each direction.
    expect(sampleRefactorPairEvidence(sampled, 2).edges.map((edge) => edge.fromNodeId).sort()).toEqual(["component.core", "component.local-runtime"]);
    expect(refactorPairSampleAllocation(1, 30, 1)).toEqual({ thin: 1, thick: 0 });
    const observation = makeObservation({
      metrics: { forwardEdgeCount: 30, backwardEdgeCount: 1, thinDirectionEdgeCount: 1, totalEdgeCount: 31 },
      evidence: sampled
    });
    expect(refactorObservationEvidenceIssues(observation)).toEqual([]);
  });

  test("every id list is a bounded prefix of its counted population", () => {
    const ids = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}.${String(index).padStart(3, "0")}`);
    const cycle = (memberCount: number, memberNodeIds: string[]) => refactorObservationEvidenceIssues(makeResidualObservation(
      { memberNodeIds },
      { memberCount, cycleEdgeCount: 2 }
    ));
    const members = [...ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT - 2, "component.a"), "component.core", "component.local-runtime"].sort();
    expect(cycle(REFACTOR_EVIDENCE_ID_LIST_LIMIT, members)).toEqual([]);
    // A truncated member list cannot vouch for edge membership, so it is not checked against it.
    expect(cycle(REFACTOR_EVIDENCE_ID_LIST_LIMIT + 8, ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT, "component.a"))).toEqual([]);
    expect(cycle(REFACTOR_EVIDENCE_ID_LIST_LIMIT + 8, ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT + 8, "component.a"))).toContain(
      `observation.evidence.memberNodeIds must hold min(metrics.memberCount, ${REFACTOR_EVIDENCE_ID_LIST_LIMIT}) entries`
    );
    expect(cycle(3, ["component.core", "component.local-runtime"])).toContain(
      `observation.evidence.memberNodeIds must hold min(metrics.memberCount, ${REFACTOR_EVIDENCE_ID_LIST_LIMIT}) entries`
    );

    const violation = { ...makeEdge(), constraintId: "constraint.a" };
    const direction = (constraintIds: string[], constraintCount: number) => refactorObservationEvidenceIssues(makeObservation({
      kind: "direction-violation",
      metrics: { directionViolationCount: 1 },
      evidence: { kind: "direction-violation", constraintIds, constraintCount, violations: [violation], totalCount: 1, truncated: false }
    }));
    expect(direction(["constraint.a", ...ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT - 1, "constraint.b")], 50)).toEqual([]);
    expect(direction(["constraint.a", ...ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT, "constraint.b")], 50)).toContain(
      `observation.evidence.constraintIds must hold min(constraintCount, ${REFACTOR_EVIDENCE_ID_LIST_LIMIT}) entries`
    );
    expect(direction(["constraint.a"], -1)).toContain("observation.evidence.constraintCount must be a non-negative integer");

    const owners = (candidateOwnerNodeIds: string[], candidateOwnerCount: number) => refactorObservationEvidenceIssues(makeObservation({
      kind: "unowned-paths",
      metrics: { unownedFileCount: 1 },
      evidence: { kind: "unowned-paths", paths: [{ path: "src/gen.ts", candidateOwnerNodeIds, candidateOwnerCount }], totalCount: 1, truncated: false }
    }));
    expect(owners(ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT, "module"), 90)).toEqual([]);
    expect(owners(ids(REFACTOR_EVIDENCE_ID_LIST_LIMIT + 1, "module"), 90)).toContain(
      `observation.evidence.paths.candidateOwnerNodeIds must hold min(paths.candidateOwnerCount, ${REFACTOR_EVIDENCE_ID_LIST_LIMIT}) entries`
    );
    expect(owners(["module.a"], 2)).toContain(
      `observation.evidence.paths.candidateOwnerNodeIds must hold min(paths.candidateOwnerCount, ${REFACTOR_EVIDENCE_ID_LIST_LIMIT}) entries`
    );
  });

  test("an exactly counted population must match its metric", () => {
    const violation = { ...makeEdge(), constraintId: "constraint.core-no-runtime" };
    const direction = (count: number): RefactorObservationV1 => makeObservation({
      kind: "direction-violation",
      metrics: { directionViolationCount: count },
      evidence: { kind: "direction-violation", constraintIds: ["constraint.core-no-runtime"], constraintCount: 1, violations: [violation], totalCount: 1, truncated: false }
    });
    expect(refactorObservationEvidenceIssues(direction(1))).toEqual([]);
    expect(refactorObservationEvidenceIssues(direction(2))).toContain("observation.evidence.totalCount must equal metrics.directionViolationCount");

    const unowned = (count: number): RefactorObservationV1 => makeObservation({
      kind: "unowned-paths",
      metrics: { unownedFileCount: count },
      evidence: { kind: "unowned-paths", paths: [{ path: "src/gen.ts", candidateOwnerNodeIds: [], candidateOwnerCount: 0 }], totalCount: 1, truncated: false }
    });
    expect(refactorObservationEvidenceIssues(unowned(1))).toEqual([]);
    expect(refactorObservationEvidenceIssues(unowned(3))).toContain("observation.evidence.totalCount must equal metrics.unownedFileCount");
  });

  test("a recorded structural payload carries metrics, signals and evidence under the same rules", () => {
    const valid = makeRecommendationV3({}, { category: "structural_observation", payload: makeObservationPayload() });
    const validIssues = recommendationV3InvariantIssues({
      ...valid,
      authoredBy: { kind: "daemon", id: "archctxd", source: "daemon" },
      enforcement: "advisory"
    } as RecommendationV3);
    expect(validIssues).toEqual([]);

    const { evidence: _evidence, metrics: _metrics, signalIds: _signalIds, ...legacy } = makeObservationPayload();
    const missing = makeRecommendationV3({}, { category: "structural_observation", payload: legacy as StructuralObservationPayloadV1 });
    expect(recommendationV3InvariantIssues(missing)).toContain(
      "recommendation.payload does not match category structural_observation; missing evidence, metrics, signalIds"
    );
  });
});

describe("resolution evidence validators", () => {
  test("a resolved verification is valid", () => {
    expect(refactorResolutionEvidenceInvariantIssues(makeResolutionEvidence())).toEqual([]);
  });

  test("an unmet required outcome cannot be resolved", () => {
    const evidence = makeResolutionEvidence({
      observedOutcomes: [{ outcomeId: "outcome.cycle-count", observedValue: 2, satisfied: false, direction: "unchanged" }]
    });
    expect(refactorResolutionEvidenceInvariantIssues(evidence)).toContain(
      "resolutionEvidence.disposition must be not_improved when no required outcome is satisfied"
    );
  });

  test("a regressed outcome forces the regressed disposition", () => {
    const evidence = makeResolutionEvidence({
      observedOutcomes: [{ outcomeId: "outcome.cycle-count", observedValue: 4, satisfied: false, direction: "regressed" }]
    });
    expect(refactorResolutionEvidenceInvariantIssues(evidence)).toContain(
      "resolutionEvidence.disposition must be regressed when any observed outcome regressed"
    );
  });

  test("a self-reported satisfied flag that contradicts the measurement is rejected", () => {
    const evidence = makeResolutionEvidence({
      observedOutcomes: [{ outcomeId: "outcome.cycle-count", observedValue: 99, satisfied: true, direction: "improved" }]
    });
    const issues = refactorResolutionEvidenceInvariantIssues(evidence);
    expect(issues).toContain(
      "resolutionEvidence.observedOutcomes outcome.cycle-count claims satisfied=true but cycleCount less_than 1 against 99 is false"
    );
    expect(issues).toContain("resolutionEvidence.disposition must be not_improved when no required outcome is satisfied");
    expect(refactorVerifyInvariantIssues(makeSnapshot(), evidence).length).toBeGreaterThan(0);
  });

  test("an expected outcome without an observation is rejected", () => {
    const evidence = makeResolutionEvidence({ observedOutcomes: [] });
    expect(refactorResolutionEvidenceInvariantIssues(evidence)).toContain(
      "resolutionEvidence.observedOutcomes is missing outcome outcome.cycle-count"
    );
  });

  test("execution evidence references carry a bare sha256 locator hash", () => {
    const evidence = makeResolutionEvidence({
      executionEvidenceRefs: [{ kind: "task_contract", locator: "tasks/contracts/x.md", sha256: "not-a-digest" }]
    });
    expect(refactorResolutionEvidenceInvariantIssues(evidence).some((issue) => issue.includes("bare SHA-256"))).toBe(true);
  });
});

describe("recommendation v3 contract", () => {
  test("v3 is a strict superset of v2", () => {
    const recommendation = makeRecommendationV3();
    const { schemaVersion: _schemaVersion, ...v3Fields } = recommendation;
    const asV2Shape: Omit<RecommendationV2, "schemaVersion"> = v3Fields;
    expect(asV2Shape.status).toBe("open");
    const missingFromV3: Exclude<keyof RecommendationV2, keyof RecommendationV3>[] = [];
    expect(missingFromV3).toEqual([]);
  });

  test("a refactor proposal recommendation is valid", () => {
    expect(recommendationV3InvariantIssues(makeRecommendationV3())).toEqual([]);
  });

  test("a daemon-authored refactor proposal is rejected", () => {
    const recommendation = makeRecommendationV3({
      authoredBy: { kind: "daemon", id: "archctx-daemon", source: "daemon" }
    });
    expect(recommendationV3InvariantIssues(recommendation)).toContain(
      "recommendation.refactor_proposal must not be authored by daemon"
    );
  });

  test("architecture scale requires complete enforcement", () => {
    const recommendation = makeRecommendationV3(
      {},
      { category: "refactor_proposal", payload: makeRefactorProposalPayload({ scale: "architecture" }) }
    );
    expect(recommendationV3InvariantIssues(recommendation)).toContain(
      "recommendation.refactor_proposal with scale architecture requires complete enforcement"
    );
  });

  test("a structural observation must be daemon authored and advisory", () => {
    const recommendation = makeRecommendationV3(
      { enforcement: "checkpoint", authoredBy: { kind: "subagent", id: "agent.codex", source: "subagent" } },
      {
        category: "structural_observation",
        payload: makeObservationPayload({ affectedNodeIds: ["component.core"] })
      }
    );
    const issues = recommendationV3InvariantIssues(recommendation);
    expect(issues).toContain("recommendation.structural_observation must be authored by the daemon");
    expect(issues).toContain("recommendation.structural_observation enforcement must be advisory");
  });

  test("a mismatched category and payload returns issues without throwing", () => {
    const mismatched = {
      ...makeRecommendationV3(),
      payload: { practiceId: "practice.boundary", baselineDigest: null }
    } as unknown as RecommendationV3;
    const issues = recommendationV3InvariantIssues(mismatched);
    expect(issues.some((issue) => issue.startsWith("recommendation.payload does not match category refactor_proposal"))).toBe(true);
  });

  test("a null or primitive payload returns issues without throwing", () => {
    for (const payload of [null, 42, "payload", [] as unknown]) {
      const broken = { ...makeRecommendationV3(), payload } as unknown as RecommendationV3;
      expect(() => recommendationV3InvariantIssues(broken)).not.toThrow();
      expect(recommendationV3InvariantIssues(broken), String(payload)).toContain(
        "recommendation.payload must be an object for category refactor_proposal"
      );
    }
  });

  test("a wrong schemaVersion and a malformed fingerprint are rejected", () => {
    const wrongVersion = { ...makeRecommendationV3(), schemaVersion: "archcontext.recommendation/v2" } as unknown as RecommendationV3;
    expect(recommendationV3InvariantIssues(wrongVersion)).toContain("recommendation.schemaVersion is invalid");
    const malformed = makeRecommendationV3({ fingerprint: "not-a-digest" });
    expect(recommendationV3InvariantIssues(malformed)).toContain("recommendation.fingerprint must be a sha256:<64-hex> digest");
  });

  test("a daemon actor kind cannot author a refactor proposal recommendation", () => {
    const recommendation = makeRecommendationV3({
      authoredBy: { kind: "daemon", id: "archctx-daemon", source: "subagent" }
    });
    expect(recommendationV3InvariantIssues(recommendation)).toContain(
      "recommendation.authoredBy.kind must not be daemon; refactor proposals are agent or human authored"
    );
  });

  test("a practice recommendation without a practiceId is rejected", () => {
    const recommendation = makeRecommendationV3(
      { enforcement: "advisory", authoredBy: { kind: "daemon", id: "archctx-daemon", source: "daemon" } },
      { category: "practice", payload: { practiceId: "practice.boundary", baselineDigest: null } }
    );
    expect(recommendationV3InvariantIssues(recommendation)).toContain(
      "recommendation.practiceId is required for practice recommendations"
    );
  });
});

describe("recommendationV3FingerprintInput", () => {
  test("a refactor proposal fingerprint input is the sorted stable subset", () => {
    const recommendation = makeRecommendationV3();
    const input = recommendationV3FingerprintInput(recommendation);
    expect(input.category).toBe("refactor_proposal");
    expect(input.subjectSelectorId).toBe("selector.node.core");
    expect(input.practiceId).toBeNull();
    expect(Object.keys(input.payload).sort()).toEqual(["affectedNodeIds", "majorChangeReasons", "proposalDigest", "scale"]);
  });

  test("re-detection at a new baseline dedups to the same fingerprint input", () => {
    const recommendation = makeRecommendationV3();
    const rescanned = makeRecommendationV3(
      {},
      {
        category: "refactor_proposal",
        payload: makeRefactorProposalPayload({
          assessmentDigest: digestOf("assessment.rerun"),
          baselineSnapshotDigest: digestOf("snapshot.newer-head")
        })
      }
    );
    expect(fingerprintDigest(rescanned)).toBe(fingerprintDigest(recommendation));
  });

  test("a different proposal changes the fingerprint input", () => {
    const recommendation = makeRecommendationV3();
    const other = makeRecommendationV3(
      {},
      { category: "refactor_proposal", payload: makeRefactorProposalPayload({ proposalDigest: digestOf("proposal.other") }) }
    );
    expect(fingerprintDigest(other)).not.toBe(fingerprintDigest(recommendation));
  });

  test("structural observation and practice inputs drop per-run digests", () => {
    const observation = recommendationV3FingerprintInput({
      category: "structural_observation",
      subjectSelectorId: "selector.node.core",
      payload: makeObservationPayload({
        assessmentDigest: digestOf("assessment.1"),
        affectedNodeIds: ["component.local-runtime", "component.core"],
        baselineSnapshotDigest: digestOf("snapshot.1")
      })
    });
    // Metrics, signals and evidence ride in the payload but never in the identity.
    expect(observation.payload).toEqual({ kind: "cycle", affectedNodeIds: ["component.core", "component.local-runtime"] });

    const practice = recommendationV3FingerprintInput({
      category: "practice",
      subjectSelectorId: "selector.repository",
      practiceId: "practice.boundary",
      payload: { practiceId: "practice.boundary", baselineDigest: null }
    });
    expect(practice.practiceId).toBe("practice.boundary");
    expect(practice.payload).toEqual({ baselineDigest: null });
  });
});

describe("cross-entity validators", () => {
  test("a coherent scan passes", () => {
    const snapshot = makeSnapshot();
    const proposal = makeProposal();
    const assessment = makeAssessment({
      statisticsSnapshotDigest: snapshot.snapshotDigest,
      proposalDigest: proposal.proposalDigest
    });
    expect(refactorScanInvariantIssues({ snapshot, assessment, proposal })).toEqual([]);
  });

  test("an assessment bound to a different snapshot is rejected", () => {
    const snapshot = makeSnapshot();
    const assessment = makeAssessment({ statisticsSnapshotDigest: digestOf("snapshot.other") });
    expect(refactorScanInvariantIssues({ snapshot, assessment, proposal: makeProposal() })).toContain(
      "assessment.statisticsSnapshotDigest must reference the measured snapshot"
    );
  });

  test("unresolved targets force insufficient_evidence", () => {
    const snapshot = makeSnapshot();
    const proposal = makeProposal({ targetDelta: makeTargetDelta({ unresolvedTargets: ["component.unknown"] }) });
    const assessment = makeAssessment({
      statisticsSnapshotDigest: snapshot.snapshotDigest,
      proposalDigest: proposal.proposalDigest
    });
    const issues = refactorScanInvariantIssues({ snapshot, assessment, proposal });
    expect(issues).toContain("assessment.scale must be insufficient_evidence while targetDelta.unresolvedTargets is non-empty");
    expect(issues).toContain("assessment.scaleReasonCodes must include target-unresolved while targets stay unresolved");
  });

  test("a coherent verification passes", () => {
    const snapshot = makeSnapshot();
    expect(refactorVerifyInvariantIssues(snapshot, makeResolutionEvidence())).toEqual([]);
  });

  test("a stale after-snapshot index cannot resolve", () => {
    const snapshot = makeSnapshot();
    const draft = { ...snapshot, codeFacts: { ...snapshot.codeFacts, indexedWorktreeDigest: digestOf("worktree.older-head") } };
    const stale = { ...draft, snapshotDigest: moduleStatisticsSnapshotDigest(draft) };
    const evidence = makeResolutionEvidence({ afterSnapshotDigest: stale.snapshotDigest });
    expect(refactorVerifyInvariantIssues(stale, evidence)).toContain(
      "resolutionEvidence.disposition must not be resolved while the after-snapshot index does not cover the verified worktree"
    );
  });

  test("incomplete after-snapshot coverage cannot resolve", () => {
    const snapshot = makeSnapshot({
      codeFacts: {
        provider: "codegraph",
        version: "0.9.1",
        binaryDigest: digestOf("codegraph-binary"),
        indexedWorktreeDigest: digestOf("worktree.main"),
        coverage: "partial",
        truncated: true,
        edgeLimit: 20000,
        reasonCodes: ["code-facts-truncated"]
      }
    });
    const evidence = makeResolutionEvidence({ afterSnapshotDigest: snapshot.snapshotDigest });
    expect(refactorVerifyInvariantIssues(snapshot, evidence)).toContain(
      "resolutionEvidence.disposition must not be resolved while after-snapshot coverage is incomplete"
    );
  });
});

describe("refactor verification request", () => {
  function makeVerificationRequest(
    overrides: Partial<RefactorVerificationRequestV1> = {}
  ): RefactorVerificationRequestV1 {
    return {
      schemaVersion: REFACTOR_VERIFICATION_REQUEST_SCHEMA_VERSION,
      recommendationId: "recommendation.rf5b",
      ...overrides
    };
  }

  test("the minimal request names only its subject and round-trips through JSON", () => {
    const request = makeVerificationRequest();
    expect(refactorVerificationRequestInvariantIssues(request)).toEqual([]);
    expect(JSON.parse(JSON.stringify(request))).toEqual(request);
    expect(Object.keys(request).sort()).toEqual(["recommendationId", "schemaVersion"]);
  });

  test("a fully populated request carries both claims and its execution evidence", () => {
    const request = makeVerificationRequest({
      expectedHeadSha: "a".repeat(40),
      expectedWorktreeDigest: `sha256:${"b".repeat(64)}`,
      executionEvidenceRefs: [
        { kind: "merge_receipt", locator: "tasks/receipts/rf5b.json", sha256: "c".repeat(64) }
      ]
    });
    expect(refactorVerificationRequestInvariantIssues(request)).toEqual([]);
    expect(JSON.parse(JSON.stringify(request))).toEqual(request);
  });

  test("every declared evidence kind is accepted", () => {
    for (const kind of REFACTOR_EXECUTION_EVIDENCE_KINDS) {
      const request = makeVerificationRequest({
        executionEvidenceRefs: [{ kind, locator: `tasks/${kind}.json`, sha256: "d".repeat(64) }]
      });
      expect(refactorVerificationRequestInvariantIssues(request), kind).toEqual([]);
    }
  });

  test("a foreign schema version is refused", () => {
    const request = makeVerificationRequest({ schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION as never });
    expect(refactorVerificationRequestInvariantIssues(request)).toEqual(["request.schemaVersion is invalid"]);
  });

  test("an empty or missing recommendation id names no subject", () => {
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ recommendationId: "   " })))
      .toEqual(["request.recommendationId must be a non-empty string"]);
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ recommendationId: undefined as never })))
      .toEqual(["request.recommendationId must be a non-empty string"]);
  });

  test("an import node limit is a positive integer", () => {
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ importNodeLimit: 100000 }))).toEqual([]);
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ importNodeLimit: invalid })), String(invalid))
        .toEqual(["request.importNodeLimit must be a positive integer"]);
    }
  });

  test("a claim about HEAD or the worktree must be shaped like the identity it will be compared to", () => {
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ expectedHeadSha: "HEAD" })))
      .toEqual(["request.expectedHeadSha must be a 40-hex Git commit sha"]);
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ expectedWorktreeDigest: "b".repeat(64) })))
      .toEqual(["request.expectedWorktreeDigest must be a sha256:<64-hex> digest"]);
  });

  test("an execution evidence ref is refused for an unknown kind, an empty locator, or a prefixed digest", () => {
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [{ kind: "code_review" as never, locator: "x", sha256: "e".repeat(64) }]
    }))).toEqual([`request.executionEvidenceRefs[0].kind must be one of ${REFACTOR_EXECUTION_EVIDENCE_KINDS.join(", ")}`]);
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [{ kind: "task_contract", locator: "  ", sha256: "e".repeat(64) }]
    }))).toEqual(["request.executionEvidenceRefs[0].locator must be a non-empty string"]);
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [{ kind: "task_contract", locator: "x", sha256: `sha256:${"e".repeat(64)}` }]
    }))).toEqual(["request.executionEvidenceRefs[0].sha256 must be a bare SHA-256 hex digest"]);
  });

  test("a key the ledger never persists is named rather than dropped", () => {
    const issues = refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [
        { kind: "task_contract", locator: "x", sha256: "e".repeat(64), rawDiff: "--- a/secrets.ts" } as never
      ]
    }));
    expect(issues).toEqual(["request.executionEvidenceRefs[0] has unsupported key(s): rawDiff"]);
  });

  test("a locator that is a body rather than a reference is refused, and real references are not", () => {
    const rule = "must be a bounded reference: 1-256 characters from [A-Za-z0-9._~:/?#@!$&'()*+,;=%-], no whitespace or control characters";
    // A raw diff parked in the locator would be persisted under an envelope that promises
    // `privacy.rawDiffPersisted: false`, and every digest would still agree.
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [
        { kind: "task_contract", locator: "--- a/secrets.ts\n+++ b/secrets.ts\n+const key = 'AKIA';", sha256: "e".repeat(64) }
      ]
    }))).toEqual([`request.executionEvidenceRefs[0].locator ${rule}`]);
    // 256 is the ceiling, so 257 is the first length that is refused.
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [{ kind: "task_contract", locator: "a".repeat(257), sha256: "e".repeat(64) }]
    }))).toEqual([`request.executionEvidenceRefs[0].locator ${rule}`]);
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [{ kind: "task_contract", locator: "a".repeat(256), sha256: "e".repeat(64) }]
    }))).toEqual([]);
    // A space is the shape a body has and a reference does not.
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [{ kind: "task_contract", locator: "tasks/a b.json", sha256: "e".repeat(64) }]
    }))).toEqual([`request.executionEvidenceRefs[0].locator ${rule}`]);
    // The two shapes a locator actually takes both pass unchanged.
    for (const locator of [
      "tasks/receipts/20260903-1546-rf5b-cli-verify-0-5-1.json",
      "https://github.com/Ancienttwo/arch-context/pull/124#issuecomment-1"
    ]) {
      expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
        executionEvidenceRefs: [{ kind: "merge_receipt", locator, sha256: "e".repeat(64) }]
      })), locator).toEqual([]);
    }
    // The ref index is named, so a caller with several refs knows which one lost.
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({
      executionEvidenceRefs: [
        { kind: "merge_receipt", locator: "tasks/receipts/ok.json", sha256: "e".repeat(64) },
        { kind: "task_contract", locator: "has a space", sha256: "f".repeat(64) }
      ]
    }))).toEqual([`request.executionEvidenceRefs[1].locator ${rule}`]);
  });

  test("an unknown top-level key is named rather than silently dropped", () => {
    // The typo drops the freshness claim rather than failing it: every ingress rebuilds the
    // request from the declared keys, so `expectedWorktreeDigset` simply ceases to exist.
    expect(refactorVerificationRequestInvariantIssues({
      ...makeVerificationRequest(),
      expectedWorktreeDigset: `sha256:${"b".repeat(64)}`
    } as never)).toEqual(["request has unsupported key(s): expectedWorktreeDigset"]);
    expect(refactorVerificationRequestInvariantIssues({
      ...makeVerificationRequest(),
      rawDiff: "--- a/x.ts",
      apiKey: "sk-live"
    } as never)).toEqual(["request has unsupported key(s): apiKey, rawDiff"]);
    expect(refactorVerificationRequestInvariantIssues({
      ...makeVerificationRequest(),
      expectedWorktreeDigset: 1
    } as never, "verifyRequest")).toEqual(["verifyRequest has unsupported key(s): expectedWorktreeDigset"]);
  });

  test("a non-array executionEvidenceRefs is refused before any element is read", () => {
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ executionEvidenceRefs: "nope" as never })))
      .toEqual(["request.executionEvidenceRefs must be an array"]);
  });

  test("the issue prefix follows the caller", () => {
    expect(refactorVerificationRequestInvariantIssues(makeVerificationRequest({ recommendationId: "" }), "verifyRequest"))
      .toEqual(["verifyRequest.recommendationId must be a non-empty string"]);
  });
});

describe("code facts error catalog", () => {
  test("missing required code facts is a typed, retryable error", () => {
    expect(ERROR_CATALOG.AC_CODE_FACTS_UNAVAILABLE).toEqual({
      code: "AC_CODE_FACTS_UNAVAILABLE",
      severity: "error",
      retryable: true,
      action: "rebuild-code-facts"
    });
  });
});

describe("refactor error catalog", () => {
  test("the refactor error codes are catalogued", () => {
    const expected: Record<string, { severity: string; retryable: boolean; action: string }> = {
      AC_MODEL_ADOPTION_REQUIRED: { severity: "error", retryable: false, action: "adopt-architecture-model" },
      AC_REFACTOR_STALE: { severity: "warning", retryable: true, action: "rerun-refactor-scan" },
      AC_REFACTOR_EVIDENCE_REQUIRED: { severity: "error", retryable: false, action: "run-refactor-verify" },
      AC_REFACTOR_PROPOSAL_UNAUTHORED: { severity: "error", retryable: false, action: "attach-authoring-actor" },
      // The run size is a pure function of the measured tree: retrying at the same HEAD cannot pass.
      AC_REFACTOR_RUN_TOO_LARGE: { severity: "error", retryable: false, action: "use-read-only-refactor-scan" }
    };
    for (const [code, shape] of Object.entries(expected)) {
      const row = ERROR_CATALOG[code as ArchContextErrorCode];
      expect(row, code).toBeDefined();
      expect(row.code, code).toBe(code as ArchContextErrorCode);
      expect(row.severity, code).toBe(shape.severity as typeof row.severity);
      expect(row.retryable, code).toBe(shape.retryable);
      expect(row.action, code).toBe(shape.action);
    }
  });
});

/**
 * The published refactor-data JSON schemas (#282). Structural validation of untrusted ingress is
 * the schemas' job; the TypeScript validators keep the cross-field checks a schema cannot state
 * (sorted lists, digests that bind their payload, counts that equal a metric).
 */
describe("refactor JSON schemas", () => {
  const repoRoot = join(import.meta.dir, "../../..");
  const schema = (name: string) => JSON.parse(readFileSync(join(repoRoot, "schemas/runtime", name), "utf8"));
  const recommendationSchema = schema("recommendation-v3.schema.json");
  const payloadSchema = schema("structural-observation-payload.schema.json");
  const scanSchema = schema("runtime-refactor-scan.schema.json");
  const showSchema = schema("runtime-recommendation-show.schema.json");
  const issuesOf = (target: unknown, value: unknown) =>
    validateJsonSchema(target as never, value as Json, { resolveSchema: publishedSchemaResolver() }).issues;
  const structural = (payload: Partial<StructuralObservationPayloadV1> = {}, overrides: Partial<RecommendationV3Base> = {}) =>
    makeRecommendationV3(
      { enforcement: "advisory", authoredBy: { kind: "daemon", id: "archctxd", source: "daemon" }, ...overrides },
      { category: "structural_observation", payload: makeObservationPayload(payload) }
    );
  const evidenceByKind: Record<string, Pick<StructuralObservationPayloadV1, "metrics" | "evidence">> = {
    cycle: { metrics: PAIR_METRICS, evidence: makeCycleEvidence() },
    "residual-cycle": { metrics: { memberCount: 2, cycleEdgeCount: 2 }, evidence: makeResidualObservation().evidence },
    "direction-violation": {
      metrics: { directionViolationCount: 1 },
      evidence: { kind: "direction-violation", constraintIds: ["constraint.core-down"], constraintCount: 1, violations: [{ ...makeEdge(), constraintId: "constraint.core-down" }], totalCount: 1, truncated: false }
    },
    "ownership-ambiguous": {
      metrics: { ownedFileCount: 3 },
      evidence: { kind: "ownership-ambiguous", paths: [{ path: "packages/core/src/a.ts", candidateOwnerNodeIds: ["component.a", "component.b"], candidateOwnerCount: 2 }], totalCount: 1, truncated: false }
    },
    "undeclared-footprint": { metrics: {}, evidence: { kind: "undeclared-footprint", paths: [], totalCount: 0, truncated: false } },
    "unowned-paths": {
      metrics: { unownedFileCount: 1 },
      evidence: { kind: "unowned-paths", paths: [{ path: "scripts/tool.ts", candidateOwnerNodeIds: [], candidateOwnerCount: 0 }], totalCount: 1, truncated: false }
    },
    "evidence-gap": {
      metrics: { unresolvedImportCount: 1, edgeLimit: 5000 },
      evidence: { kind: "evidence-gap", coverage: "partial", reasonCodes: ["code-facts-truncated"], unresolvedImports: [{ fromPath: "src/a.ts", fromLine: null, specifier: "./missing" }], totalCount: 1, truncated: false }
    },
    "low-cohesion-god-file": {
      metrics: { flaggedFileCount: 1 },
      evidence: {
        kind: "low-cohesion-god-file",
        files: [
          {
            path: "packages/core/src/god.ts",
            lineCount: 520,
            topLevelSymbolCount: 10,
            clusterCount: 2,
            clusters: [
              { symbols: ["alpha", "beta"], startLine: 1, endLine: 250, intraClusterEdges: 1, crossClusterEdges: 0 },
              { symbols: ["delta", "gamma"], startLine: 260, endLine: 520, intraClusterEdges: 1, crossClusterEdges: 0 }
            ]
          }
        ],
        totalCount: 1,
        truncated: false
      }
    },
    "entrypoint-bypass": {
      metrics: { entrypointBypassCount: 1 },
      evidence: {
        kind: "entrypoint-bypass",
        declaredEntrypointPaths: ["packages/core/src/index.ts"],
        edges: [makeEdge()],
        totalCount: 1,
        truncated: false
      }
    },
    "unstable-dependency": {
      metrics: { unstableDependencyCount: 1 },
      evidence: {
        kind: "unstable-dependency",
        sourceFanIn: 4,
        sourceInstability: 0.2,
        targets: [{ targetNodeId: "component.leaf", targetInstability: 0.85, delta: 0.65, edgeCount: 2 }],
        totalCount: 1,
        truncated: false
      }
    },
    "co-change-coupling": {
      metrics: { coChangePairCount: 1 },
      evidence: {
        kind: "co-change-coupling",
        memberNodeIds: ["component.a", "component.b"],
        coverageStatus: "complete",
        windowLimit: 200,
        observedCommitCount: 20,
        pairs: [{ pathA: "packages/a/src/index.ts", pathB: "packages/b/src/index.ts", coChangeCount: 5, jaccard: 0.625 }],
        totalCount: 1,
        truncated: false
      }
    }
  };

  test("every recommendation category the validator accepts is schema-valid", () => {
    const practice = makeRecommendationV3(
      { enforcement: "advisory", practiceId: "practice.boundary", authoredBy: { kind: "daemon", id: "archctxd", source: "daemon" } },
      { category: "practice", payload: { practiceId: "practice.boundary", baselineDigest: null } }
    );
    const architecture = makeRecommendationV3({ enforcement: "complete" }, { category: "refactor_proposal", payload: makeRefactorProposalPayload({ scale: "architecture", majorChangeReasons: ["ownership-changed"] }) });
    const published = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/valid/recommendation-v3.json"), "utf8")) as RecommendationV3;
    for (const recommendation of [makeRecommendationV3(), architecture, practice, structural(), published]) {
      expect(recommendationV3InvariantIssues(recommendation)).toEqual([]);
      expect(issuesOf(recommendationSchema, recommendation)).toEqual([]);
    }
  });

  test("every observation kind's evidence is schema-valid on its own and inside a record", () => {
    expect(Object.keys(evidenceByKind).sort()).toEqual([...REFACTOR_OBSERVATION_KINDS]);
    for (const [kind, sample] of Object.entries(evidenceByKind)) {
      const payload = makeObservationPayload({ kind: kind as StructuralObservationPayloadV1["kind"], ...sample });
      const recommendation = structural(payload);
      expect(recommendationV3InvariantIssues(recommendation), kind).toEqual([]);
      expect(issuesOf(payloadSchema, payload), kind).toEqual([]);
      expect(issuesOf(recommendationSchema, recommendation), kind).toEqual([]);
    }
  });

  test("the schema rejects what the validator rejects structurally", () => {
    const rejected: [string, unknown][] = [
      ["daemon-authored proposal", makeRecommendationV3({ authoredBy: { kind: "daemon", id: "archctxd", source: "daemon" } })],
      ["kind and source mismatch", makeRecommendationV3({ authoredBy: { kind: "developer", id: "dev", source: "subagent" } })],
      ["architecture scale without complete enforcement", makeRecommendationV3({}, { category: "refactor_proposal", payload: makeRefactorProposalPayload({ scale: "architecture" }) })],
      ["advisory-only structural observation", structural({}, { enforcement: "checkpoint" })],
      ["subagent-authored structural observation", structural({}, { authoredBy: { kind: "subagent", id: "agent", source: "subagent" } })],
      ["practice without practiceId", makeRecommendationV3({ enforcement: "advisory" }, { category: "practice", payload: { practiceId: "practice.boundary", baselineDigest: null } })],
      ["payload of another category", { ...makeRecommendationV3(), payload: { practiceId: "practice.boundary", baselineDigest: null } }],
      ["evidence of another kind", structural({ evidence: evidenceByKind["unowned-paths"]!.evidence })],
      ["oversized sample", structural({ evidence: { ...makeCycleEvidence(), edges: Array.from({ length: REFACTOR_OBSERVATION_EVIDENCE_LIMIT + 1 }, () => makeEdge()), totalCount: 21, truncated: false } as RefactorObservationEvidenceV1 })],
      ["absolute evidence path", structural({ evidence: makeCycleEvidence({ edges: [makeEdge({ fromPath: "/etc/passwd" })] }) })],
      ["parent-relative evidence path", structural({ evidence: makeCycleEvidence({ edges: [makeEdge({ toPath: "src/../../secret" })] }) })],
      ["multi-line specifier", structural({ evidence: makeCycleEvidence({ edges: [makeEdge({ specifier: "a\nb" })] }) })],
      ["zero line", structural({ evidence: makeCycleEvidence({ edges: [makeEdge({ fromLine: 0 })] }) })],
      ["value on a value-free operator", makeRecommendationV3({}, { category: "refactor_proposal", payload: makeRefactorProposalPayload({ targetOutcomes: [makeOutcome({ operator: "absent", value: 1 })] }) })]
    ];
    for (const [label, value] of rejected) expect(issuesOf(recommendationSchema, value).length, label).toBeGreaterThan(0);
  });

  test("a structural record written before observation evidence existed is not a current record", () => {
    // Records written before #262 lack metrics, signalIds and evidence; `show` returns them as stored.
    const { metrics: _metrics, signalIds: _signalIds, evidence: _evidence, ...legacyPayload } = makeObservationPayload();
    const legacy = { ...structural(), payload: legacyPayload } as unknown as RecommendationV3;
    expect(recommendationV3InvariantIssues(legacy).some((issue) => issue.includes("missing evidence, metrics, signalIds"))).toBe(true);
    expect(issuesOf(recommendationSchema, legacy).length).toBeGreaterThan(0);
    expect(issuesOf(payloadSchema, legacyPayload).length).toBeGreaterThan(0);
  });

  test("closed vocabularies are the contract constants", () => {
    const defs = recommendationSchema.$defs;
    expect(recommendationSchema.properties.category.enum).toEqual([...RECOMMENDATION_CATEGORIES]);
    expect(recommendationSchema.properties.status.enum).toEqual([...RECOMMENDATION_STATUSES]);
    expect(defs.structuralObservationPayload.properties.kind.enum).toEqual([...REFACTOR_OBSERVATION_KINDS]);
    expect(defs.refactorProposalPayload.properties.scale.enum).toEqual([...REFACTOR_SCALES]);
    expect(defs.refactorProposalPayload.properties.majorChangeReasons.items.enum).toEqual([...ARCHITECTURE_MAJOR_CHANGE_REASON_CODES]);
    expect(defs.targetOutcome.properties.operator.enum).toEqual([...REFACTOR_OUTCOME_OPERATORS]);
    expect(defs.killListEntry.properties.kind.enum).toEqual([...REFACTOR_KILL_LIST_KINDS]);
    expect(defs.observationEvidence.oneOf.flatMap((variant: any) => variant.properties.kind.const ?? variant.properties.kind.enum).sort()).toEqual([...REFACTOR_OBSERVATION_KINDS]);
    expect(defs.observationEvidence.oneOf[4].properties.reasonCodes.items.enum).toEqual([...REFACTOR_SCALE_REASON_CODES]);
    expect(defs.evidenceIdList.maxItems).toBe(REFACTOR_EVIDENCE_ID_LIST_LIMIT);
    expect(defs.evidenceSpecifier.maxLength).toBe(REFACTOR_EVIDENCE_SPECIFIER_MAX_LENGTH);
    for (const variant of defs.observationEvidence.oneOf) {
      const sample = Object.values(variant.properties).find((property: any) => property.type === "array" && property.maxItems !== undefined && property.items?.$ref) as { maxItems: number };
      expect(sample.maxItems).toBe(REFACTOR_OBSERVATION_EVIDENCE_LIMIT);
    }
    expect(scanSchema.$defs.moduleStatistics.properties.tests.properties.coverageStatus.enum).toEqual([...MODULE_TESTS_COVERAGE_STATUSES]);
    expect(scanSchema.$defs.moduleStatistics.properties.uncertainty.properties.dynamicInvocation.enum).toEqual([...MODULE_DYNAMIC_INVOCATION_LEVELS]);
    expect(scanSchema.$defs.refactorRequest.properties.schemaVersion.const).toBe(REFACTOR_REQUEST_SCHEMA_VERSION);
    expect(scanSchema.$defs.refactorProposal.properties.schemaVersion.const).toBe(REFACTOR_PROPOSAL_SCHEMA_VERSION);
    expect(scanSchema.$defs.refactorAssessment.properties.schemaVersion.const).toBe(REFACTOR_ASSESSMENT_SCHEMA_VERSION);
    expect(scanSchema.$defs.moduleStatisticsSnapshot.properties.schemaVersion.const).toBe(MODULE_STATISTICS_SCHEMA_VERSION);
    expect(scanSchema.properties.limits.properties.maxEvidenceSampleLimit.const).toBe(REFACTOR_OBSERVATION_EVIDENCE_LIMIT);
    const pairs = recommendationSchema.allOf[2].then.properties.authoredBy.oneOf;
    expect(Object.fromEntries(pairs.map((pair: any) => [pair.properties.kind.const, pair.properties.source.enum]))).toEqual(REFACTOR_PROPOSAL_AUTHOR_PAIRS as never);
    expect([...REFACTOR_PROPOSAL_AUTHOR_SOURCES].sort()).toEqual([...new Set(Object.values(REFACTOR_PROPOSAL_AUTHOR_PAIRS).flat())].sort());
  });

  test("embedded copies stay synchronized with the standalone schemas", () => {
    const { $schema: _s, $id: _i, title: _t, $defs: recommendationDefs, ...recommendationBody } = recommendationSchema;
    const { $schema: _ps, $id: _pi, title: _pt, $defs: payloadDefs, ...payloadBody } = payloadSchema;
    expect(recommendationDefs.structuralObservationPayload).toEqual(payloadBody);
    for (const [name, def] of Object.entries(payloadDefs)) expect(recommendationDefs[name], name).toEqual(def);
    for (const runtime of [scanSchema, showSchema]) {
      expect(runtime.$defs.recommendationV3).toEqual(recommendationBody);
      for (const [name, def] of Object.entries(recommendationDefs)) expect(runtime.$defs[name], name).toEqual(def);
    }
    expect(showSchema.$defs).toEqual(scanSchema.$defs);
  });

  test("the scan and show schemas carry the import node count, the import-limit reason and the request limit", () => {
    const scan = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/valid/runtime-refactor-scan.json"), "utf8"));
    const limited = {
      ...scan,
      request: { ...scan.request, importNodeLimit: 5000 },
      snapshot: {
        ...scan.snapshot,
        codeFacts: { ...scan.snapshot.codeFacts, coverage: "partial", truncated: false, importNodeCount: 6124, reasonCodes: ["caller-coverage-unknown", "code-facts-import-limit"] }
      }
    };
    expect(issuesOf(scanSchema, limited)).toEqual([]);
    expect(issuesOf(scanSchema, { ...limited, request: { ...limited.request, importNodeLimit: 0 } }).length).toBeGreaterThan(0);
    expect(issuesOf(scanSchema, { ...limited, snapshot: { ...limited.snapshot, codeFacts: { ...limited.snapshot.codeFacts, importNodeCount: -1 } } }).length).toBeGreaterThan(0);
    for (const target of [scanSchema, showSchema]) {
      expect(target.$defs.moduleStatisticsSnapshot.properties.codeFacts.properties.reasonCodes.items.enum).toEqual([...REFACTOR_SCALE_REASON_CODES]);
      expect(target.$defs.refactorRequest.properties.importNodeLimit).toEqual({ type: "integer", minimum: 1 });
    }
  });

  test("the scan schema enforces the recording contract", () => {
    const scan = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/valid/runtime-refactor-scan.json"), "utf8"));
    expect(issuesOf(scanSchema, scan)).toEqual([]);
    const withTestReach = structuredClone(scan);
    withTestReach.snapshot.modules[0].tests.testReachedFileCount = 1;
    expect(issuesOf(scanSchema, withTestReach)).toEqual([]);
    withTestReach.snapshot.modules[0].tests.testReachedFileCount = -1;
    expect(issuesOf(scanSchema, withTestReach).length).toBeGreaterThan(0);
    const { recordCommand: _command, ...withoutCommand } = scan;
    expect(issuesOf(scanSchema, withoutCommand).length).toBeGreaterThan(0);
    const unrecordable = { ...withoutCommand, recording: { ...scan.recording, recordable: false, reasonCode: "refactor-run-exceeds-ledger-size-limit" } };
    expect(issuesOf(scanSchema, unrecordable)).toEqual([]);
    expect(issuesOf(scanSchema, { ...unrecordable, recordCommand: scan.recordCommand }).length).toBeGreaterThan(0);
    expect(issuesOf(scanSchema, { ...scan, recording: { ...scan.recording, reasonCode: "refactor-run-exceeds-ledger-size-limit" } }).length).toBeGreaterThan(0);
  });

  test("the show schema accepts a v3 or v2 record and binds the tree only to a scan candidate", () => {
    const show = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/valid/runtime-recommendation-show.json"), "utf8"));
    expect(issuesOf(showSchema, show)).toEqual([]);
    const worktree = { headSha: "a".repeat(40), worktreeDigest: `sha256:${"b".repeat(64)}` };
    expect(issuesOf(showSchema, { ...show, source: "scan-candidate" }).length).toBeGreaterThan(0);
    expect(issuesOf(showSchema, { ...show, source: "scan-candidate", worktree })).toEqual([]);
    expect(issuesOf(showSchema, { ...show, worktree }).length).toBeGreaterThan(0);
    const recordedV2 = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/valid/recommendation.json"), "utf8"));
    expect(issuesOf(showSchema, { ...show, recommendation: recordedV2 })).toEqual([]);
    expect(issuesOf(showSchema, { ...show, baseline: { status: "missing", snapshotDigest: null } })).toEqual([]);
    expect(issuesOf(showSchema, { ...show, baseline: { status: "missing", snapshotDigest: ZERO_DIGEST } }).length).toBeGreaterThan(0);
    const legacy = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/invalid/recommendation-v3-structural-before-evidence.json"), "utf8"));
    expect(issuesOf(showSchema, { ...show, recommendation: legacy }).length).toBeGreaterThan(0);
  });
});

describe("refactor decision file (ADR-0046)", () => {
  // The fixture as this checkout has it: LF, or CRLF under `core.autocrlf` (Windows).
  const checkedOut = readFileSync(join(import.meta.dir, "../fixtures/valid/refactor-decision.json"), "utf8");
  const body = checkedOut.replaceAll("\r\n", "\n");
  const decision = JSON.parse(body) as RefactorDecisionV1;
  const path = refactorDecisionPath(decision.recommendationId);

  test("the canonical body parses back to itself and stays under its own id", () => {
    expect(path).toBe(`.archcontext/refactor-decisions/${decision.recommendationId}.json`);
    expect(REFACTOR_DECISION_FILE_PATTERN.test(path)).toBe(true);
    const parsed = parseRefactorDecisionFile(path, checkedOut);
    expect(serializeRefactorDecision(parsed)).toBe(body);
    expect(refactorDecisionInvariantIssues(parsed)).toEqual([]);
  });

  test("a CRLF checkout of a canonical file reads as that file; a lone CR or any other byte change fails closed", () => {
    const crlf = body.replaceAll("\n", "\r\n");
    expect(parseRefactorDecisionFile(path, crlf)).toEqual(parseRefactorDecisionFile(path, body));
    // The serialization does not depend on the key order it is handed.
    const reordered = Object.fromEntries(Object.entries(decision).reverse()) as unknown as RefactorDecisionV1;
    expect(serializeRefactorDecision(reordered)).toBe(body);
    const noncanonical = [
      body.replace("\n", "\r"),
      body.replace(",\n", ",\r\r\n"),
      body.replace("{\n  ", "{\n   "),
      body.slice(0, -1),
      `${body}\n`,
      `${JSON.stringify(reordered, null, 2)}\n`,
      JSON.stringify(decision)
    ];
    for (const variant of noncanonical) {
      expect(() => parseRefactorDecisionFile(path, variant)).toThrow(/refactor-decision-noncanonical/);
    }
  });

  test("conflict markers, non-JSON, unknown keys, open status, multi-line reasons and a foreign basename are refused", () => {
    const conflicted = body.replace('  "status": "rejected",', '<<<<<<< ours\n  "status": "rejected",\n=======\n  "status": "deferred",\n>>>>>>> theirs');
    expect(() => parseRefactorDecisionFile(path, conflicted)).toThrow(/refactor-decision-conflicted/);
    expect(() => parseRefactorDecisionFile(path, "{")).toThrow(/refactor-decision-malformed/);
    // Raw JSON, not the serializer: the canonical serializer emits only the declared keys.
    const variant = (patch: Record<string, unknown>) => `${JSON.stringify({ ...decision, ...patch }, null, 2)}\n`;
    expect(() => parseRefactorDecisionFile(path, variant({ extra: true }))).toThrow(/unsupported key/);
    expect(() => parseRefactorDecisionFile(path, variant({ status: "open" }))).toThrow(/status must be one of/);
    expect(() => parseRefactorDecisionFile(path, variant({ reason: "line one\nline two" }))).toThrow(/one line/);
    expect(() => parseRefactorDecisionFile(path, variant({ namespace: "Not A Namespace" }))).toThrow(/refactor-decision-invalid/);
    expect(() => parseRefactorDecisionFile(refactorDecisionPath("recommendation.0000000000000000"), body)).toThrow(/named after its recommendationId/);
    expect(() => parseRefactorDecisionFile(".archcontext/decisions/x.json", body)).toThrow(/refactor-decision-path-invalid/);
    expect(() => parseRefactorDecisionFile(path, variant({ affectedNodeIds: ["b", "a"], affectedNodeCount: 2 }))).toThrow(/sorted/);
  });

  test("status comes from the Git decision, else a ledger machine status; a ledger human status alone is audit", () => {
    expect(refactorRecommendationStatusView("open", "rejected")).toEqual({ status: "rejected", authority: "git-decision" });
    expect(refactorRecommendationStatusView("superseded", undefined)).toEqual({ status: "superseded", authority: "ledger" });
    expect(refactorRecommendationStatusView("open", undefined)).toEqual({ status: "open", authority: "ledger" });
    // Never `open`: the recorded human status is kept as history and labelled audit only.
    expect(refactorRecommendationStatusView("rejected", undefined)).toEqual({ status: "rejected", authority: "ledger-audit" });
    expect(REFACTOR_DECISION_STATUSES.every((status) => isRefactorDecisionStatus(status))).toBe(true);
    expect(isRefactorDecisionStatus("open")).toBe(false);
  });

  test("the fingerprint schema moved to v3 with the namespace-scoped selector", () => {
    expect(REFACTOR_RECOMMENDATION_FINGERPRINT_SCHEMA_VERSION).toBe("archcontext.recommendation-fingerprint/v3");
    expect(refactorNamespaceIssues("product.architecture-context", "namespace")).toEqual([]);
    for (const invalid of ["", "product", "Product.x", "product..x", " product.x"]) {
      expect(refactorNamespaceIssues(invalid, "namespace").length, invalid).toBeGreaterThan(0);
    }
  });
});
