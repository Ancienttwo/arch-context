import { ISO_INSTANT_PATTERN as ISO_INSTANT, SHA256_DIGEST_PATTERN as SHA256_DIGEST, sortedUniqueIssues, utf8ByteLength } from "./schema-kit";
import { ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH, ARCHITECTURE_MAJOR_CHANGE_REASON_CODES, ARCHITECTURE_PROOF_P1_STATUSES, ARCHITECTURE_PROOF_P2_STATUSES, ARCHITECTURE_SEMANTIC_FACETS, PROJECTION_APPLY_IDENTITY_SCHEMA_VERSION, PROJECTION_APPLY_READBACK_RESULT_SCHEMA_VERSION, PROJECTION_APPLY_RECEIPT_SCHEMA_VERSION, PROJECTION_APPLY_RECOVERY_BINDING_SCHEMA_VERSION, PROJECTION_APPLY_RECOVERY_INTENT_SCHEMA_VERSION, PROJECTION_APPLY_RECOVERY_PROOF_SCHEMA_VERSION, PROJECTION_APPLY_RECOVERY_RESULT_SCHEMA_VERSION, PROJECTION_ARCHITECTURE_DEBT_COVERAGE_REASON_CODES, PROJECTION_ARCHITECTURE_DEBT_REASON_CODES, PROJECTION_COVERAGE_REASON_CODES, PROJECTION_FILE_PREVIEW_MAX_BYTES, PROJECTION_FRESHNESS_REASON_CODES, PROJECTION_HUMAN_ACTION_REASON_CODES, PROJECTION_PARTIAL_RESULT_STATUSES, PROJECTION_PREVIEW_TOTAL_MAX_BYTES, PROJECTION_PRIOR_COMMITTED_APPLY_OPERATIONS, PROJECTION_REQUEST_SCHEMA_VERSION, PROJECTION_RESULT_SCHEMA_VERSION, PROJECTION_TARGETS, PROJECTION_TARGET_CHANGE_BLOCKING_REASON_CODES, PROJECTION_TARGET_CHANGE_PLANNED_ACTIONS, PROJECTION_TARGET_CHANGE_REASON_CODES, type ProjectionFilePreviewFormat, type ProjectionMode, type ProjectionTargetChangeClassification, type ProjectionTargetChangeReasonCode, type Sha256Digest } from "./projection-constants";
import { type AcceptedArchitectureChangeReferenceV1, type ArchitectureCapabilityChangeV1, type ArchitectureCapabilityProofStatusV1, type ArchitectureDigestSetV2, type ArchitectureRefreshSignalV2, type ProjectionApplyIdentityV1, type ProjectionArchitectureDebtV1, type ProjectionCoverageV1, type ProjectionExpectedSnapshotV1, type ProjectionFileResultV1, type ProjectionFreshnessV2, type ProjectionPriorCommittedApplyV1, type ProjectionRequestV1, type ProjectionTargetChangeV2 } from "./projection-types";
import { type ProjectionApplyAbsenceV1, type ProjectionApplyReadbackResultV3, type ProjectionApplyReceiptV1, type ProjectionApplyRecoveryBindingV3, type ProjectionApplyRecoveryIntentV1, type ProjectionApplyRecoveryProofV3, type ProjectionApplyRecoveryResultV3, type ProjectionResultV4 } from "./projection-apply-types";
import { digestJson, isRepoRelativePosixPath, type Json } from "./schema";

// --- projection-request-validators ---
export function projectionRequestInvariantIssues(input: ProjectionRequestV1): string[] {
  const issues = [
    ...sortedUniqueIssues("targets", input.targets),
    ...sortedUniqueIssues("changedPaths", input.changedPaths),
    ...(input.acceptedChange
      ? [
          ...sortedUniqueIssues("acceptedChange.reasonCodes", input.acceptedChange.reasonCodes),
          ...sortedUniqueIssues("acceptedChange.affectedNodeIds", input.acceptedChange.affectedNodeIds)
        ]
      : [])
  ];
  if (input.targets.length === 0) issues.push("targets must contain at least one projection target");
  if (!/^[a-zA-Z0-9_.:-]+$/.test(input.requestId)) issues.push("requestId must use the stable identifier character set");
  if (input.mode === "adopt" && !input.adoptionPlanId) issues.push("adoptionPlanId is required when mode=adopt");
  if (input.mode !== "adopt" && input.adoptionPlanId !== undefined) issues.push("adoptionPlanId is only allowed when mode=adopt");
  if (input.acceptObservedMajorChange !== undefined) {
    if (input.acceptObservedMajorChange !== true) issues.push("acceptObservedMajorChange must be true when present");
    if (input.mode !== "apply" && input.mode !== "adopt") issues.push("acceptObservedMajorChange is only allowed when mode=apply or mode=adopt");
    if (input.acceptedChange !== undefined) issues.push("acceptObservedMajorChange and acceptedChange are mutually exclusive");
  }
  if (input.acceptedChange) {
    if (input.acceptedChange.changeSetId.trim() === "") issues.push("acceptedChange.changeSetId must not be empty");
    if (input.acceptedChange.eventId.trim() === "") issues.push("acceptedChange.eventId must not be empty");
    if (input.acceptedChange.reasonCodes.length === 0) issues.push("acceptedChange.reasonCodes must contain at least one reason");
    if (input.acceptedChange.affectedNodeIds.length === 0) issues.push("acceptedChange.affectedNodeIds must contain at least one node");
    const allowedReasons = new Set<string>(ARCHITECTURE_MAJOR_CHANGE_REASON_CODES);
    for (const reason of input.acceptedChange.reasonCodes) {
      if (!allowedReasons.has(reason)) issues.push(`acceptedChange.reasonCodes contains unsupported reason: ${reason}`);
    }
    for (const nodeId of input.acceptedChange.affectedNodeIds) {
      if (nodeId.trim() === "") issues.push("acceptedChange.affectedNodeIds must not contain empty node ids");
    }
  }
  return issues;
}

/**
 * Invariants that bind a result to the request mode that produced it, which the result itself does
 * not carry: only a `plan` result previews what it would write (#264); `check`, `apply` and
 * `adopt` results never carry `files[].preview`, whatever their status.
 */
export function projectionResultRequestModeIssues(input: ProjectionResultV4, mode: ProjectionMode): string[] {
  const issues: string[] = [];
  if (mode !== "plan" && input.files.some((file) => file.preview !== undefined)) {
    issues.push(`files[].preview is only allowed on a plan result, never when mode=${mode}`);
  }
  if (mode !== "check" && mode !== "plan" && input.architectureDebt !== undefined) {
    issues.push(`architectureDebt is only allowed on a check or plan result, never when mode=${mode}`);
  }
  if (mode !== "check" && mode !== "plan" && input.changes !== undefined) {
    issues.push(`changes is only allowed on a check or plan result, never when mode=${mode}`);
  }
  // The schema cannot condition on the request mode, so the presence promise is checked here.
  if ((mode === "check" || mode === "plan") && input.changes === undefined) {
    issues.push(`changes is required on every check or plan result, also when mode=${mode}`);
  }
  if (input.status === "planned-partial" && mode !== "check" && mode !== "plan") {
    issues.push(`planned-partial is only allowed on a check or plan result, never when mode=${mode}`);
  }
  if (input.status === "applied-partial" && mode !== "apply") {
    issues.push(`applied-partial is only allowed on an apply result, never when mode=${mode}`);
  }
  return issues;
}

/**
 * Shape and canonical order of a partial result's `coverage`, and its binding to the result's
 * files: a carried-forward target is never also a written file.
 */
export function projectionCoverageIssues(input: ProjectionCoverageV1, files: readonly ProjectionFileResultV1[] = []): string[] {
  const issues = [
    ...sortedUniqueIssues("coverage.blockedCapabilityIds", input.blockedCapabilityIds),
    ...sortedUniqueIssues("coverage.blockedTargets.targetId", input.blockedTargets.map((target) => target.targetId)),
    ...sortedUniqueIssues("coverage.appliedTargetIds", input.appliedTargetIds)
  ];
  if (input.complete !== false) issues.push("coverage.complete must be false; a result that covers every target omits coverage");
  if (input.blockedCapabilityIds.length === 0) issues.push("coverage.blockedCapabilityIds must name at least one capability");
  if (input.blockedTargets.length === 0) issues.push("coverage.blockedTargets must name at least one target");
  if (input.blockedCapabilityIds.some((id) => typeof id !== "string" || id.trim() === "")) issues.push("coverage.blockedCapabilityIds must not contain empty ids");
  if (input.appliedTargetIds.some((id) => typeof id !== "string" || id.trim() === "")) issues.push("coverage.appliedTargetIds must not contain empty ids");
  const blockedCapabilities = new Set(input.blockedCapabilityIds);
  const blockingCapabilities = new Set<string>();
  const blockedPaths = new Set<string>();
  const reasons = new Set<string>(PROJECTION_COVERAGE_REASON_CODES);
  for (const [index, target] of input.blockedTargets.entries()) {
    const prefix = `coverage.blockedTargets[${index}]`;
    if (typeof target.targetId !== "string" || target.targetId.trim() === "") issues.push(`${prefix}.targetId must not be empty`);
    if (!isRepoRelativePosixPath(target.path)) issues.push(`${prefix}.path must be a repository-relative POSIX path`);
    else if (blockedPaths.has(target.path)) issues.push(`${prefix}.path is named by another blocked target`);
    blockedPaths.add(target.path);
    issues.push(...sortedUniqueIssues(`${prefix}.capabilityIds`, target.capabilityIds), ...sortedUniqueIssues(`${prefix}.reasonCodes`, target.reasonCodes));
    if (target.capabilityIds.length === 0) issues.push(`${prefix}.capabilityIds must name at least one capability`);
    if (target.reasonCodes.length === 0) issues.push(`${prefix}.reasonCodes must name at least one reason`);
    for (const capabilityId of target.capabilityIds) {
      if (!blockedCapabilities.has(capabilityId)) issues.push(`${prefix}.capabilityIds names ${capabilityId}, which is not a blocked capability`);
      blockingCapabilities.add(capabilityId);
    }
    const reason = target.reasonCodes.find((code) => !reasons.has(code));
    if (reason !== undefined) issues.push(`${prefix}.reasonCodes contains unsupported reason: ${reason}`);
    if (input.appliedTargetIds.includes(target.targetId)) issues.push(`${prefix}.targetId must not also be an applied target`);
  }
  for (const capabilityId of input.blockedCapabilityIds) {
    if (!blockingCapabilities.has(capabilityId)) issues.push(`coverage.blockedCapabilityIds names ${capabilityId}, which blocks no target`);
  }
  for (const file of files) {
    if (blockedPaths.has(file.path)) issues.push(`files[] must not write the carried-forward target path ${file.path}`);
  }
  return issues;
}

const TARGET_CHANGE_BLOCKING_REASONS = new Set<string>(PROJECTION_TARGET_CHANGE_BLOCKING_REASON_CODES);
const TARGET_CHANGE_UNKNOWN_REASONS = ["baseline-missing", "target-row-missing"] as const;
const TARGET_CHANGE_OUTPUT_REASONS = ["file-bytes-changed", "rendered-output-changed", "target-added", "target-removed"] as const;
const TARGET_CHANGE_PROOF_REASONS = ["flow-proof-changed", "selector-evidence-changed"] as const;
const TARGET_CHANGE_SEMANTIC_REASONS = ["model-digest-changed", "semantic-fingerprint-changed"] as const;

/**
 * The one precedence rule of a target change: blocked > proof-change (`proofChanged === true`) >
 * baseline-missing > semantic-change > output-change > unchanged. A known proof change is never
 * hidden by an unknown comparison (a target without a committed row can still carry a moved flow
 * proof); an unknown comparison outranks everything below the proof change and is never `unchanged`.
 */
export function projectionTargetChangeClassification(
  input: Pick<ProjectionTargetChangeV2, "reasonCodes" | "outputChanged" | "semanticChanged" | "proofChanged">
): ProjectionTargetChangeClassification {
  if (input.reasonCodes.some((code) => TARGET_CHANGE_BLOCKING_REASONS.has(code))) return "blocked";
  if (input.proofChanged === true) return "proof-change";
  if (input.semanticChanged === null || input.proofChanged === null) return "baseline-missing";
  if (input.semanticChanged) return "semantic-change";
  if (input.outputChanged) return "output-change";
  return "unchanged";
}

/**
 * Shape, canonical order and internal consistency of a result's `changes`, and their binding to its
 * `files`: a change with a planned action names the `files[]` entry of its path with that action; a
 * `files[]` entry a change names but does not plan is a path rejected for adoption or ownership
 * repair, so that change is blocked by that rejection, and still reports the bytes that entry
 * changes (`outputChanged`). Every `files[]` entry that changes a file has a change of its path,
 * except the projection manifest, which is never a target.
 *
 * One entry per target: `targetId` is unique, and entries are ordered by path, then targetId. Only
 * agent-context targets share a path, because several nodes' regions live in one contract file
 * (ADR-0056 §9).
 */
export function projectionTargetChangesIssues(input: readonly ProjectionTargetChangeV2[], files: readonly ProjectionFileResultV1[] = []): string[] {
  const issues: string[] = new Set(input.map((entry) => entry.targetId)).size === input.length ? [] : ["changes.targetId must be unique"];
  const order = (entry: ProjectionTargetChangeV2) => `${entry.path}\u0000${entry.targetId}`;
  if (input.some((entry, index) => index > 0 && order(input[index - 1]!) >= order(entry))) issues.push("changes must be ordered by path, then targetId");
  const targetIdsByPath = new Map<string, string[]>();
  for (const entry of input) targetIdsByPath.set(entry.path, [...(targetIdsByPath.get(entry.path) ?? []), entry.targetId]);
  for (const [path, targetIds] of targetIdsByPath) {
    if (targetIds.length > 1 && targetIds.some((targetId) => !isAgentContextTargetId(targetId))) issues.push(`changes.path ${path} is shared by targets that are not all agent-context targets`);
  }
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const reasons = new Set<string>(PROJECTION_TARGET_CHANGE_REASON_CODES);
  for (const [index, entry] of input.entries()) {
    const prefix = `changes[${index}]`;
    const has = (codes: readonly string[]) => codes.some((code) => entry.reasonCodes.includes(code as ProjectionTargetChangeReasonCode));
    if (typeof entry.targetId !== "string" || entry.targetId.trim() === "") issues.push(`${prefix}.targetId must not be empty`);
    if (!isRepoRelativePosixPath(entry.path)) issues.push(`${prefix}.path must be a repository-relative POSIX path`);
    issues.push(...sortedUniqueIssues(`${prefix}.affectedCapabilityIds`, entry.affectedCapabilityIds), ...sortedUniqueIssues(`${prefix}.reasonCodes`, entry.reasonCodes));
    if (entry.affectedCapabilityIds.some((id) => typeof id !== "string" || id.trim() === "")) issues.push(`${prefix}.affectedCapabilityIds must not contain empty ids`);
    const unsupported = entry.reasonCodes.find((code) => !reasons.has(code));
    if (unsupported !== undefined) issues.push(`${prefix}.reasonCodes contains an unsupported code: ${unsupported}`);
    for (const field of ["semanticChanged", "proofChanged"] as const) {
      if (entry[field] !== null && typeof entry[field] !== "boolean") issues.push(`${prefix}.${field} must be a boolean or null`);
    }
    if (typeof entry.outputChanged !== "boolean") issues.push(`${prefix}.outputChanged must be a boolean`);
    if (!(PROJECTION_TARGET_CHANGE_PLANNED_ACTIONS as readonly string[]).includes(entry.plannedAction)) issues.push(`${prefix}.plannedAction is unsupported`);
    if ((entry.semanticChanged === true) !== has(TARGET_CHANGE_SEMANTIC_REASONS)) issues.push(`${prefix}.semanticChanged must be true exactly when semantic-fingerprint-changed or model-digest-changed is reported`);
    if ((entry.proofChanged === true) !== has(TARGET_CHANGE_PROOF_REASONS)) issues.push(`${prefix}.proofChanged must be true exactly when flow-proof-changed or selector-evidence-changed is reported`);
    if (entry.outputChanged !== has(TARGET_CHANGE_OUTPUT_REASONS)) issues.push(`${prefix}.outputChanged must be true exactly when an output reason code is reported`);
    if ((entry.semanticChanged === null || entry.proofChanged === null) !== has(TARGET_CHANGE_UNKNOWN_REASONS)) {
      issues.push(`${prefix} must report baseline-missing or target-row-missing exactly when a comparison is unknown`);
    }
    const derived = projectionTargetChangeClassification(entry);
    if (entry.classification !== derived) issues.push(`${prefix}.classification must be ${derived} for its comparisons and reason codes`);
    if ((entry.classification === "unchanged") !== (entry.reasonCodes.length === 0)) issues.push(`${prefix}.reasonCodes must be empty exactly when classification is unchanged`);
    if (entry.classification === "unchanged" && entry.affectedCapabilityIds.length > 0) issues.push(`${prefix} is unchanged, so affectedCapabilityIds must be empty`);
    if (entry.classification === "blocked" && entry.plannedAction !== "none") issues.push(`${prefix} is blocked, so plannedAction must be none`);
    if (entry.plannedAction !== "none" && entry.outputChanged !== true) issues.push(`${prefix} writes its file, so outputChanged must be true`);
    if (entry.path === ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH) issues.push(`${prefix} names the projection manifest, which is not a target`);
    const file = fileByPath.get(entry.path);
    const fileAction = file === undefined || file.action === "unchanged" ? "none" : file.action;
    const rejected = has(["adoption-required", "ambiguous-ownership"]);
    if (entry.plannedAction !== fileAction && !(rejected && entry.plannedAction === "none" && fileAction === "update")) {
      issues.push(`${prefix}.plannedAction must be ${fileAction}, the files[] action for ${entry.path}`);
    }
    // The file result proves the bytes change, whether or not this run may write them.
    if (fileAction !== "none" && entry.outputChanged !== true) issues.push(`${prefix}.outputChanged must be true, the files[] entry for ${entry.path} changes its bytes`);
  }
  const changedPaths = new Set(input.map((entry) => entry.path));
  for (const file of files) {
    if (file.action === "unchanged" || file.path === ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH || changedPaths.has(file.path)) continue;
    issues.push(`changes must name the files[] ${file.action} of ${file.path}; only the projection manifest has none`);
  }
  return issues;
}

/** The targetId shape of an agent-context target: `projection_target.agent-context.<agents|claude>.<node>`. */
function isAgentContextTargetId(targetId: unknown): boolean {
  return typeof targetId === "string" && /^projection_target\.agent-context\.(agents|claude)\.[^.]+$/.test(targetId);
}

export function projectionFreshnessIssues(input: ProjectionFreshnessV2): string[] {
  const issues = [
    ...sortedUniqueIssues("freshness.reasonCodes", input.reasonCodes),
    ...sortedUniqueIssues("freshness.staleTargets.targetId", input.staleTargets.map((target) => target.targetId))
  ];
  const unsupported = input.reasonCodes.find((code) => !(PROJECTION_FRESHNESS_REASON_CODES as readonly string[]).includes(code));
  if (unsupported) issues.push(`freshness.reasonCodes contains an unsupported code: ${unsupported}`);
  if (input.ok !== (input.reasonCodes.length === 0)) issues.push("freshness.ok must be true exactly when reasonCodes is empty");
  if ((input.staleTargets.length > 0) !== input.reasonCodes.includes("projection-output-changed")) {
    issues.push("freshness.staleTargets must be non-empty exactly when projection-output-changed is reported");
  }
  for (const [index, target] of input.staleTargets.entries()) {
    const prefix = `freshness.staleTargets[${index}]`;
    if (target.targetId.trim() === "") issues.push(`${prefix}.targetId must not be empty`);
    if (!isRepoRelativePosixPath(target.path)) issues.push(`${prefix}.path must be a repository-relative POSIX path`);
    const digests = [target.committedOutputDigest, target.renderedOutputDigest];
    if (digests.every((digest) => digest === null)) issues.push(`${prefix} must name at least one digest`);
    else if (digests.some((digest) => digest !== null && !SHA256_DIGEST.test(digest))) issues.push(`${prefix} digests must be SHA-256 digests or null`);
    else if (target.committedOutputDigest === target.renderedOutputDigest) issues.push(`${prefix} must name two different digests`);
  }
  return issues;
}

export function projectionArchitectureDebtIssues(input: ProjectionArchitectureDebtV1): string[] {
  const issues = [
    ...sortedUniqueIssues("architectureDebt.coverageReasonCodes", input.coverageReasonCodes),
    ...sortedUniqueIssues("architectureDebt.items", input.items.map((item) => JSON.stringify([item.fromCapabilityId, item.toCapabilityId])))
  ];
  if (!(["complete", "partial", "unknown"] as const).includes(input.coverage)) issues.push("architectureDebt.coverage is unsupported");
  const unsupported = input.coverageReasonCodes.find((code) => !(PROJECTION_ARCHITECTURE_DEBT_COVERAGE_REASON_CODES as readonly string[]).includes(code));
  if (unsupported) issues.push(`architectureDebt.coverageReasonCodes contains an unsupported code: ${unsupported}`);
  if ((input.coverage === "complete") !== (input.coverageReasonCodes.length === 0)) {
    issues.push("architectureDebt.coverageReasonCodes must be empty exactly when coverage is complete");
  }
  if ((input.coverage === "unknown") !== input.coverageReasonCodes.includes("code-facts-unavailable")) {
    issues.push("architectureDebt.coverage must be unknown exactly when code-facts-unavailable is reported");
  }
  if (input.coverage === "unknown" && input.items.length > 0) issues.push("architectureDebt.items must be empty when coverage is unknown");
  for (const [index, item] of input.items.entries()) {
    const prefix = `architectureDebt.items[${index}]`;
    if (!(PROJECTION_ARCHITECTURE_DEBT_REASON_CODES as readonly string[]).includes(item.reasonCode)) issues.push(`${prefix}.reasonCode is unsupported`);
    if (item.fromCapabilityId.trim() === "" || item.toCapabilityId.trim() === "") issues.push(`${prefix} must name two capabilities`);
    else if (item.fromCapabilityId === item.toCapabilityId) issues.push(`${prefix} must name two different capabilities`);
    if (!Number.isSafeInteger(item.importEdgeCount) || item.importEdgeCount < 1) issues.push(`${prefix}.importEdgeCount must be a positive integer`);
  }
  return issues;
}

export function projectionPriorCommittedAppliesIssues(
  input: readonly ProjectionPriorCommittedApplyV1[],
  requestId: string
): string[] {
  const issues = sortedUniqueIssues("priorCommittedApplies.changeSetId", input.map((entry) => entry.changeSetId));
  if (input.length === 0) issues.push("priorCommittedApplies must be omitted instead of empty");
  for (const [index, entry] of input.entries()) {
    const prefix = `priorCommittedApplies[${index}]`;
    issues.push(...sortedUniqueIssues(`${prefix}.files.path`, entry.files.map((file) => file.path)));
    if (entry.requestId !== requestId) issues.push(`${prefix}.requestId must match the projection result requestId`);
    if (entry.changeSetId.trim() === "") issues.push(`${prefix}.changeSetId must not be empty`);
    if (!ISO_INSTANT.test(entry.committedAt)) issues.push(`${prefix}.committedAt must be an ISO-8601 UTC instant`);
    if (entry.files.length === 0) issues.push(`${prefix}.files must name at least one committed file`);
    if ((entry.applyId === undefined) !== (entry.lookupKey === undefined)) {
      issues.push(`${prefix}.applyId and lookupKey must be present together or both absent`);
    }
    for (const field of ["applyId", "lookupKey"] as const) {
      const value = entry[field];
      if (value !== undefined && !SHA256_DIGEST.test(value)) issues.push(`${prefix}.${field} must be a SHA-256 digest`);
    }
    for (const [fileIndex, file] of entry.files.entries()) {
      const filePrefix = `${prefix}.files[${fileIndex}]`;
      if (!isRepoRelativePosixPath(file.path)) issues.push(`${filePrefix}.path must be a repository-relative POSIX path`);
      if (!(PROJECTION_PRIOR_COMMITTED_APPLY_OPERATIONS as readonly string[]).includes(file.operation)) {
        issues.push(`${filePrefix}.operation must be a supported committed operation`);
      }
      const expectsMissing = file.operation === "delete";
      if (expectsMissing && file.hash !== "missing") issues.push(`${filePrefix}.hash must be "missing" for a delete`);
      if (!expectsMissing && !SHA256_DIGEST.test(file.hash)) issues.push(`${filePrefix}.hash must be a SHA-256 body digest`);
    }
  }
  return issues;
}

/**
 * Computes the accepted projection receipt. Signal back-references are omitted from the
 * receipt payload to avoid a circular hash; every signal must then bind that receipt via
 * projectionReceiptDigest, which projectionResultInvariantIssues verifies.
 */
export function projectionResultReceiptDigest(input: Omit<ProjectionResultV4, "receiptDigest">): Sha256Digest {
  const { replayed: _replayed, written: _written, ...payload } = input;
  const refreshSignals = payload.refreshSignals.map(({ projectionReceiptDigest: _projectionReceiptDigest, ...signal }) => signal);
  return digestJson({ ...payload, refreshSignals } as unknown as Json) as Sha256Digest;
}

// --- projection-apply-validators ---
export function projectionResultInvariantIssues(input: ProjectionResultV4): string[] {
  const issues = [
    ...sortedUniqueIssues("affectedNodeIds", input.affectedNodeIds),
    ...sortedUniqueIssues("files.path", input.files.map((file) => file.path)),
    ...sortedUniqueIssues("refreshSignals.signalId", input.refreshSignals.map((signal) => signal.signalId)),
    ...input.humanActions.flatMap((action, index) => sortedUniqueIssues(`humanActions[${index}].affectedNodeIds`, action.affectedNodeIds)),
    ...input.refreshSignals.flatMap((signal, index) => architectureRefreshSignalInvariantIssues(signal, `refreshSignals[${index}]`))
  ];
  if (input.schemaVersion !== PROJECTION_RESULT_SCHEMA_VERSION) issues.push("projection result schemaVersion is invalid");
  if (!/^[a-zA-Z0-9_.:-]+$/.test(input.requestId)) issues.push("requestId must use the stable identifier character set");
  if (input.inputSnapshot.repositoryId !== input.outputSnapshot.repositoryId) issues.push("outputSnapshot.repositoryId must match inputSnapshot.repositoryId");
  if (input.inputSnapshot.workspaceId !== input.outputSnapshot.workspaceId) issues.push("outputSnapshot.workspaceId must match inputSnapshot.workspaceId");
  if (input.inputSnapshot.baseHeadSha !== input.outputSnapshot.baseHeadSha) issues.push("outputSnapshot.baseHeadSha must match inputSnapshot.baseHeadSha");
  const statusRequiresHumanAction = input.status === "adoption-required" || input.status === "human-action-required";
  if (statusRequiresHumanAction && input.humanActions.length === 0) issues.push(`${input.status} status requires at least one human action`);
  if (!statusRequiresHumanAction && input.humanActions.length > 0) issues.push(`human actions are not allowed when status=${input.status}`);
  if (input.status === "applied-reconcile-required") {
    if (!input.applyReceipt) issues.push("applied-reconcile-required status requires applyReceipt");
    if (input.refreshSignals.length > 0) issues.push("applied-reconcile-required status cannot deliver refreshSignals");
  }
  const partial = (PROJECTION_PARTIAL_RESULT_STATUSES as readonly string[]).includes(input.status);
  if (partial !== (input.coverage !== undefined)) issues.push("coverage must be present exactly when status is planned-partial or applied-partial");
  if (input.coverage !== undefined) issues.push(...projectionCoverageIssues(input.coverage, input.files));
  if (partial) {
    // An incomplete projection is never an acceptance: it records no apply and signals no refresh.
    if (input.applyReceipt !== undefined) issues.push(`${input.status} status never carries applyReceipt`);
    if (input.refreshSignals.length > 0) issues.push(`${input.status} status carries no refreshSignals`);
  }
  const committedApply = input.applyReceipt !== undefined || input.status === "applied" || input.status === "applied-partial" || input.status === "applied-reconcile-required";
  for (const [index, action] of input.humanActions.entries()) {
    const prefix = `humanActions[${index}]`;
    if (!(PROJECTION_HUMAN_ACTION_REASON_CODES as readonly string[]).includes(action.reasonCode)) issues.push(`${prefix}.reasonCode is unsupported`);
    if ((action.reasonCode === "orphaned-document-review") !== (action.path !== undefined)) {
      issues.push(`${prefix}.path must be present exactly when reasonCode=orphaned-document-review`);
    }
    if (action.path !== undefined && !isRepoRelativePosixPath(action.path)) issues.push(`${prefix}.path must be a repository-relative POSIX path`);
  }
  const orphanReviewPaths = input.humanActions.flatMap((action) => action.reasonCode === "orphaned-document-review" && action.path !== undefined ? [action.path] : []);
  issues.push(...sortedUniqueIssues("humanActions[orphaned-document-review].path", orphanReviewPaths));
  if (orphanReviewPaths.some((path) => input.files.some((file) => file.path === path))) {
    issues.push("an orphaned-document-review path must not also be a files[] entry");
  }
  for (const [index, file] of input.files.entries()) {
    const prefix = `files[${index}]`;
    if (file.action === "create" && (file.preimageDigest !== null || file.outputDigest === null)) {
      issues.push(`${prefix} create requires null preimageDigest and non-null outputDigest`);
    }
    if (file.action === "delete" && (file.preimageDigest === null || file.outputDigest !== null)) {
      issues.push(`${prefix} delete requires non-null preimageDigest and null outputDigest`);
    }
    if (file.action === "update" && (file.preimageDigest === null || file.outputDigest === null || file.preimageDigest === file.outputDigest)) {
      issues.push(`${prefix} update requires two different non-null digests`);
    }
    if (file.action === "unchanged" && (file.preimageDigest === null || file.outputDigest === null || file.preimageDigest !== file.outputDigest)) {
      issues.push(`${prefix} unchanged requires equal non-null digests`);
    }
    if (file.preview !== undefined) issues.push(...projectionFilePreviewIssues(file, prefix));
  }
  const previewBytes = input.files.reduce((total, file) => total + (file.preview ? utf8ByteLength(file.preview.content) : 0), 0);
  if (previewBytes > PROJECTION_PREVIEW_TOTAL_MAX_BYTES) {
    issues.push(`files[].preview.content must not exceed ${PROJECTION_PREVIEW_TOTAL_MAX_BYTES} UTF-8 bytes in total`);
  }
  // The result does not carry its request mode; projectionResultRequestModeIssues binds a preview
  // to mode=plan. On the result alone, a committed apply (and so a persisted receipt) never carries one.
  if (input.files.some((file) => file.preview !== undefined) && committedApply) {
    issues.push("files[].preview is only allowed on a plan result, never on a committed apply");
  }
  if (input.priorCommittedApplies) {
    issues.push(...projectionPriorCommittedAppliesIssues(input.priorCommittedApplies, input.requestId));
  }
  if (input.freshness) issues.push(...projectionFreshnessIssues(input.freshness));
  if (input.architectureDebt) {
    issues.push(...projectionArchitectureDebtIssues(input.architectureDebt));
    if (committedApply) {
      issues.push("architectureDebt is only allowed on a check or plan result, never on a committed apply");
    }
  }
  if (input.changes) {
    issues.push(...projectionTargetChangesIssues(input.changes, input.files));
    if (committedApply) issues.push("changes is only allowed on a check or plan result, never on a committed apply");
    // A carried-forward target is blocked, by the same reasons its coverage entry names.
    for (const target of input.coverage?.blockedTargets ?? []) {
      const entry = input.changes.find((candidate) => candidate.targetId === target.targetId);
      if (!entry || entry.classification !== "blocked" || target.reasonCodes.some((code) => !entry.reasonCodes.includes(code))) {
        issues.push(`changes must classify the carried-forward target ${target.path} as blocked with its coverage reason codes`);
      }
    }
  }
  if (input.majorChangeAcceptance !== undefined) {
    if (input.majorChangeAcceptance !== "declined-unprovable-proof") issues.push("majorChangeAcceptance is unsupported");
    if (input.status !== "human-action-required"
      || !input.humanActions.some((action) => action.reasonCode === "unprovable-required-flow")
      || input.humanActions.some((action) => action.reasonCode === "unresolved-major-change")) {
      issues.push("majorChangeAcceptance requires human-action-required with unprovable-required-flow in place of unresolved-major-change");
    }
  }
  if (input.replayed !== undefined) {
    if (input.replayed !== true) issues.push("replayed must be true when present");
    if (!input.applyReceipt || (input.status !== "applied" && input.status !== "applied-reconcile-required")) {
      issues.push("replayed is only allowed on a committed apply result with applyReceipt");
    }
  }
  if ((input.replayed !== undefined) !== (input.written !== undefined)) issues.push("written must be present exactly when replayed is present");
  if (input.written !== undefined && typeof input.written !== "boolean") issues.push("written must be a boolean when present");
  const { receiptDigest, ...receiptPayload } = input;
  if (projectionResultReceiptDigest(receiptPayload) !== receiptDigest) issues.push("receiptDigest must match the canonical projection result payload");
  for (const [index, signal] of input.refreshSignals.entries()) {
    const prefix = `refreshSignals[${index}]`;
    if (signal.projectionReceiptDigest !== receiptDigest) issues.push(`${prefix}.projectionReceiptDigest must match receiptDigest`);
    if (signal.repository.repositoryId !== input.outputSnapshot.repositoryId) issues.push(`${prefix}.repositoryId must match outputSnapshot.repositoryId`);
    if (signal.worktree.workspaceId !== input.outputSnapshot.workspaceId) issues.push(`${prefix}.workspaceId must match outputSnapshot.workspaceId`);
    if (signal.worktree.headSha !== input.outputSnapshot.headSha) issues.push(`${prefix}.headSha must match outputSnapshot.headSha`);
    if (signal.worktree.worktreeDigest !== input.outputSnapshot.worktreeDigest) issues.push(`${prefix}.worktreeDigest must match outputSnapshot.worktreeDigest`);
  }
  return issues;
}

function projectionFilePreviewIssues(file: ProjectionFileResultV1, prefix: string): string[] {
  const preview = file.preview!;
  const issues: string[] = [];
  const expectedFormat: ProjectionFilePreviewFormat | undefined = file.action === "create"
    ? "body"
    : file.action === "update" || file.action === "delete" ? "unified-diff" : undefined;
  if (expectedFormat === undefined) issues.push(`${prefix}.preview is not allowed when action=${file.action}`);
  else if (preview.format !== expectedFormat) issues.push(`${prefix}.preview.format must be ${expectedFormat} when action=${file.action}`);
  if (typeof preview.content !== "string" || typeof preview.truncated !== "boolean"
    || !Number.isSafeInteger(preview.byteLength) || preview.byteLength < 0) {
    issues.push(`${prefix}.preview must carry string content, a boolean truncated flag and a non-negative integer byteLength`);
    return issues;
  }
  const contentBytes = utf8ByteLength(preview.content);
  if (contentBytes > PROJECTION_FILE_PREVIEW_MAX_BYTES) issues.push(`${prefix}.preview.content must not exceed ${PROJECTION_FILE_PREVIEW_MAX_BYTES} UTF-8 bytes`);
  if (preview.truncated ? contentBytes >= preview.byteLength : contentBytes !== preview.byteLength) {
    issues.push(`${prefix}.preview.truncated must be true exactly when content is shorter than byteLength`);
  }
  return issues;
}

export function projectionApplyLookupKey(input: {
  repositoryId: string;
  workspaceId: string;
  acceptedChange: AcceptedArchitectureChangeReferenceV1;
}): Sha256Digest {
  return digestJson({
    schemaVersion: "archcontext.projection-apply-lookup/v1",
    repositoryId: input.repositoryId,
    workspaceId: input.workspaceId,
    acceptedChange: input.acceptedChange
  } as unknown as Json) as Sha256Digest;
}

export function createProjectionApplyIdentity(input: {
  repositoryId: string;
  workspaceId: string;
  acceptedChange: AcceptedArchitectureChangeReferenceV1;
  changeSetId: string;
  idempotencyKey: string;
  files: ProjectionFileResultV1[];
  refreshSignals: ArchitectureRefreshSignalV2[];
}): ProjectionApplyIdentityV1 {
  const lookupKey = projectionApplyLookupKey(input);
  const ownedFilesDigest = digestJson(input.files as unknown as Json) as Sha256Digest;
  const refreshSignals = input.refreshSignals.map(({ projectionReceiptDigest: _receipt, ...signal }) => signal);
  const refreshSignalsDigest = digestJson(refreshSignals as unknown as Json) as Sha256Digest;
  const withoutApplyId = {
    schemaVersion: PROJECTION_APPLY_IDENTITY_SCHEMA_VERSION,
    lookupKey,
    repositoryId: input.repositoryId,
    workspaceId: input.workspaceId,
    acceptedChange: input.acceptedChange,
    semanticCommit: { changeSetId: input.changeSetId, idempotencyKey: input.idempotencyKey },
    ownedFilesDigest,
    refreshSignalsDigest
  };
  return {
    ...withoutApplyId,
    applyId: digestJson(withoutApplyId as unknown as Json) as Sha256Digest
  };
}

/** Readback carries the original accepted apply request, never caller-authored receipt data. */
export function projectionApplyReadbackRequestInvariantIssues(request: ProjectionRequestV1): string[] {
  const issues = projectionRequestInvariantIssues(request);
  const allowed = new Set(["schemaVersion", "requestId", "profile", "mode", "targets", "changedPaths", "expected", "acceptedChange"]);
  if (Object.keys(request).some((key) => !allowed.has(key))) issues.push("readback request contains unsupported fields");
  if (request.mode !== "apply" || !request.acceptedChange) issues.push("readback requires an accepted apply request");
  if (request.schemaVersion !== PROJECTION_REQUEST_SCHEMA_VERSION || request.profile !== "repo-harness/v1") issues.push("readback request protocol is invalid");
  if (typeof request.requestId !== "string"
    || request.targets.some((target) => !(PROJECTION_TARGETS as readonly string[]).includes(target))
    || request.changedPaths.some((path) => typeof path !== "string" || !isRepoRelativePosixPath(path))) issues.push("readback request fields are invalid");
  const expectedKeys = ["repositoryId", "workspaceId", "headSha", "worktreeDigest"];
  if (Object.keys(request.expected).some((key) => !expectedKeys.includes(key))
    || expectedKeys.some((key) => typeof request.expected[key as keyof ProjectionExpectedSnapshotV1] !== "string")
    || !request.expected.repositoryId || !request.expected.workspaceId
    || !/^[a-f0-9]{40}$/.test(request.expected.headSha)
    || !SHA256_DIGEST.test(request.expected.worktreeDigest)) issues.push("readback expected snapshot is invalid");
  if (request.acceptedChange && Object.keys(request.acceptedChange).some((key) => !["changeSetId", "eventId", "reasonCodes", "affectedNodeIds"].includes(key))) {
    issues.push("readback accepted change contains unsupported fields");
  }
  return issues;
}

/**
 * The readback request for a committed apply receipt, built only from what the receipt recorded:
 * its requestId, the recovery binding's targets, changedPaths and original expected snapshot, and
 * the identity's accepted change. Readback always takes `mode: "apply"`, also for an adopt receipt,
 * because the binding never records the mode. A caller that held only `acceptObservedMajorChange`
 * never had the accepted change, so `AC_PROJECTION_APPLY_COMMITTED` hands it this request (#278).
 * Undefined for a receipt without a recovery binding, which readback cannot prove.
 */
export function projectionApplyReadbackRequestFromReceipt(receipt: ProjectionApplyReceiptV1): ProjectionRequestV1 | undefined {
  const binding = receipt.recovery;
  if (!binding || binding.schemaVersion !== PROJECTION_APPLY_RECOVERY_BINDING_SCHEMA_VERSION) return undefined;
  return {
    schemaVersion: PROJECTION_REQUEST_SCHEMA_VERSION,
    requestId: receipt.result.requestId,
    profile: "repo-harness/v1",
    mode: "apply",
    targets: [...binding.targets],
    changedPaths: [...binding.changedPaths],
    expected: { ...binding.originalExpectedSnapshot },
    acceptedChange: {
      ...receipt.identity.acceptedChange,
      reasonCodes: [...receipt.identity.acceptedChange.reasonCodes],
      affectedNodeIds: [...receipt.identity.acceptedChange.affectedNodeIds]
    }
  };
}

export function projectionApplyAbsenceInvariantIssues(input: ProjectionApplyAbsenceV1, request: ProjectionRequestV1): string[] {
  const issues = projectionApplyReadbackRequestInvariantIssues(request);
  if (input.schemaVersion !== "archcontext.projection-apply-absence/v1") issues.push("absence schemaVersion is invalid");
  if (Object.keys(input).some((key) => !["schemaVersion", "requestId", "requestDigest", "lookupKey", "current", "absenceDigest"].includes(key))) issues.push("absence contains unsupported fields");
  const { absenceDigest, ...body } = input;
  if (absenceDigest !== digestJson(body as unknown as Json)) issues.push("absenceDigest must bind the complete absence result");
  if (input.requestId !== request.requestId || input.requestDigest !== digestJson(request as unknown as Json)) issues.push("absence request identity mismatch");
  if (digestJson(input.current as unknown as Json) !== digestJson(request.expected as unknown as Json)) issues.push("absence current snapshot differs from request");
  if (!request.acceptedChange || input.lookupKey !== projectionApplyLookupKey({
    repositoryId: request.expected.repositoryId, workspaceId: request.expected.workspaceId, acceptedChange: request.acceptedChange
  })) issues.push("absence lookup identity mismatch");
  return issues;
}

export function architectureRefreshSignalInvariantIssues(input: ArchitectureRefreshSignalV2, prefix = "signal"): string[] {
  const issues = [
    ...sortedUniqueIssues(`${prefix}.reasonCodes`, input.reasonCodes),
    ...sortedUniqueIssues(`${prefix}.affectedNodeIds`, input.affectedNodeIds),
    ...sortedUniqueIssues(`${prefix}.refreshTargets`, input.refreshTargets)
  ];
  if (input.acceptedChange) {
    issues.push(
      ...sortedUniqueIssues(`${prefix}.acceptedChange.reasonCodes`, input.acceptedChange.reasonCodes),
      ...sortedUniqueIssues(`${prefix}.acceptedChange.affectedNodeIds`, input.acceptedChange.affectedNodeIds)
    );
    if (input.acceptedChange.changeSetId.trim() === "") issues.push(`${prefix}.acceptedChange.changeSetId must not be empty`);
    if (input.acceptedChange.eventId.trim() === "") issues.push(`${prefix}.acceptedChange.eventId must not be empty`);
    if (input.acceptedChange.reasonCodes.join("\u0000") !== input.reasonCodes.join("\u0000")) {
      issues.push(`${prefix}.acceptedChange.reasonCodes must match signal reasonCodes`);
    }
    if (input.acceptedChange.affectedNodeIds.join("\u0000") !== input.affectedNodeIds.join("\u0000")) {
      issues.push(`${prefix}.acceptedChange.affectedNodeIds must match signal affectedNodeIds`);
    }
  }
  if (input.capabilities !== undefined) issues.push(...architectureCapabilityChangesIssues(input.capabilities, `${prefix}.capabilities`));
  if (input.reasonCodes.length === 0) issues.push(`${prefix}.reasonCodes must contain at least one reason`);
  if (input.affectedNodeIds.length === 0) issues.push(`${prefix}.affectedNodeIds must contain at least one node`);
  if (input.refreshTargets.length === 0) issues.push(`${prefix}.refreshTargets must contain at least one target`);
  if (input.cause === "unresolved-major-candidate" && input.mode !== "human-action-required") {
    issues.push(`${prefix}.unresolved-major-candidate requires human-action-required mode`);
  }
  if (input.cause !== "unresolved-major-candidate" && input.mode !== "refresh-required") {
    issues.push(`${prefix}.${input.cause} requires refresh-required mode`);
  }
  if (input.mode === "refresh-required" && !input.acceptedChange) {
    issues.push(`${prefix}.refresh-required requires acceptedChange`);
  }
  if (input.mode === "human-action-required" && input.acceptedChange) {
    issues.push(`${prefix}.human-action-required forbids acceptedChange`);
  }
  return issues;
}

/** Shape and canonical order of a per-capability major-change breakdown (#264). */
export function architectureCapabilityChangesIssues(input: readonly ArchitectureCapabilityChangeV1[], prefix = "capabilities"): string[] {
  const issues = sortedUniqueIssues(`${prefix}.capabilityId`, input.map((entry) => entry.capabilityId));
  if (input.length === 0) issues.push(`${prefix} must name at least one capability`);
  const reasons = new Set<string>(ARCHITECTURE_MAJOR_CHANGE_REASON_CODES);
  const facets = new Set<string>(ARCHITECTURE_SEMANTIC_FACETS);
  for (const [index, entry] of input.entries()) {
    const entryPrefix = `${prefix}[${index}]`;
    if (typeof entry.capabilityId !== "string" || entry.capabilityId.trim() === "") issues.push(`${entryPrefix}.capabilityId must not be empty`);
    issues.push(
      ...sortedUniqueIssues(`${entryPrefix}.reasonCodes`, entry.reasonCodes),
      ...sortedUniqueIssues(`${entryPrefix}.changedFacets`, entry.changedFacets)
    );
    const reason = entry.reasonCodes.find((code) => !reasons.has(code));
    if (reason !== undefined) issues.push(`${entryPrefix}.reasonCodes contains unsupported reason: ${reason}`);
    const facet = entry.changedFacets.find((name) => !facets.has(name));
    if (facet !== undefined) issues.push(`${entryPrefix}.changedFacets contains unsupported facet: ${facet}`);
    for (const field of ["proofStatusBefore", "proofStatusAfter"] as const) {
      const status = entry[field];
      if (status !== null && !isArchitectureCapabilityProofStatus(status)) issues.push(`${entryPrefix}.${field} must be null or a P1/P2 proof status`);
    }
    if (entry.proofStatusBefore === null && entry.proofStatusAfter === null) issues.push(`${entryPrefix} must exist before or after the change`);
    if ((entry.proofStatusBefore === null || entry.proofStatusAfter === null) && entry.changedFacets.length > 0) {
      issues.push(`${entryPrefix}.changedFacets must be empty for a capability present on one side only`);
    }
  }
  return issues;
}

export function isArchitectureCapabilityProofStatus(value: unknown): value is ArchitectureCapabilityProofStatusV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 2
    && (ARCHITECTURE_PROOF_P1_STATUSES as readonly unknown[]).includes(record.p1)
    && (ARCHITECTURE_PROOF_P2_STATUSES as readonly unknown[]).includes(record.p2);
}

// --- projection-recovery-validators ---
export function projectionApplyReceiptInvariantIssues(input: ProjectionApplyReceiptV1): string[] {
  const identity = createProjectionApplyIdentity({
    repositoryId: input.identity.repositoryId,
    workspaceId: input.identity.workspaceId,
    acceptedChange: input.identity.acceptedChange,
    changeSetId: input.identity.semanticCommit.changeSetId,
    idempotencyKey: input.identity.semanticCommit.idempotencyKey,
    files: input.result.files,
    refreshSignals: input.result.refreshSignals
  });
  const issues = projectionResultInvariantIssues(input.result);
  if (digestJson(identity as unknown as Json) !== digestJson(input.identity as unknown as Json)) {
    issues.push("projection apply identity must bind the committed files and original refresh signals");
  }
  if (input.result.status !== "applied") issues.push("projection apply receipt result status must be applied");
  // A partial projection is never accepted, so no receipt ever records one.
  if (input.result.coverage !== undefined) issues.push("projection apply receipt result must cover every target");
  if (!input.result.applyReceipt || digestJson(input.result.applyReceipt as unknown as Json) !== digestJson(input.identity as unknown as Json)) {
    issues.push("projection apply receipt result must carry the same apply identity");
  }
  if (input.recovery) issues.push(...projectionApplyRecoveryBindingInvariantIssues(input.recovery, input));
  return issues;
}

export function projectionApplyRecoveryBindingInvariantIssues(
  binding: ProjectionApplyRecoveryBindingV3,
  receipt?: ProjectionApplyReceiptV1
): string[] {
  const issues = [
    ...sortedUniqueIssues("recovery.targets", binding.targets),
    ...sortedUniqueIssues("recovery.changedPaths", binding.changedPaths)
  ];
  if (binding.schemaVersion !== PROJECTION_APPLY_RECOVERY_BINDING_SCHEMA_VERSION) {
    issues.push("recovery schemaVersion is invalid");
  }
  if (binding.targets.length === 0) issues.push("recovery targets must contain at least one projection target");
  if (binding.requestDigest !== undefined && !SHA256_DIGEST.test(binding.requestDigest)) issues.push("recovery requestDigest must be a SHA-256 digest");
  if (receipt) {
    if (binding.receiptDigest !== receipt.result.receiptDigest) {
      issues.push("recovery receiptDigest must match the committed result receiptDigest");
    }
    if (binding.originalExpectedSnapshot.repositoryId !== receipt.result.inputSnapshot.repositoryId
      || binding.originalExpectedSnapshot.workspaceId !== receipt.result.inputSnapshot.workspaceId
      || binding.originalExpectedSnapshot.headSha !== receipt.result.inputSnapshot.headSha
      || binding.originalExpectedSnapshot.worktreeDigest !== receipt.result.inputSnapshot.worktreeDigest) {
      issues.push("recovery originalExpectedSnapshot must match the committed input snapshot");
    }
    if (binding.rendererVersion !== receipt.result.outputSnapshot.rendererVersion
      || binding.layoutVersion !== receipt.result.outputSnapshot.layoutVersion
      || digestJson(binding.generatedFrom as unknown as Json) !== digestJson(receipt.result.outputSnapshot.generatedFrom as unknown as Json)) {
      issues.push("recovery renderer, layout, and code-facts provenance must match the committed output snapshot");
    }
    const expectedDigests = projectionApplyReceiptResultingDigests(receipt);
    if (!expectedDigests || digestJson(binding.expectedResultingDigests as unknown as Json) !== digestJson(expectedDigests as unknown as Json)) {
      issues.push("recovery expectedResultingDigests must match committed refresh signals");
    }
  }
  return issues;
}

export function projectionApplyReadbackResultDigest(input: Omit<ProjectionApplyReadbackResultV3, "readbackDigest">): Sha256Digest {
  return digestJson(input as unknown as Json) as Sha256Digest;
}

export function projectionApplyReadbackResultInvariantIssues(
  input: ProjectionApplyReadbackResultV3,
  request?: ProjectionRequestV1
): string[] {
  const issues = projectionApplyReceiptInvariantIssues(input.receipt);
  const { readbackDigest, ...body } = input;
  if (input.schemaVersion !== PROJECTION_APPLY_READBACK_RESULT_SCHEMA_VERSION) issues.push("readback schemaVersion is invalid");
  if (projectionApplyReadbackResultDigest(body) !== readbackDigest) issues.push("readbackDigest must bind the complete readback result");
  if (!/^[a-zA-Z0-9_.:-]+$/.test(input.requestId)) issues.push("readback requestId is invalid");
  for (const value of [input.requestDigest, input.current.ownedOutputDigest, input.current.fixedPointDigest]) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value)) issues.push("readback digest is invalid");
  }
  const receipt = input.receipt;
  if (receipt.schemaVersion !== PROJECTION_APPLY_RECEIPT_SCHEMA_VERSION) issues.push("readback receipt schemaVersion is invalid");
  const binding = receipt.recovery;
  if (!binding) return [...issues, "committed receipt lacks its original recovery binding"];
  for (const field of ["repositoryId", "workspaceId", "headSha", "worktreeDigest"] as const) {
    if (input.current.snapshot[field] !== binding.originalExpectedSnapshot[field]) issues.push(`readback current ${field} differs from approval`);
  }
  if (input.current.snapshot.generatedFrom?.codeFactsStatus !== "ready"
    || input.current.snapshot.rendererVersion !== binding.rendererVersion
    || input.current.snapshot.layoutVersion !== binding.layoutVersion
    || input.current.snapshot.projectionInputDigest !== receipt.result.outputSnapshot.projectionInputDigest
    || input.current.snapshot.codeFactsDigest !== receipt.result.outputSnapshot.codeFactsDigest
    || digestJson(input.current.snapshot.generatedFrom as unknown as Json) !== digestJson(binding.generatedFrom as unknown as Json)
    || digestJson(input.current.resultingDigests as unknown as Json) !== digestJson(binding.expectedResultingDigests as unknown as Json)
    || input.current.ownedOutputDigest !== binding.ownedOutputDigest) {
    issues.push("readback current state differs from committed recovery binding");
  }
  if (input.requestId !== receipt.result.requestId) issues.push("readback requestId differs from committed request");
  if (request) {
    issues.push(...projectionApplyReadbackRequestInvariantIssues(request));
    if (input.requestDigest !== digestJson(request as unknown as Json) || input.requestId !== request.requestId) issues.push("readback request identity mismatch");
    if (digestJson(request.expected as unknown as Json) !== digestJson(binding.originalExpectedSnapshot as unknown as Json)
      || digestJson(request.acceptedChange as unknown as Json) !== digestJson(receipt.identity.acceptedChange as unknown as Json)
      || digestJson(request.targets as unknown as Json) !== digestJson(binding.targets as unknown as Json)
      || digestJson(request.changedPaths as unknown as Json) !== digestJson(binding.changedPaths as unknown as Json)) {
      issues.push("readback request differs from committed approval binding");
    }
  }
  return issues;
}

export function projectionApplyRecoveryIntentInvariantIssues(input: ProjectionApplyRecoveryIntentV1): string[] {
  const issues: string[] = [];
  if (input.schemaVersion !== PROJECTION_APPLY_RECOVERY_INTENT_SCHEMA_VERSION) issues.push("recovery intent schemaVersion is invalid");
  if (!/^[a-zA-Z0-9_.:-]+$/.test(input.requestId)) issues.push("recovery intent requestId must use the stable identifier character set");
  if (input.profile !== "repo-harness/v1") issues.push("recovery intent profile is invalid");
  for (const field of ["lookupKey", "applyId"] as const) {
    if (!/^sha256:[a-f0-9]{64}$/.test(input.receipt[field])) issues.push(`recovery intent receipt.${field} must be a SHA-256 digest`);
  }
  return issues;
}

export function projectionApplyRecoveryProofDigest(input: Omit<ProjectionApplyRecoveryProofV3, "proofDigest" | "deliveryStatus">): Sha256Digest {
  return digestJson(input as unknown as Json) as Sha256Digest;
}

export function projectionApplyRecoveryProofInvariantIssues(input: ProjectionApplyRecoveryProofV3): string[] {
  const issues = [
    ...sortedUniqueIssues("acceptedChange.reasonCodes", input.acceptedChange.reasonCodes),
    ...sortedUniqueIssues("acceptedChange.affectedNodeIds", input.acceptedChange.affectedNodeIds)
  ];
  if (input.schemaVersion !== PROJECTION_APPLY_RECOVERY_PROOF_SCHEMA_VERSION) issues.push("recovery proof schemaVersion is invalid");
  if (!/^[a-zA-Z0-9_.:-]+$/.test(input.requestId)) issues.push("recovery proof requestId must use the stable identifier character set");
  if (input.current.snapshot.generatedFrom?.codeFactsStatus !== "ready") issues.push("recovery proof requires a ready current code-facts snapshot");
  const { proofDigest: _proofDigest, deliveryStatus: _deliveryStatus, ...payload } = input;
  if (projectionApplyRecoveryProofDigest(payload) !== input.proofDigest) {
    issues.push("recovery proofDigest must bind the semantic proof payload");
  }
  return issues;
}

export function projectionApplyRecoveryResultInvariantIssues(input: ProjectionApplyRecoveryResultV3): string[] {
  const issues = [
    ...projectionApplyRecoveryProofInvariantIssues(input.proof),
    ...input.refreshSignals.flatMap((signal, index) => architectureRefreshSignalInvariantIssues(signal, `refreshSignals[${index}]`)),
    ...sortedUniqueIssues("refreshSignals.signalId", input.refreshSignals.map((signal) => signal.signalId))
  ];
  if (input.schemaVersion !== PROJECTION_APPLY_RECOVERY_RESULT_SCHEMA_VERSION) {
    issues.push("recovery result schemaVersion is invalid");
  }
  if (input.proof.deliveryStatus === "already-delivered" && input.refreshSignals.length > 0) {
    issues.push("already-delivered recovery result cannot repeat refreshSignals");
  }
  for (const [index, signal] of input.refreshSignals.entries()) {
    const prefix = `refreshSignals[${index}]`;
    if (signal.projectionReceiptDigest !== input.proof.receipt.receiptDigest) {
      issues.push(`${prefix}.projectionReceiptDigest must match recovery proof receiptDigest`);
    }
    if (digestJson(signal.acceptedChange as unknown as Json) !== digestJson(input.proof.acceptedChange as unknown as Json)) {
      issues.push(`${prefix}.acceptedChange must match recovery proof approval`);
    }
    if (digestJson(signal.resultingDigests as unknown as Json) !== digestJson(input.proof.expectedResultingDigests as unknown as Json)) {
      issues.push(`${prefix}.resultingDigests must match recovery proof`);
    }
  }
  return issues;
}

/** The durable store uses this before delivery; it can validate immutable bindings but not re-render the current projection. */
export function projectionApplyRecoveryProofReceiptInvariantIssues(
  proof: ProjectionApplyRecoveryProofV3,
  receipt: ProjectionApplyReceiptV1
): string[] {
  const issues = [
    ...projectionApplyRecoveryProofInvariantIssues(proof),
    ...projectionApplyReceiptInvariantIssues(receipt)
  ];
  const binding = receipt.recovery;
  if (!binding) return [...issues, "committed projection receipt does not support semantic recovery"];
  if (proof.receipt.lookupKey !== receipt.identity.lookupKey
    || proof.receipt.applyId !== receipt.identity.applyId
    || proof.receipt.receiptDigest !== receipt.result.receiptDigest) {
    issues.push("recovery proof receipt identity must match the committed receipt");
  }
  if (digestJson(proof.acceptedChange as unknown as Json) !== digestJson(receipt.identity.acceptedChange as unknown as Json)
    || digestJson(proof.expectedResultingDigests as unknown as Json) !== digestJson(binding.expectedResultingDigests as unknown as Json)) {
    issues.push("recovery proof approval binding must match the committed receipt");
  }
  if (digestJson(proof.current.resultingDigests as unknown as Json) !== digestJson(binding.expectedResultingDigests as unknown as Json)
    || proof.current.ownedOutputDigest !== binding.ownedOutputDigest
    || proof.current.snapshot.rendererVersion !== binding.rendererVersion
    || proof.current.snapshot.layoutVersion !== binding.layoutVersion
    || digestJson(proof.current.snapshot.generatedFrom as unknown as Json) !== digestJson(binding.generatedFrom as unknown as Json)) {
    issues.push("recovery proof current state must match the committed recovery binding");
  }
  return issues;
}

function projectionApplyReceiptResultingDigests(receipt: ProjectionApplyReceiptV1): ArchitectureDigestSetV2 | undefined {
  const signals = receipt.result.refreshSignals;
  if (signals.length === 0) return undefined;
  const [first] = signals;
  return signals.every((signal) => digestJson(signal.resultingDigests as unknown as Json) === digestJson(first.resultingDigests as unknown as Json))
    ? first.resultingDigests
    : undefined;
}
