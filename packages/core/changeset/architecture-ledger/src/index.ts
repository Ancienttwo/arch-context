import { Buffer } from "node:buffer";
import {
  architectureEventHash,
  digestJson,
  type ArchitectureEventV1,
  type ArchitectureRepositoryIdentityV1,
  type ArchitectureWorktreeIdentityV1,
  type EvidenceBindingV1,
  type EvidenceLifecycleOperationV1,
  type EvidenceLifecycleTombstoneV1,
  type EvidenceItemV2,
  type EvidenceStateAtCursorV1,
  type Json,
  type RecommendationRunV1,
  type RecommendationV2,
  type RecommendationV3
} from "@archcontext/contracts";
import { parseJsonOrStableYaml } from "@archcontext/core/architecture-domain";

export const ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION = "archcontext.architecture-evidence-lifecycle/v2" as const;

export interface ArchitectureLedgerScope {
  repository: ArchitectureRepositoryIdentityV1;
  worktree: ArchitectureWorktreeIdentityV1;
}

export interface ArchitectureLedgerEntityRecord {
  entityId: string;
  kind: string;
  canonicalName: string;
  status: "active" | "planned" | "deprecated" | "removed";
  path?: string;
  summary?: string;
  metadata?: Record<string, Json>;
}

export interface ArchitectureLedgerRelationRecord {
  relationId: string;
  kind: string;
  sourceEntityId: string;
  targetEntityId: string;
  status: "active" | "planned" | "deprecated" | "removed";
  summary?: string;
  metadata?: Record<string, Json>;
}

export interface ArchitectureLedgerConstraintRecord {
  constraintId: string;
  kind: string;
  subjectId: string;
  status: "active" | "planned" | "deprecated" | "removed";
  severity?: "notice" | "warning" | "error" | "critical";
  summary?: string;
  metadata?: Record<string, Json>;
}

export type ArchitectureLedgerOperation =
  | { op: "upsert_entity"; entity: ArchitectureLedgerEntityRecord }
  | { op: "delete_entity"; entityId: string }
  | { op: "upsert_relation"; relation: ArchitectureLedgerRelationRecord }
  | { op: "delete_relation"; relationId: string }
  | { op: "upsert_constraint"; constraint: ArchitectureLedgerConstraintRecord }
  | { op: "delete_constraint"; constraintId: string };

export type RecommendationLedgerRecordV1 = RecommendationV2 | RecommendationV3;

export interface ArchitectureLedgerEventPayload {
  summary?: string;
  rationale?: string;
  title?: string;
  operations?: ArchitectureLedgerOperation[];
  evidenceItems?: EvidenceItemV2[];
  evidenceBindings?: EvidenceBindingV1[];
  evidenceOperations?: EvidenceLifecycleOperationV1[];
  recommendationRuns?: RecommendationRunV1[];
  recommendations?: RecommendationLedgerRecordV1[];
  projectionState?: Record<string, Json>;
  sourceCursors?: Record<string, Json>[];
  waivers?: Record<string, Json>[];
  feedback?: Record<string, Json>[];
}

export interface ArchitectureLedgerGraphState {
  entities: ArchitectureLedgerEntityRecord[];
  relations: ArchitectureLedgerRelationRecord[];
  constraints: ArchitectureLedgerConstraintRecord[];
}

export interface ArchitectureLedgerModelFile {
  path: string;
  body: string;
  digest?: string;
  schemaVersion?: string;
}

export interface ArchitectureLedgerYamlImportRecord {
  path: string;
  schemaVersion: string;
  targetKind: "entity" | "relation" | "constraint" | "evidence";
  targetId: string;
}

export interface ArchitectureLedgerYamlIgnoredFile {
  path: string;
  reasonCode: "generated-projection" | "empty-model-file";
}

export interface ArchitectureLedgerYamlUnsupportedFile {
  path: string;
  schemaVersion?: string;
  reasonCode: "unsupported-schema" | "parse-error" | "invalid-record";
  message: string;
}

export interface ArchitectureLedgerYamlImportPlan {
  schemaVersion: "archcontext.architecture-ledger-yaml-import-plan/v1";
  dryRun: true;
  event: ArchitectureEventV1;
  state: ArchitectureLedgerGraphState;
  graphDigest: string;
  sourceDigest: string;
  imported: ArchitectureLedgerYamlImportRecord[];
  ignoredFiles: ArchitectureLedgerYamlIgnoredFile[];
  unsupportedFiles: ArchitectureLedgerYamlUnsupportedFile[];
}

export interface ArchitectureLedgerYamlImportInput extends ArchitectureLedgerScope {
  files: ArchitectureLedgerModelFile[];
  previousEvidenceState: EvidenceStateAtCursorV1;
  createdAt: string;
  command?: string;
}

export interface ArchitectureLedgerAppendInput {
  writer: "runtime-daemon";
  events: ArchitectureEventV1[];
  faultAfterEvents?: number;
}

export interface ArchitectureLedgerAppendResult {
  appendedEvents: ArchitectureEventV1[];
  duplicateEvents: ArchitectureEventV1[];
  graphDigest: string;
  entityCount: number;
  relationCount: number;
  constraintCount: number;
}

export type ArchitectureBookSubjectKind = "entity" | "relation" | "constraint";

export interface ArchitectureBookBudgetInput {
  maxItems?: number;
  maxBytes?: number;
  explain?: boolean;
}

export interface ArchitectureBookBudgetReadback {
  maxItems: number;
  maxBytes: number;
  returnedItems: number;
  omittedItems: number;
  byteLength: number;
  truncated: boolean;
  reasonCodes: string[];
}

export interface ArchitectureBookSubjectRecord {
  kind: ArchitectureBookSubjectKind;
  id: string;
  label: string;
  status: string;
  summary?: string;
  path?: string;
  metadata?: Record<string, Json>;
  relation?: {
    kind: string;
    sourceEntityId: string;
    targetEntityId: string;
  };
  constraint?: {
    kind: string;
    subjectId: string;
    severity?: string;
  };
}

export type ArchitectureBookFtsMatchKind = "title" | "summary" | "rationale" | "evidence-summary" | "mixed";

export interface ArchitectureBookFtsMatch {
  targetKind: ArchitectureBookSubjectKind | "event" | "evidence" | "recommendation" | "adr";
  targetId: string;
  subjectId?: string;
  title?: string;
  summary?: string;
  matchKind: ArchitectureBookFtsMatchKind;
  score: number;
  reasonCodes: string[];
}

export interface ArchitectureBookSelectionSignal {
  source: "lexical" | "graph" | "recency" | "importance" | "evidence" | "fts";
  score: number;
  reasonCode: string;
  detail?: string;
}

export interface ArchitectureBookSelectionExplanation {
  schemaVersion: "archcontext.architecture-book-selection-explanation/v1";
  targetKind: ArchitectureBookSubjectKind | "recommendation";
  targetId: string;
  matchedTokens: string[];
  reasonCodes: string[];
  signals: ArchitectureBookSelectionSignal[];
  fallbackMatches?: ArchitectureBookFtsMatch[];
}

export interface ArchitectureBookScoredSubject extends ArchitectureBookSubjectRecord {
  score: number;
  scoreBreakdown: {
    taskRelevance: number;
    graphDistance: number;
    recency: number;
    declaredImportance: number;
    evidenceStrength: number;
    ftsFallback?: number;
  };
  explanation?: ArchitectureBookSelectionExplanation;
}

export interface ArchitectureBookQueryResult {
  schemaVersion: "archcontext.architecture-book-query/v1";
  query: string;
  graphDigest: string;
  results: ArchitectureBookScoredSubject[];
  budget: ArchitectureBookBudgetReadback;
  reasonCodes: string[];
}

export interface ArchitectureBookNeighborsResult {
  schemaVersion: "archcontext.architecture-book-neighbors/v1";
  id: string;
  depth: number;
  center?: ArchitectureBookSubjectRecord;
  nodes: (ArchitectureBookSubjectRecord & { distance: number })[];
  relations: (ArchitectureBookSubjectRecord & { distance: number })[];
  constraints: (ArchitectureBookSubjectRecord & { distance: number })[];
  budget: ArchitectureBookBudgetReadback;
  reasonCodes: string[];
}

export interface ArchitectureBookDiffChange {
  kind: ArchitectureBookSubjectKind;
  id: string;
  changeKind: "added" | "removed" | "changed";
  reasonCodes: string[];
  evidenceIds: string[];
  evidenceBindingIds: string[];
  before?: ArchitectureBookSubjectRecord;
  after?: ArchitectureBookSubjectRecord;
}

export interface ArchitectureBookDiffResult {
  schemaVersion: "archcontext.architecture-book-diff/v1";
  fromRef: string;
  toRef: string;
  fromGraphDigest: string;
  toGraphDigest: string;
  changes: ArchitectureBookDiffChange[];
  summary: {
    added: number;
    removed: number;
    changed: number;
  };
  budget: ArchitectureBookBudgetReadback;
  reasonCodes: string[];
}

export function architectureLedgerStateDigest(state: ArchitectureLedgerGraphState): string {
  return digestJson(canonicalArchitectureLedgerState(state) as unknown as Json);
}

export function architectureLedgerBookSubjects(state: ArchitectureLedgerGraphState): ArchitectureBookSubjectRecord[] {
  const subjects: ArchitectureBookSubjectRecord[] = [
    ...state.entities.map((entity) => ({
      kind: "entity" as const,
      id: entity.entityId,
      label: entity.canonicalName,
      status: entity.status,
      ...(entity.summary ? { summary: entity.summary } : {}),
      ...(entity.path ? { path: entity.path } : {}),
      ...(entity.metadata ? { metadata: entity.metadata } : {})
    })),
    ...state.relations.map((relation) => ({
      kind: "relation" as const,
      id: relation.relationId,
      label: `${relation.sourceEntityId} -> ${relation.targetEntityId}`,
      status: relation.status,
      ...(relation.summary ? { summary: relation.summary } : {}),
      ...(relation.metadata ? { metadata: relation.metadata } : {}),
      relation: {
        kind: relation.kind,
        sourceEntityId: relation.sourceEntityId,
        targetEntityId: relation.targetEntityId
      }
    })),
    ...state.constraints.map((constraint) => ({
      kind: "constraint" as const,
      id: constraint.constraintId,
      label: constraint.subjectId,
      status: constraint.status,
      ...(constraint.summary ? { summary: constraint.summary } : {}),
      ...(constraint.metadata ? { metadata: constraint.metadata } : {}),
      constraint: {
        kind: constraint.kind,
        subjectId: constraint.subjectId,
        ...(constraint.severity ? { severity: constraint.severity } : {})
      }
    }))
  ];
  return subjects.sort(compareBookSubjects);
}

export function queryArchitectureLedgerBook(input: ArchitectureBookBudgetInput & {
  state: ArchitectureLedgerGraphState;
  query?: string;
  events?: ArchitectureEventV1[];
  ftsMatches?: ArchitectureBookFtsMatch[];
}): ArchitectureBookQueryResult {
  const query = input.query?.trim() ?? "";
  const tokens = tokenizeBookQuery(query);
  const subjects = architectureLedgerBookSubjects(input.state);
  const ftsMatchesBySubject = bookFtsMatchesBySubject(subjects, input.ftsMatches ?? []);
  const baseScored = subjects.map((subject) => scoreBookSubject(subject, tokens, {
    ftsFallback: bookFtsFallbackScore(ftsMatchesBySubject.get(subject.id) ?? [])
  }));
  const seedSubjects = baseScored.filter((subject) => subject.scoreBreakdown.taskRelevance > 0 || (subject.scoreBreakdown.ftsFallback ?? 0) > 0);
  const graphDistanceScores = bookGraphDistanceScores(input.state, seedSubjects.length > 0 ? seedSubjects : subjects);
  const recencyScores = bookRecencyScores(input.events ?? []);
  const scored = subjects
    .map((subject) => {
      const ftsMatches = ftsMatchesBySubject.get(subject.id) ?? [];
      const scoredSubject = scoreBookSubject(subject, tokens, {
        graphDistance: graphDistanceScores.get(subject.id) ?? 0,
        recency: recencyScores.get(subject.id) ?? 0,
        ftsFallback: bookFtsFallbackScore(ftsMatches)
      });
      return input.explain ? { ...scoredSubject, explanation: explainBookSubject(scoredSubject, tokens, ftsMatches) } : scoredSubject;
    })
    .filter((subject) => tokens.length === 0 || subject.score > 0 || (subject.scoreBreakdown.ftsFallback ?? 0) > 0)
    .sort((left, right) => right.score - left.score || compareBookSubjects(left, right));
  const limited = applyArchitectureBookBudget(scored, input);
  return {
    schemaVersion: "archcontext.architecture-book-query/v1",
    query,
    graphDigest: architectureLedgerStateDigest(input.state),
    results: limited.items,
    budget: limited.budget,
    reasonCodes: limited.budget.reasonCodes
  };
}

export function queryArchitectureLedgerBookNeighbors(input: ArchitectureBookBudgetInput & {
  state: ArchitectureLedgerGraphState;
  id: string;
  depth?: number;
}): ArchitectureBookNeighborsResult {
  const depth = Math.max(0, Math.floor(input.depth ?? 1));
  const subjects = architectureLedgerBookSubjects(input.state);
  const center = subjects.find((subject) => subject.id === input.id);
  if (!center) {
    const limited = applyArchitectureBookBudget([], input);
    return {
      schemaVersion: "archcontext.architecture-book-neighbors/v1",
      id: input.id,
      depth,
      nodes: [],
      relations: [],
      constraints: [],
      budget: limited.budget,
      reasonCodes: ["subject-not-found"]
    };
  }

  const entityDistances = new Map<string, number>();
  const relationDistances = new Map<string, number>();
  const constraintDistances = new Map<string, number>();
  const queue: { entityId: string; distance: number }[] = [];
  const enqueueEntity = (entityId: string, distance: number) => {
    if (distance > depth) return;
    const existing = entityDistances.get(entityId);
    if (existing !== undefined && existing <= distance) return;
    entityDistances.set(entityId, distance);
    queue.push({ entityId, distance });
  };

  if (center.kind === "entity") {
    enqueueEntity(center.id, 0);
  } else if (center.relation) {
    relationDistances.set(center.id, 0);
    enqueueEntity(center.relation.sourceEntityId, Math.min(depth, 1));
    enqueueEntity(center.relation.targetEntityId, Math.min(depth, 1));
  } else if (center.constraint) {
    constraintDistances.set(center.id, 0);
    enqueueEntity(center.constraint.subjectId, Math.min(depth, 1));
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.distance >= depth) continue;
    for (const relation of input.state.relations) {
      if (relation.status === "removed") continue;
      if (relation.sourceEntityId !== current.entityId && relation.targetEntityId !== current.entityId) continue;
      const nextDistance = current.distance + 1;
      relationDistances.set(relation.relationId, Math.min(relationDistances.get(relation.relationId) ?? nextDistance, nextDistance));
      enqueueEntity(relation.sourceEntityId === current.entityId ? relation.targetEntityId : relation.sourceEntityId, nextDistance);
    }
    for (const constraint of input.state.constraints) {
      if (constraint.status === "removed" || constraint.subjectId !== current.entityId) continue;
      const nextDistance = current.distance + 1;
      constraintDistances.set(constraint.constraintId, Math.min(constraintDistances.get(constraint.constraintId) ?? nextDistance, nextDistance));
    }
  }

  const tagged = [
    ...subjects
      .filter((subject) => subject.kind === "entity" && entityDistances.has(subject.id))
      .map((subject) => ({ ...subject, distance: entityDistances.get(subject.id)! })),
    ...subjects
      .filter((subject) => subject.kind === "relation" && relationDistances.has(subject.id))
      .map((subject) => ({ ...subject, distance: relationDistances.get(subject.id)! })),
    ...subjects
      .filter((subject) => subject.kind === "constraint" && constraintDistances.has(subject.id))
      .map((subject) => ({ ...subject, distance: constraintDistances.get(subject.id)! }))
  ].sort((left, right) => left.distance - right.distance || compareBookSubjects(left, right));
  const limited = applyArchitectureBookBudget(tagged, input);
  return {
    schemaVersion: "archcontext.architecture-book-neighbors/v1",
    id: input.id,
    depth,
    center,
    nodes: limited.items.filter((subject) => subject.kind === "entity"),
    relations: limited.items.filter((subject) => subject.kind === "relation"),
    constraints: limited.items.filter((subject) => subject.kind === "constraint"),
    budget: limited.budget,
    reasonCodes: limited.budget.reasonCodes
  };
}

export function diffArchitectureLedgerBookStates(input: ArchitectureBookBudgetInput & {
  previousState: ArchitectureLedgerGraphState;
  nextState: ArchitectureLedgerGraphState;
  fromRef: string;
  toRef: string;
  events?: ArchitectureEventV1[];
}): ArchitectureBookDiffResult {
  const previous = new Map(architectureLedgerBookSubjects(input.previousState).map((subject) => [bookSubjectKey(subject), subject]));
  const next = new Map(architectureLedgerBookSubjects(input.nextState).map((subject) => [bookSubjectKey(subject), subject]));
  const evidenceLinks = bookEvidenceLinksBySubject(input.events ?? []);
  const changes: ArchitectureBookDiffChange[] = [];
  for (const [key, after] of next) {
    const before = previous.get(key);
    const links = evidenceLinks.get(after.id) ?? { evidenceIds: [], evidenceBindingIds: [] };
    if (!before) {
      changes.push({ kind: after.kind, id: after.id, changeKind: "added", reasonCodes: ["subject-added"], ...links, after });
      continue;
    }
    if (digestJson(before as unknown as Json) !== digestJson(after as unknown as Json)) {
      changes.push({ kind: after.kind, id: after.id, changeKind: "changed", reasonCodes: ["subject-changed"], ...links, before, after });
    }
  }
  for (const [key, before] of previous) {
    if (next.has(key)) continue;
    const links = evidenceLinks.get(before.id) ?? { evidenceIds: [], evidenceBindingIds: [] };
    changes.push({ kind: before.kind, id: before.id, changeKind: "removed", reasonCodes: ["subject-removed"], ...links, before });
  }
  changes.sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id) || left.changeKind.localeCompare(right.changeKind));
  const limited = applyArchitectureBookBudget(changes, input);
  return {
    schemaVersion: "archcontext.architecture-book-diff/v1",
    fromRef: input.fromRef,
    toRef: input.toRef,
    fromGraphDigest: architectureLedgerStateDigest(input.previousState),
    toGraphDigest: architectureLedgerStateDigest(input.nextState),
    changes: limited.items,
    summary: {
      added: changes.filter((change) => change.changeKind === "added").length,
      removed: changes.filter((change) => change.changeKind === "removed").length,
      changed: changes.filter((change) => change.changeKind === "changed").length
    },
    budget: limited.budget,
    reasonCodes: limited.budget.reasonCodes
  };
}

/**
 * Compiles Git-tracked `.archcontext/` YAML files into an in-memory architecture graph and
 * evidence snapshot with YAML remaining the sole declarative authority.
 */
export function planYamlToArchitectureLedgerImport(input: ArchitectureLedgerYamlImportInput): ArchitectureLedgerYamlImportPlan {
  const sourceDigest = architectureLedgerModelFilesDigest(input.files);
  const collected = collectYamlModelFacts(input.files, input.createdAt, {
    producer: "architecture-yaml-authority",
    command: input.command ?? "archctx explorer projection",
    inputDigest: sourceDigest
  });
  const state = stateFromOperations(collected.operations);
  const graphDigest = architectureLedgerStateDigest(state);
  const evidenceOperations = compileEvidenceLifecycleOperations(input.previousEvidenceState, {
    evidenceItems: collected.evidenceItems,
    evidenceBindings: collected.evidenceBindings
  });
  const baseEvent: ArchitectureEventV1 = {
    schemaVersion: "archcontext.architecture-event/v1",
    eventId: `architecture_event.yaml_import.${digestSuffix(sourceDigest)}`,
    eventType: "architecture.yaml.import",
    payloadVersion: evidenceOperations.length > 0
      ? ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION
      : "archcontext.architecture-ledger-yaml-import/v1",
    repository: input.repository,
    worktree: input.worktree,
    baseDigest: architectureLedgerStateDigest(emptyArchitectureLedgerState()),
    resultingDigest: graphDigest,
    headSha: input.worktree.headSha,
    actor: { kind: "migration", id: "archctx-yaml-authority" },
    source: "yaml_import",
    timestamp: input.createdAt,
    idempotencyKey: `architecture-yaml-import:${sourceDigest}`,
    provenance: {
      producer: "architecture-yaml-authority",
      command: input.command ?? "archctx explorer projection",
      inputDigest: sourceDigest
    },
    payload: {
      summary: "Compile Git-tracked ArchContext YAML into read-only graph and evidence state.",
      title: "YAML architecture compilation",
      operations: collected.operations,
      ...(evidenceOperations.length > 0 ? { evidenceOperations } : {}),
      sourceCursors: collected.sourceCursors
    } as unknown as Json,
    previousEventHash: null
  };
  const event: ArchitectureEventV1 = {
    ...baseEvent,
    eventHash: architectureEventHash(baseEvent)
  };
  return {
    schemaVersion: "archcontext.architecture-ledger-yaml-import-plan/v1",
    dryRun: true,
    event,
    state,
    graphDigest,
    sourceDigest,
    imported: collected.imported,
    ignoredFiles: collected.ignoredFiles,
    unsupportedFiles: collected.unsupportedFiles
  };
}

export function architectureLedgerModelFilesDigest(files: ArchitectureLedgerModelFile[]): string {
  return digestJson([...files].sort((left, right) => left.path.localeCompare(right.path)).map((file) => ({
    path: file.path,
    digest: modelFileDigest(file),
    schemaVersion: file.schemaVersion
  })) as unknown as Json);
}

export function architectureLedgerPayload(event: ArchitectureEventV1): ArchitectureLedgerEventPayload {
  assertRecord(event.payload, `event payload for ${event.eventId}`);
  const payload = event.payload as unknown as ArchitectureLedgerEventPayload;
  if (payload.operations !== undefined && !Array.isArray(payload.operations)) {
    throw new Error(`architecture-ledger-invalid-payload: operations must be an array for ${event.eventId}`);
  }
  if (payload.evidenceOperations !== undefined && !Array.isArray(payload.evidenceOperations)) {
    throw new Error(`architecture-ledger-invalid-payload: evidenceOperations must be an array for ${event.eventId}`);
  }
  if (payload.evidenceOperations && (payload.evidenceItems || payload.evidenceBindings)) {
    throw new Error(`architecture-ledger-invalid-payload: evidence lifecycle and legacy evidence cannot be mixed for ${event.eventId}`);
  }
  if (event.payloadVersion === ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION && (payload.evidenceItems || payload.evidenceBindings)) {
    throw new Error(`architecture-ledger-invalid-payload: lifecycle V2 forbids legacy evidence arrays for ${event.eventId}`);
  }
  if (payload.evidenceOperations && event.payloadVersion !== ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION) {
    throw new Error(`architecture-ledger-invalid-payload: evidence lifecycle requires ${ARCHITECTURE_EVIDENCE_LIFECYCLE_PAYLOAD_VERSION} for ${event.eventId}`);
  }
  return payload;
}

export function validateArchitectureLedgerEvent(event: ArchitectureEventV1): void {
  if (event.repository.repositoryId.length === 0 || event.repository.storageRepositoryId.length === 0) {
    throw new Error(`architecture-ledger-invalid-event: repository identity required for ${event.eventId}`);
  }
  if (event.worktree.workspaceId.length === 0 || event.worktree.storageWorkspaceId.length === 0 || event.worktree.headSha.length === 0) {
    throw new Error(`architecture-ledger-invalid-event: worktree identity required for ${event.eventId}`);
  }
  assertArchitectureLedgerPersistenceSafe(event.payload, `event.payload for ${event.eventId}`);
  if (event.extensions) assertArchitectureLedgerPersistenceSafe(event.extensions as unknown as Json, `event.extensions for ${event.eventId}`);
  assertArchitectureLedgerPersistenceSafe(event.provenance as unknown as Json, `event.provenance for ${event.eventId}`);
  const payload = architectureLedgerPayload(event);
  for (const operation of payload.operations ?? []) validateArchitectureLedgerOperation(operation, event.eventId);
  for (const operation of payload.evidenceOperations ?? []) validateEvidenceLifecycleOperation(operation, event.eventId);
}

export const ARCHITECTURE_LEDGER_MAX_PERSISTED_JSON_BYTES = 262_144;
const ARCHITECTURE_LEDGER_MAX_PERSISTED_STRING_BYTES = 8_192;
const ARCHITECTURE_LEDGER_MAX_PERSISTED_DEPTH = 32;
export const ARCHITECTURE_LEDGER_FORBIDDEN_RAW_KEYS: ReadonlySet<string> = new Set([
  "body",
  "diff",
  "patch",
  "rawsource",
  "sourcebody",
  "sourcecode",
  "rawdiff",
  "diffbody",
  "rawpatch",
  "patchbody",
  "prompt",
  "promptbody",
  "completion",
  "completionbody",
  "codegraphoutput",
  "fullcodegraphoutput",
  "webhookbody",
  "rawwebhook",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "privatekey",
  "accesstoken",
  "refreshtoken"
]);
const ARCHITECTURE_LEDGER_SAFE_SENSITIVE_KEY_SUFFIX = /(?:digest|id|ids|count|counts|ref|refs|path|paths|persisted)$/;
const ARCHITECTURE_LEDGER_FORBIDDEN_STRING_PATTERNS = [
  /diff --git /,
  /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
  /\b(?:api[_-]?key|secret|token|password|private[_-]?key)\s*[:=]\s*["']?[^\s"',;]{8,}/i
];

/** The size `assertArchitectureLedgerPersistenceSafe` holds against its persisted-JSON ceiling. */
export function architectureLedgerPersistedJsonBytes(value: Json): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function assertArchitectureLedgerPersistenceSafe(value: Json, label = "architecture-ledger-value"): void {
  if (architectureLedgerPersistedJsonBytes(value) > ARCHITECTURE_LEDGER_MAX_PERSISTED_JSON_BYTES) {
    throw new Error(`architecture-ledger-privacy-denied: persisted JSON exceeds size limit at ${label}`);
  }
  visit(value, label, 0);

  function visit(current: Json, path: string, depth: number): void {
    if (depth > ARCHITECTURE_LEDGER_MAX_PERSISTED_DEPTH) {
      throw new Error(`architecture-ledger-privacy-denied: persisted JSON exceeds depth limit at ${path}`);
    }
    if (typeof current === "string") {
      if (Buffer.byteLength(current, "utf8") > ARCHITECTURE_LEDGER_MAX_PERSISTED_STRING_BYTES) {
        throw new Error(`architecture-ledger-privacy-denied: persisted string exceeds size limit at ${path}`);
      }
      if (ARCHITECTURE_LEDGER_FORBIDDEN_STRING_PATTERNS.some((pattern) => pattern.test(current))) {
        throw new Error(`architecture-ledger-privacy-denied: forbidden raw or secret-shaped content at ${path}`);
      }
      return;
    }
    if (current === null || typeof current !== "object") return;
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    for (const [key, child] of Object.entries(current)) {
      const normalizedKey = key.replace(/[-_]/g, "").toLowerCase();
      if (
        ARCHITECTURE_LEDGER_FORBIDDEN_RAW_KEYS.has(normalizedKey)
        && !ARCHITECTURE_LEDGER_SAFE_SENSITIVE_KEY_SUFFIX.test(normalizedKey)
      ) {
        throw new Error(`architecture-ledger-privacy-denied: forbidden persisted field at ${path}.${key}`);
      }
      visit(child, `${path}.${key}`, depth + 1);
    }
  }
}

function stateFromOperations(operations: ArchitectureLedgerOperation[]): ArchitectureLedgerGraphState {
  return replayArchitectureLedgerEvents([{
    schemaVersion: "archcontext.architecture-event/v1",
    eventId: "architecture_event.synthetic_state",
    eventType: "architecture.synthetic.state",
    payloadVersion: "archcontext.architecture-ledger-yaml-import/v1",
    repository: { repositoryId: "repo.synthetic", storageRepositoryId: "repo.synthetic" },
    worktree: {
      workspaceId: "workspace.synthetic",
      storageWorkspaceId: "workspace.synthetic",
      branch: "synthetic",
      headSha: "synthetic",
      worktreeDigest: digestJson(operations as unknown as Json)
    },
    baseDigest: digestJson([] as unknown as Json),
    resultingDigest: digestJson(operations as unknown as Json),
    headSha: "synthetic",
    actor: { kind: "system", id: "archctx-yaml-synthetic-state" },
    source: "projection_reconcile",
    timestamp: "1970-01-01T00:00:00.000Z",
    idempotencyKey: "architecture-yaml-synthetic-state",
    provenance: {
      producer: "architecture-yaml-synthetic-state",
      command: "stateFromOperations",
      inputDigest: digestJson(operations as unknown as Json)
    },
    payload: { operations } as unknown as Json
  }]);
}

function compareBookSubjects(left: Pick<ArchitectureBookSubjectRecord, "kind" | "id">, right: Pick<ArchitectureBookSubjectRecord, "kind" | "id">): number {
  return left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id);
}

function tokenizeBookQuery(query: string): string[] {
  return uniqueSorted(query.toLowerCase().split(/[^a-z0-9_.-]+/).map((token) => token.trim()).filter(Boolean));
}

function scoreBookSubject(
  subject: ArchitectureBookSubjectRecord,
  tokens: string[],
  signals: { graphDistance?: number; recency?: number; ftsFallback?: number } = {}
): ArchitectureBookScoredSubject {
  const haystacks = {
    id: subject.id.toLowerCase(),
    label: subject.label.toLowerCase(),
    summary: (subject.summary ?? "").toLowerCase(),
    kind: subject.kind.toLowerCase(),
    path: (subject.path ?? "").toLowerCase()
  };
  let taskRelevance = tokens.length === 0 ? 1 : 0;
  for (const token of tokens) {
    if (haystacks.id === token) taskRelevance += 80;
    else if (haystacks.id.includes(token)) taskRelevance += 40;
    if (haystacks.label.includes(token)) taskRelevance += 25;
    if (haystacks.summary.includes(token)) taskRelevance += 15;
    if (haystacks.kind.includes(token)) taskRelevance += 5;
    if (haystacks.path.includes(token)) taskRelevance += 5;
  }
  const declaredImportance = bookImportanceScore(subject.metadata);
  const evidenceStrength = bookEvidenceStrengthScore(subject.metadata);
  const graphDistance = signals.graphDistance ?? 0;
  const recency = signals.recency ?? 0;
  const ftsFallback = signals.ftsFallback ?? 0;
  const score = taskRelevance + graphDistance + recency + declaredImportance + evidenceStrength + ftsFallback;
  return {
    ...subject,
    score,
    scoreBreakdown: {
      taskRelevance,
      graphDistance,
      recency,
      declaredImportance,
      evidenceStrength,
      ...(ftsFallback > 0 ? { ftsFallback } : {})
    }
  };
}

function explainBookSubject(subject: ArchitectureBookScoredSubject, tokens: string[], ftsMatches: ArchitectureBookFtsMatch[]): ArchitectureBookSelectionExplanation {
  const signals: ArchitectureBookSelectionSignal[] = [];
  const reasonCodes: string[] = [];
  const matchedTokens = matchedBookSubjectTokens(subject, tokens);
  if (tokens.length === 0) reasonCodes.push("empty-query-default-result");
  if (subject.scoreBreakdown.taskRelevance > 0 && tokens.length > 0) {
    reasonCodes.push("lexical-match");
    signals.push({
      source: "lexical",
      score: subject.scoreBreakdown.taskRelevance,
      reasonCode: "matched-query-token",
      detail: matchedTokens.join(", ")
    });
  }
  if (subject.scoreBreakdown.graphDistance > 0) {
    reasonCodes.push("graph-neighborhood-boost");
    signals.push({ source: "graph", score: subject.scoreBreakdown.graphDistance, reasonCode: "near-query-match" });
  }
  if (subject.scoreBreakdown.recency > 0) {
    reasonCodes.push("recent-ledger-change");
    signals.push({ source: "recency", score: subject.scoreBreakdown.recency, reasonCode: "recent-event-touched-subject" });
  }
  if (subject.scoreBreakdown.declaredImportance > 0) {
    reasonCodes.push("declared-importance");
    signals.push({ source: "importance", score: subject.scoreBreakdown.declaredImportance, reasonCode: "metadata-importance" });
  }
  if (subject.scoreBreakdown.evidenceStrength > 0) {
    reasonCodes.push("evidence-strength");
    signals.push({ source: "evidence", score: subject.scoreBreakdown.evidenceStrength, reasonCode: "metadata-evidence-strength" });
  }
  if ((subject.scoreBreakdown.ftsFallback ?? 0) > 0) {
    reasonCodes.push("fts-fallback-match");
    signals.push({
      source: "fts",
      score: subject.scoreBreakdown.ftsFallback ?? 0,
      reasonCode: "architecture-prose-match",
      detail: ftsMatches.map((match) => `${match.targetKind}:${match.targetId}`).sort().join(", ")
    });
  }
  return {
    schemaVersion: "archcontext.architecture-book-selection-explanation/v1",
    targetKind: subject.kind,
    targetId: subject.id,
    matchedTokens,
    reasonCodes: uniqueSorted(reasonCodes),
    signals,
    ...(ftsMatches.length > 0 ? { fallbackMatches: ftsMatches.slice(0, 3).sort(compareBookFtsMatches) } : {})
  };
}

function matchedBookSubjectTokens(subject: ArchitectureBookSubjectRecord, tokens: string[]): string[] {
  const haystack = [
    subject.id,
    subject.label,
    subject.summary ?? "",
    subject.kind,
    subject.path ?? ""
  ].join(" ").toLowerCase();
  return uniqueSorted(tokens.filter((token) => haystack.includes(token)));
}

function bookFtsMatchesBySubject(subjects: ArchitectureBookSubjectRecord[], matches: ArchitectureBookFtsMatch[]): Map<string, ArchitectureBookFtsMatch[]> {
  const subjectIds = new Set(subjects.map((subject) => subject.id));
  const bySubject = new Map<string, ArchitectureBookFtsMatch[]>();
  for (const match of matches) {
    const ids = uniqueSorted([
      ...(match.subjectId ? [match.subjectId] : []),
      ...(subjectIds.has(match.targetId) ? [match.targetId] : [])
    ]);
    for (const id of ids) {
      if (!subjectIds.has(id)) continue;
      const items = bySubject.get(id) ?? [];
      items.push(match);
      bySubject.set(id, items);
    }
  }
  return bySubject;
}

function bookFtsFallbackScore(matches: ArchitectureBookFtsMatch[]): number {
  return Math.min(30, matches.reduce((total, match) => total + Math.max(1, Math.floor(match.score)), 0));
}

function compareBookFtsMatches(left: ArchitectureBookFtsMatch, right: ArchitectureBookFtsMatch): number {
  return right.score - left.score
    || left.targetKind.localeCompare(right.targetKind)
    || left.targetId.localeCompare(right.targetId)
    || (left.subjectId ?? "").localeCompare(right.subjectId ?? "");
}

function bookGraphDistanceScores(state: ArchitectureLedgerGraphState, seeds: ArchitectureBookSubjectRecord[]): Map<string, number> {
  const maxDepth = 2;
  const entityDistances = new Map<string, number>();
  const relationDistances = new Map<string, number>();
  const constraintDistances = new Map<string, number>();
  const queue: { entityId: string; distance: number }[] = [];
  const enqueueEntity = (entityId: string, distance: number) => {
    if (distance > maxDepth) return;
    const existing = entityDistances.get(entityId);
    if (existing !== undefined && existing <= distance) return;
    entityDistances.set(entityId, distance);
    queue.push({ entityId, distance });
  };
  for (const seed of seeds) {
    if (seed.kind === "entity") enqueueEntity(seed.id, 0);
    else if (seed.relation) {
      relationDistances.set(seed.id, Math.min(relationDistances.get(seed.id) ?? 0, 0));
      enqueueEntity(seed.relation.sourceEntityId, 1);
      enqueueEntity(seed.relation.targetEntityId, 1);
    } else if (seed.constraint) {
      constraintDistances.set(seed.id, Math.min(constraintDistances.get(seed.id) ?? 0, 0));
      enqueueEntity(seed.constraint.subjectId, 1);
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.distance >= maxDepth) continue;
    for (const relation of state.relations) {
      if (relation.status === "removed") continue;
      if (relation.sourceEntityId !== current.entityId && relation.targetEntityId !== current.entityId) continue;
      const distance = current.distance + 1;
      relationDistances.set(relation.relationId, Math.min(relationDistances.get(relation.relationId) ?? distance, distance));
      enqueueEntity(relation.sourceEntityId === current.entityId ? relation.targetEntityId : relation.sourceEntityId, distance);
    }
    for (const constraint of state.constraints) {
      if (constraint.status === "removed" || constraint.subjectId !== current.entityId) continue;
      const distance = current.distance + 1;
      constraintDistances.set(constraint.constraintId, Math.min(constraintDistances.get(constraint.constraintId) ?? distance, distance));
    }
  }
  const scores = new Map<string, number>();
  for (const [id, distance] of entityDistances) scores.set(id, bookGraphDistanceScore(distance));
  for (const [id, distance] of relationDistances) scores.set(id, bookGraphDistanceScore(distance));
  for (const [id, distance] of constraintDistances) scores.set(id, bookGraphDistanceScore(distance));
  return scores;
}

function bookGraphDistanceScore(distance: number): number {
  if (distance <= 0) return 8;
  if (distance === 1) return 5;
  if (distance === 2) return 2;
  return 0;
}

function bookRecencyScores(events: ArchitectureEventV1[]): Map<string, number> {
  const scores = new Map<string, number>();
  const recent = events.slice(-20).reverse();
  recent.forEach((event, index) => {
    const score = Math.max(1, 10 - index);
    const payload = architectureLedgerPayload(event);
    const subjects = uniqueSorted((payload.operations ?? []).flatMap(affectedSubjectsForOperation));
    for (const subject of subjects) scores.set(subject, Math.max(scores.get(subject) ?? 0, score));
  });
  return scores;
}

function bookImportanceScore(metadata: Record<string, Json> | undefined): number {
  const value = String(metadata?.importance ?? metadata?.priority ?? "").toLowerCase();
  if (value === "critical" || value === "high") return 20;
  if (value === "medium") return 10;
  if (value === "low") return 2;
  return 0;
}

function bookEvidenceStrengthScore(metadata: Record<string, Json> | undefined): number {
  const value = String(metadata?.evidenceStrength ?? "").toLowerCase();
  if (value === "verified") return 12;
  if (value === "observed") return 8;
  if (value === "declared") return 4;
  return 0;
}

function applyArchitectureBookBudget<T>(
  items: T[],
  input: ArchitectureBookBudgetInput
): { items: T[]; budget: ArchitectureBookBudgetReadback } {
  const maxItems = Math.max(0, Math.floor(input.maxItems ?? 12));
  const maxBytes = Math.max(256, Math.floor(input.maxBytes ?? 12_288));
  const selected: T[] = [];
  let byteLength = 2;
  let omittedItems = 0;
  let hitItemBudget = false;
  let hitByteBudget = false;
  for (const item of items) {
    if (selected.length >= maxItems) {
      omittedItems += 1;
      hitItemBudget = true;
      continue;
    }
    const itemBytes = bookByteLength(item) + (selected.length === 0 ? 0 : 1);
    if (byteLength + itemBytes > maxBytes) {
      omittedItems += 1;
      hitByteBudget = true;
      continue;
    }
    selected.push(item);
    byteLength += itemBytes;
  }
  const reasonCodes = [
    ...(hitItemBudget ? ["item-budget-exceeded"] : []),
    ...(hitByteBudget ? ["byte-budget-exceeded"] : [])
  ];
  return {
    items: selected,
    budget: {
      maxItems,
      maxBytes,
      returnedItems: selected.length,
      omittedItems,
      byteLength,
      truncated: omittedItems > 0,
      reasonCodes
    }
  };
}

function bookByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function affectedSubjectsForOperation(operation: ArchitectureLedgerOperation): string[] {
  switch (operation.op) {
    case "upsert_entity":
      return [operation.entity.entityId];
    case "delete_entity":
      return [operation.entityId];
    case "upsert_relation":
      return [operation.relation.relationId, operation.relation.sourceEntityId, operation.relation.targetEntityId];
    case "delete_relation":
      return [operation.relationId];
    case "upsert_constraint":
      return [operation.constraint.constraintId, operation.constraint.subjectId];
    case "delete_constraint":
      return [operation.constraintId];
  }
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort();
}

function bookSubjectKey(subject: Pick<ArchitectureBookSubjectRecord, "kind" | "id">): string {
  return `${subject.kind}:${subject.id}`;
}

function bookEvidenceLinksBySubject(events: ArchitectureEventV1[]): Map<string, { evidenceIds: string[]; evidenceBindingIds: string[] }> {
  const bySubject = new Map<string, { evidenceIds: Set<string>; evidenceBindingIds: Set<string> }>();
  const record = (subjectId: string | undefined, link: { evidenceId?: string; evidenceBindingId?: string }) => {
    if (!subjectId) return;
    const existing = bySubject.get(subjectId) ?? { evidenceIds: new Set<string>(), evidenceBindingIds: new Set<string>() };
    if (link.evidenceId) existing.evidenceIds.add(link.evidenceId);
    if (link.evidenceBindingId) existing.evidenceBindingIds.add(link.evidenceBindingId);
    bySubject.set(subjectId, existing);
  };
  const evidenceState = replayArchitectureLedgerEvidenceState(events);
  for (const item of evidenceState.evidenceItems) {
    record(item.subject, { evidenceId: item.evidenceId });
    record(item.selector.id, { evidenceId: item.evidenceId });
  }
  for (const binding of evidenceState.evidenceBindings) {
    record(binding.target.id, { evidenceId: binding.evidenceId, evidenceBindingId: binding.bindingId });
  }
  return new Map([...bySubject.entries()].map(([subjectId, links]) => [
    subjectId,
    {
      evidenceIds: [...links.evidenceIds].sort(),
      evidenceBindingIds: [...links.evidenceBindingIds].sort()
    }
  ]));
}

function collectYamlModelFacts(files: ArchitectureLedgerModelFile[], createdAt: string, provenance: ArchitectureEventV1["provenance"]): {
  operations: ArchitectureLedgerOperation[];
  evidenceItems: EvidenceItemV2[];
  evidenceBindings: EvidenceBindingV1[];
  sourceCursors: Record<string, Json>[];
  imported: ArchitectureLedgerYamlImportRecord[];
  ignoredFiles: ArchitectureLedgerYamlIgnoredFile[];
  unsupportedFiles: ArchitectureLedgerYamlUnsupportedFile[];
} {
  const operations: ArchitectureLedgerOperation[] = [];
  const evidenceItems: EvidenceItemV2[] = [];
  const evidenceBindings: EvidenceBindingV1[] = [];
  const sourceCursors: Record<string, Json>[] = [];
  const imported: ArchitectureLedgerYamlImportRecord[] = [];
  const ignoredFiles: ArchitectureLedgerYamlIgnoredFile[] = [];
  const unsupportedFiles: ArchitectureLedgerYamlUnsupportedFile[] = [];

  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    const digest = modelFileDigest(file);
    if (file.body.trim().length === 0) {
      ignoredFiles.push({ path: file.path, reasonCode: "empty-model-file" });
      continue;
    }
    if (isGeneratedProjectionFile(file)) {
      ignoredFiles.push({ path: file.path, reasonCode: "generated-projection" });
      continue;
    }
    let value: Json;
    try {
      value = parseArchitectureLedgerYamlRecord(file);
    } catch (error) {
      unsupportedFiles.push({
        path: file.path,
        schemaVersion: file.schemaVersion,
        reasonCode: "parse-error",
        message: error instanceof Error ? error.message : String(error)
      });
      continue;
    }
    if (!isRecord(value)) {
      unsupportedFiles.push({
        path: file.path,
        schemaVersion: file.schemaVersion,
        reasonCode: "invalid-record",
        message: `${file.path}: expected object`
      });
      continue;
    }
    const schemaVersion = stringField(value, "schemaVersion") ?? file.schemaVersion ?? "";
    if (schemaVersion === "archcontext.generated/v1") {
      ignoredFiles.push({ path: file.path, reasonCode: "generated-projection" });
      continue;
    }
    sourceCursors.push({
      cursorId: `source.yaml.${digestSuffix(digest)}`,
      source: "model-store-yaml",
      path: file.path,
      schemaVersion,
      digest
    });
    let target: ReturnType<typeof yamlRecordToLedgerOperation>;
    try {
      target = yamlRecordToLedgerOperation(value, file.path, schemaVersion);
    } catch (error) {
      unsupportedFiles.push({
        path: file.path,
        schemaVersion,
        reasonCode: "invalid-record",
        message: error instanceof Error ? error.message : String(error)
      });
      continue;
    }
    if (!target) {
      if (isEvidenceOnlySchema(schemaVersion)) {
        const evidence = yamlEvidenceItem(file, schemaVersion, createdAt, provenance, declaredYamlSubject(value, file.path));
        evidenceItems.push(evidence);
        imported.push({ path: file.path, schemaVersion, targetKind: "evidence", targetId: evidence.subject });
        continue;
      }
      unsupportedFiles.push({
        path: file.path,
        schemaVersion,
        reasonCode: "unsupported-schema",
        message: `${file.path}: unsupported architecture YAML schema ${schemaVersion || "(missing schemaVersion)"}`
      });
      continue;
    }
    operations.push(target.operation);
    const evidence = yamlEvidenceItem(file, schemaVersion, createdAt, provenance, target.targetId);
    evidenceItems.push(evidence);
    evidenceBindings.push(yamlEvidenceBinding(evidence, target.targetKind, target.targetId, createdAt, provenance));
    imported.push({ path: file.path, schemaVersion, targetKind: target.targetKind, targetId: target.targetId });
  }

  return {
    operations: operations.sort((left, right) => operationKey(left).localeCompare(operationKey(right))),
    evidenceItems: evidenceItems.sort((left, right) => left.evidenceId.localeCompare(right.evidenceId)),
    evidenceBindings: evidenceBindings.sort((left, right) => left.bindingId.localeCompare(right.bindingId)),
    sourceCursors: sourceCursors.sort((left, right) => String(left.path).localeCompare(String(right.path))),
    imported: imported.sort((left, right) => left.path.localeCompare(right.path)),
    ignoredFiles: ignoredFiles.sort((left, right) => left.path.localeCompare(right.path)),
    unsupportedFiles: unsupportedFiles.sort((left, right) => left.path.localeCompare(right.path))
  };
}

function parseArchitectureLedgerYamlRecord(file: ArchitectureLedgerModelFile): Json {
  return parseJsonOrStableYaml(markdownFrontmatterBody(file.body) ?? file.body, file.path);
}

function markdownFrontmatterBody(body: string): string | undefined {
  const match = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match?.[1];
}

function yamlRecordToLedgerOperation(value: Record<string, Json>, path: string, schemaVersion: string): {
  operation: ArchitectureLedgerOperation;
  targetKind: "entity" | "relation" | "constraint";
  targetId: string;
} | undefined {
  if (schemaVersion === "archcontext.node/v2") {
    const entityId = requireStringField(value, "id", path);
    const entity: ArchitectureLedgerEntityRecord = {
      entityId,
      kind: requireStringField(value, "kind", path),
      canonicalName: requireStringField(value, "name", path),
      status: declaredStatus(value.status, path),
      summary: requireStringField(value, "summary", path),
      metadata: { declared: value }
    };
    return { operation: { op: "upsert_entity", entity }, targetKind: "entity", targetId: entityId };
  }
  if (schemaVersion === "archcontext.relation/v1") {
    const relationId = requireStringField(value, "id", path);
    const relation: ArchitectureLedgerRelationRecord = {
      relationId,
      kind: requireStringField(value, "kind", path),
      sourceEntityId: requireStringField(value, "source", path),
      targetEntityId: requireStringField(value, "target", path),
      status: "active",
      summary: requireStringField(value, "intent", path),
      metadata: { declared: value }
    };
    return { operation: { op: "upsert_relation", relation }, targetKind: "relation", targetId: relationId };
  }
  if (schemaVersion === "archcontext.cross-repo-relation/v1") {
    const relationId = requireStringField(value, "id", path);
    const source = repoScopedTarget(value.source, path, "source");
    const target = repoScopedTarget(value.target, path, "target");
    const relation: ArchitectureLedgerRelationRecord = {
      relationId,
      kind: requireStringField(value, "kind", path),
      sourceEntityId: source,
      targetEntityId: target,
      status: "active",
      summary: requireStringField(value, "intent", path),
      metadata: { declared: value }
    };
    return { operation: { op: "upsert_relation", relation }, targetKind: "relation", targetId: relationId };
  }
  if (schemaVersion === "archcontext.constraint/v1") {
    const constraintId = requireStringField(value, "id", path);
    const scope = requiredRecordField(value, "scope", path);
    const rule = requiredRecordField(value, "rule", path);
    const subjectId = firstStringArrayValue(scope.nodes) ?? firstStringArrayValue(scope.relations) ?? "repository";
    const constraint: ArchitectureLedgerConstraintRecord = {
      constraintId,
      kind: requireStringField(rule, "type", path),
      subjectId,
      status: "active",
      severity: requiredSeverity(value.severity, path),
      summary: requireStringField(value, "rationale", path),
      metadata: { declared: value }
    };
    return { operation: { op: "upsert_constraint", constraint }, targetKind: "constraint", targetId: constraintId };
  }
  return undefined;
}

function yamlEvidenceItem(
  file: ArchitectureLedgerModelFile,
  schemaVersion: string,
  createdAt: string,
  provenance: ArchitectureEventV1["provenance"],
  subject: string
): EvidenceItemV2 {
  const digest = modelFileDigest(file);
  const extensions: Record<string, Json> = {
    schemaVersion,
    sourcePath: file.path
  };
  if (subject !== file.path) extensions.declaredId = subject;
  return {
    schemaVersion: "archcontext.evidence-item/v2",
    evidenceId: `evidence.yaml.${digestSuffix(digest)}`,
    kind: "architecture-yaml-declaration",
    strength: "declared",
    polarity: "declaration",
    origin: "model-store-yaml",
    subject,
    selector: { kind: "path", id: file.path, path: file.path },
    summary: `${schemaVersion || "unknown schema"} ${subject} declared at ${file.path}`,
    coverage: { level: "complete", scope: file.path },
    supports: ["checkpoint", "complete"],
    provenance,
    createdAt,
    digest,
    extensions
  };
}

function yamlEvidenceBinding(
  evidence: EvidenceItemV2,
  targetKind: "entity" | "relation" | "constraint",
  targetId: string,
  createdAt: string,
  provenance: ArchitectureEventV1["provenance"]
): EvidenceBindingV1 {
  return {
    schemaVersion: "archcontext.evidence-binding/v1",
    bindingId: `binding.yaml.${digestSuffix(digestJson({ evidenceId: evidence.evidenceId, targetKind, targetId } as unknown as Json))}`,
    evidenceId: evidence.evidenceId,
    target: { kind: targetKind, id: targetId },
    bindingReason: "direct-selector",
    authorityEffect: "checkpoint-eligible",
    createdAt,
    provenance
  };
}

function modelFileDigest(file: ArchitectureLedgerModelFile): string {
  return file.digest ?? digestJson({ path: file.path, body: file.body } as unknown as Json);
}

function operationKey(operation: ArchitectureLedgerOperation): string {
  switch (operation.op) {
    case "upsert_entity":
      return `entity:${operation.entity.entityId}`;
    case "delete_entity":
      return `entity:${operation.entityId}`;
    case "upsert_relation":
      return `relation:${operation.relation.relationId}`;
    case "delete_relation":
      return `relation:${operation.relationId}`;
    case "upsert_constraint":
      return `constraint:${operation.constraint.constraintId}`;
    case "delete_constraint":
      return `constraint:${operation.constraintId}`;
  }
}

function isEvidenceOnlySchema(schemaVersion: string): boolean {
  return [
    "archcontext.manifest/v1",
    "archcontext.product/v1",
    "archcontext.policy/v1",
    "archcontext.practice/v1",
    "archcontext.decision/v1",
    "archcontext.adr/v1"
  ].includes(schemaVersion);
}

function isGeneratedProjectionFile(file: ArchitectureLedgerModelFile): boolean {
  return file.schemaVersion === "archcontext.generated/v1" ||
    file.path === ".archcontext/generated" ||
    file.path.startsWith(".archcontext/generated/") ||
    file.body.includes("Generated by ArchContext");
}

function requiredRecordField(value: Record<string, Json>, key: string, path: string): Record<string, Json> {
  const field = value[key];
  if (!isRecord(field)) throw new Error(`${path}: ${key} is required`);
  return field;
}

function firstStringArrayValue(value: Json | undefined): string | undefined {
  return Array.isArray(value) ? value.find((item): item is string => typeof item === "string" && item.length > 0) : undefined;
}

function requiredSeverity(value: Json | undefined, path: string): "notice" | "warning" | "error" | "critical" {
  const severity = severityField(value);
  if (!severity) throw new Error(`${path}: severity is required`);
  return severity;
}

function declaredYamlSubject(value: Record<string, Json>, path: string): string {
  const id = stringField(value, "id");
  if (id) return id;
  const product = value.product;
  if (isRecord(product)) {
    const productId = stringField(product, "id");
    if (productId) return productId;
  }
  return path;
}

function repoScopedTarget(value: Json | undefined, path: string, label: string): string {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    const repositoryId = requireStringField(value, "repositoryId", path);
    const nodeId = requireStringField(value, "nodeId", path);
    return `${repositoryId}::${nodeId}`;
  }
  throw new Error(`${path}: ${label} must be a string or repo-scoped target`);
}

function requireStringField(value: Record<string, Json>, key: string, path: string): string {
  const field = stringField(value, key);
  if (!field) throw new Error(`${path}: ${key} is required`);
  return field;
}

function stringField(value: Record<string, Json>, key: string): string | undefined {
  return typeof value[key] === "string" ? value[key] : undefined;
}

function declaredStatus(value: Json | undefined, path: string): "active" | "planned" | "deprecated" | "removed" {
  if (value === "active" || value === "planned" || value === "deprecated" || value === "removed") return value;
  throw new Error(`${path}: status is required`);
}

function severityField(value: Json | undefined): "notice" | "warning" | "error" | "critical" | undefined {
  return value === "notice" || value === "warning" || value === "error" || value === "critical" ? value : undefined;
}

function digestSuffix(digest: string): string {
  return digest.replace(/^sha256:/, "").slice(0, 16);
}

function isRecord(value: Json | undefined): value is Record<string, Json> {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

export function emptyArchitectureLedgerState(): ArchitectureLedgerGraphState {
  return { entities: [], relations: [], constraints: [] };
}

export function replayArchitectureLedgerEvents(events: ArchitectureEventV1[]): ArchitectureLedgerGraphState {
  const state = mutableState(emptyArchitectureLedgerState());
  for (const event of events) applyArchitectureLedgerEvent(state, event);
  return freezeState(state);
}

export function evidenceLifecycleValueDigest(value: EvidenceItemV2 | EvidenceBindingV1): string {
  return digestJson(value as unknown as Json);
}

export function emptyArchitectureLedgerEvidenceState(): EvidenceStateAtCursorV1 {
  const state = {
    schemaVersion: "archcontext.evidence-state-at-cursor/v1" as const,
    evidenceItems: [],
    evidenceBindings: [],
    tombstones: []
  };
  return { ...state, stateDigest: digestJson(state as unknown as Json) };
}

function compileEvidenceLifecycleOperations(
  previous: EvidenceStateAtCursorV1,
  next: { evidenceItems: EvidenceItemV2[]; evidenceBindings: EvidenceBindingV1[] }
): EvidenceLifecycleOperationV1[] {
  const previousItems = new Map(previous.evidenceItems.map((item) => [item.evidenceId, item]));
  const nextItems = new Map(next.evidenceItems.map((item) => [item.evidenceId, item]));
  const previousBindings = new Map(previous.evidenceBindings.map((binding) => [binding.bindingId, binding]));
  const nextBindings = new Map(next.evidenceBindings.map((binding) => [binding.bindingId, binding]));
  const operations: EvidenceLifecycleOperationV1[] = [];

  for (const bindingId of [...previousBindings.keys()].filter((id) => !nextBindings.has(id)).sort()) {
    const value = previousBindings.get(bindingId)!;
    operations.push({ target: "binding", action: "remove", bindingId, previousDigest: evidenceLifecycleValueDigest(value), reasonCode: "source-removed" });
  }
  for (const evidenceId of [...nextItems.keys()].sort()) {
    const value = nextItems.get(evidenceId)!;
    const current = previousItems.get(evidenceId);
    if (!current) operations.push({ target: "item", action: "create", evidenceId, value });
    else if (evidenceLifecycleValueDigest(current) !== evidenceLifecycleValueDigest(value)) {
      operations.push({ target: "item", action: "update", evidenceId, previousDigest: evidenceLifecycleValueDigest(current), value });
    }
  }
  for (const bindingId of [...nextBindings.keys()].sort()) {
    const value = nextBindings.get(bindingId)!;
    const current = previousBindings.get(bindingId);
    if (!current) operations.push({ target: "binding", action: "create", bindingId, value });
    else if (evidenceLifecycleValueDigest(current) !== evidenceLifecycleValueDigest(value)) {
      operations.push({ target: "binding", action: "update", bindingId, previousDigest: evidenceLifecycleValueDigest(current), value });
    }
  }
  for (const evidenceId of [...previousItems.keys()].filter((id) => !nextItems.has(id)).sort()) {
    const value = previousItems.get(evidenceId)!;
    operations.push({ target: "item", action: "remove", evidenceId, previousDigest: evidenceLifecycleValueDigest(value), reasonCode: "source-removed" });
  }
  return operations;
}

export function replayArchitectureLedgerEvidenceState(events: ArchitectureEventV1[]): EvidenceStateAtCursorV1 {
  const state = mutableArchitectureLedgerEvidenceState();
  for (const event of events) applyArchitectureLedgerEvidenceEventToMutableState(state, event);
  return freezeArchitectureLedgerEvidenceState(state);
}

function mutableArchitectureLedgerEvidenceState(previous?: EvidenceStateAtCursorV1) {
  return {
    items: new Map((previous?.evidenceItems ?? []).map((item) => [item.evidenceId, item])),
    bindings: new Map((previous?.evidenceBindings ?? []).map((binding) => [binding.bindingId, binding])),
    tombstones: new Map((previous?.tombstones ?? []).map((tombstone) => [`${tombstone.target}:${tombstone.id}`, tombstone]))
  };
}

function applyArchitectureLedgerEvidenceEventToMutableState(
  state: ReturnType<typeof mutableArchitectureLedgerEvidenceState>,
  event: ArchitectureEventV1
): void {
  const payload = architectureLedgerPayload(event);
  for (const item of payload.evidenceItems ?? []) applyLegacyEvidenceCreate(state.items, state.tombstones, "item", item.evidenceId, item, event.eventId);
  for (const binding of payload.evidenceBindings ?? []) {
    requireLiveEvidenceItem(state.items, binding.evidenceId, event.eventId);
    applyLegacyEvidenceCreate(state.bindings, state.tombstones, "binding", binding.bindingId, binding, event.eventId);
  }
  for (const operation of payload.evidenceOperations ?? []) {
    applyEvidenceLifecycleOperation(state, operation, event.eventId);
  }
}

function freezeArchitectureLedgerEvidenceState(
  state: ReturnType<typeof mutableArchitectureLedgerEvidenceState>
): EvidenceStateAtCursorV1 {
  const stateWithoutDigest = {
    schemaVersion: "archcontext.evidence-state-at-cursor/v1" as const,
    evidenceItems: [...state.items.values()].sort((left, right) => left.evidenceId.localeCompare(right.evidenceId)),
    evidenceBindings: [...state.bindings.values()].sort((left, right) => left.bindingId.localeCompare(right.bindingId)),
    tombstones: [...state.tombstones.values()].sort((left, right) => `${left.target}:${left.id}`.localeCompare(`${right.target}:${right.id}`))
  };
  return { ...stateWithoutDigest, stateDigest: digestJson(stateWithoutDigest as unknown as Json) };
}

function applyLegacyEvidenceCreate<T extends EvidenceItemV2 | EvidenceBindingV1>(
  live: Map<string, T>,
  tombstones: Map<string, EvidenceLifecycleTombstoneV1>,
  target: "item" | "binding",
  id: string,
  value: T,
  eventId: string
): void {
  if (tombstones.has(`${target}:${id}`)) throw evidenceLifecycleError("legacy-create-after-remove", target, id, eventId);
  const current = live.get(id);
  if (!current) {
    live.set(id, value);
    return;
  }
  if (evidenceLifecycleValueDigest(current) !== evidenceLifecycleValueDigest(value)) {
    throw evidenceLifecycleError("conflicting-legacy-create", target, id, eventId);
  }
}

function applyEvidenceLifecycleOperation(
  state: {
    items: Map<string, EvidenceItemV2>;
    bindings: Map<string, EvidenceBindingV1>;
    tombstones: Map<string, EvidenceLifecycleTombstoneV1>;
  },
  operation: EvidenceLifecycleOperationV1,
  eventId: string
): void {
  validateEvidenceLifecycleOperation(operation, eventId);
  if (operation.target === "item") {
    applyEvidenceItemLifecycleOperation(state, operation, eventId);
    return;
  }
  applyEvidenceBindingLifecycleOperation(state, operation, eventId);
}

function applyEvidenceItemLifecycleOperation(
  state: { items: Map<string, EvidenceItemV2>; bindings: Map<string, EvidenceBindingV1>; tombstones: Map<string, EvidenceLifecycleTombstoneV1> },
  operation: Extract<EvidenceLifecycleOperationV1, { target: "item" }>,
  eventId: string
): void {
  const tombstoneKey = `item:${operation.evidenceId}`;
  const current = state.items.get(operation.evidenceId);
  if (operation.action === "create") {
    if (current || state.tombstones.has(tombstoneKey)) throw evidenceLifecycleError("create-requires-unused-id", "item", operation.evidenceId, eventId);
    state.items.set(operation.evidenceId, operation.value);
    return;
  }
  if (!current) throw evidenceLifecycleError(`${operation.action}-requires-live-value`, "item", operation.evidenceId, eventId);
  const currentDigest = evidenceLifecycleValueDigest(current);
  if (currentDigest !== operation.previousDigest) throw evidenceLifecycleError("previous-digest-mismatch", "item", operation.evidenceId, eventId);
  if (operation.action === "update") {
    state.items.set(operation.evidenceId, operation.value);
    return;
  }
  if ([...state.bindings.values()].some((binding) => binding.evidenceId === operation.evidenceId)) {
    throw evidenceLifecycleError("remove-item-requires-no-live-bindings", "item", operation.evidenceId, eventId);
  }
  state.items.delete(operation.evidenceId);
  state.tombstones.set(tombstoneKey, {
    target: "item",
    id: operation.evidenceId,
    previousDigest: currentDigest,
    reasonCode: operation.reasonCode,
    removedByEventId: eventId
  });
}

function applyEvidenceBindingLifecycleOperation(
  state: { items: Map<string, EvidenceItemV2>; bindings: Map<string, EvidenceBindingV1>; tombstones: Map<string, EvidenceLifecycleTombstoneV1> },
  operation: Extract<EvidenceLifecycleOperationV1, { target: "binding" }>,
  eventId: string
): void {
  const tombstoneKey = `binding:${operation.bindingId}`;
  const current = state.bindings.get(operation.bindingId);
  if (operation.action === "create") {
    if (current || state.tombstones.has(tombstoneKey)) throw evidenceLifecycleError("create-requires-unused-id", "binding", operation.bindingId, eventId);
    requireLiveEvidenceItem(state.items, operation.value.evidenceId, eventId);
    state.bindings.set(operation.bindingId, operation.value);
    return;
  }
  if (!current) throw evidenceLifecycleError(`${operation.action}-requires-live-value`, "binding", operation.bindingId, eventId);
  const currentDigest = evidenceLifecycleValueDigest(current);
  if (currentDigest !== operation.previousDigest) throw evidenceLifecycleError("previous-digest-mismatch", "binding", operation.bindingId, eventId);
  if (operation.action === "update") {
    requireLiveEvidenceItem(state.items, operation.value.evidenceId, eventId);
    state.bindings.set(operation.bindingId, operation.value);
    return;
  }
  state.bindings.delete(operation.bindingId);
  state.tombstones.set(tombstoneKey, {
    target: "binding",
    id: operation.bindingId,
    previousDigest: currentDigest,
    reasonCode: operation.reasonCode,
    removedByEventId: eventId
  });
}

function requireLiveEvidenceItem(items: Map<string, EvidenceItemV2>, evidenceId: string, eventId: string): void {
  if (!items.has(evidenceId)) throw evidenceLifecycleError("binding-requires-live-evidence", "item", evidenceId, eventId);
}

function evidenceLifecycleError(reason: string, target: "item" | "binding", id: string, eventId: string): Error {
  return new Error(`architecture-ledger-evidence-lifecycle-${reason}: ${target}:${id} at ${eventId}`);
}

function validateArchitectureLedgerOperation(operation: ArchitectureLedgerOperation, eventId: string): void {
  if (!operation || typeof operation !== "object" || !("op" in operation)) {
    throw new Error(`architecture-ledger-invalid-operation: ${eventId}`);
  }
  switch (operation.op) {
    case "upsert_entity":
      requireNonEmpty(operation.entity.entityId, "entity.entityId", eventId);
      requireNonEmpty(operation.entity.kind, "entity.kind", eventId);
      requireNonEmpty(operation.entity.canonicalName, "entity.canonicalName", eventId);
      requireActiveStatus(operation.entity.status, eventId);
      return;
    case "delete_entity":
      requireNonEmpty(operation.entityId, "entityId", eventId);
      return;
    case "upsert_relation":
      requireNonEmpty(operation.relation.relationId, "relation.relationId", eventId);
      requireNonEmpty(operation.relation.sourceEntityId, "relation.sourceEntityId", eventId);
      requireNonEmpty(operation.relation.targetEntityId, "relation.targetEntityId", eventId);
      requireActiveStatus(operation.relation.status, eventId);
      return;
    case "delete_relation":
      requireNonEmpty(operation.relationId, "relationId", eventId);
      return;
    case "upsert_constraint":
      requireNonEmpty(operation.constraint.constraintId, "constraint.constraintId", eventId);
      requireNonEmpty(operation.constraint.subjectId, "constraint.subjectId", eventId);
      requireActiveStatus(operation.constraint.status, eventId);
      return;
    case "delete_constraint":
      requireNonEmpty(operation.constraintId, "constraintId", eventId);
      return;
  }
}

function validateEvidenceLifecycleOperation(operation: EvidenceLifecycleOperationV1, eventId: string): void {
  if (!operation || typeof operation !== "object" || !("target" in operation) || !("action" in operation)) {
    throw new Error(`architecture-ledger-invalid-evidence-operation: ${eventId}`);
  }
  if (operation.action !== "create" && operation.action !== "update" && operation.action !== "remove") {
    throw new Error(`architecture-ledger-invalid-evidence-operation: unsupported action for ${eventId}`);
  }
  if (operation.target === "item") {
    requireNonEmpty(operation.evidenceId, "evidenceId", eventId);
    if (operation.action === "create" || operation.action === "update") {
      if (!operation.value || typeof operation.value !== "object") {
        throw new Error(`architecture-ledger-invalid-evidence-operation: item value required for ${eventId}`);
      }
      if (operation.value.evidenceId !== operation.evidenceId) {
        throw new Error(`architecture-ledger-invalid-evidence-operation: evidenceId mismatch for ${eventId}`);
      }
    }
  } else if (operation.target === "binding") {
    requireNonEmpty(operation.bindingId, "bindingId", eventId);
    if (operation.action === "create" || operation.action === "update") {
      if (!operation.value || typeof operation.value !== "object") {
        throw new Error(`architecture-ledger-invalid-evidence-operation: binding value required for ${eventId}`);
      }
      if (operation.value.bindingId !== operation.bindingId) {
        throw new Error(`architecture-ledger-invalid-evidence-operation: bindingId mismatch for ${eventId}`);
      }
    }
  } else {
    throw new Error(`architecture-ledger-invalid-evidence-operation: unsupported target for ${eventId}`);
  }
  if (operation.action === "update" || operation.action === "remove") {
    requireNonEmpty(operation.previousDigest, "previousDigest", eventId);
  }
  if (operation.action === "remove") requireNonEmpty(operation.reasonCode, "reasonCode", eventId);
}

function applyArchitectureLedgerEvent(state: MutableArchitectureLedgerState, event: ArchitectureEventV1): void {
  const payload = architectureLedgerPayload(event);
  for (const operation of payload.operations ?? []) {
    switch (operation.op) {
      case "upsert_entity":
        state.entities.set(operation.entity.entityId, normalizeEntity(operation.entity));
        break;
      case "delete_entity":
        state.entities.delete(operation.entityId);
        for (const [relationId, relation] of state.relations) {
          if (relation.sourceEntityId === operation.entityId || relation.targetEntityId === operation.entityId) state.relations.delete(relationId);
        }
        break;
      case "upsert_relation":
        state.relations.set(operation.relation.relationId, normalizeRelation(operation.relation));
        break;
      case "delete_relation":
        state.relations.delete(operation.relationId);
        break;
      case "upsert_constraint":
        state.constraints.set(operation.constraint.constraintId, normalizeConstraint(operation.constraint));
        break;
      case "delete_constraint":
        state.constraints.delete(operation.constraintId);
        break;
    }
  }
}

function canonicalArchitectureLedgerState(state: ArchitectureLedgerGraphState): ArchitectureLedgerGraphState {
  return {
    entities: [...state.entities].map(normalizeEntity).sort((left, right) => left.entityId.localeCompare(right.entityId)),
    relations: [...state.relations].map(normalizeRelation).sort((left, right) => left.relationId.localeCompare(right.relationId)),
    constraints: [...state.constraints].map(normalizeConstraint).sort((left, right) => left.constraintId.localeCompare(right.constraintId))
  };
}

interface MutableArchitectureLedgerState {
  entities: Map<string, ArchitectureLedgerEntityRecord>;
  relations: Map<string, ArchitectureLedgerRelationRecord>;
  constraints: Map<string, ArchitectureLedgerConstraintRecord>;
}

function mutableState(state: ArchitectureLedgerGraphState): MutableArchitectureLedgerState {
  return {
    entities: new Map(state.entities.map((entity) => [entity.entityId, normalizeEntity(entity)])),
    relations: new Map(state.relations.map((relation) => [relation.relationId, normalizeRelation(relation)])),
    constraints: new Map(state.constraints.map((constraint) => [constraint.constraintId, normalizeConstraint(constraint)]))
  };
}

function freezeState(state: MutableArchitectureLedgerState): ArchitectureLedgerGraphState {
  return canonicalArchitectureLedgerState({
    entities: [...state.entities.values()],
    relations: [...state.relations.values()],
    constraints: [...state.constraints.values()]
  });
}

function normalizeEntity(entity: ArchitectureLedgerEntityRecord): ArchitectureLedgerEntityRecord {
  return {
    entityId: entity.entityId,
    kind: entity.kind,
    canonicalName: entity.canonicalName,
    status: entity.status,
    ...(entity.path ? { path: entity.path } : {}),
    ...(entity.summary ? { summary: entity.summary } : {}),
    ...(entity.metadata ? { metadata: entity.metadata } : {})
  };
}

function normalizeRelation(relation: ArchitectureLedgerRelationRecord): ArchitectureLedgerRelationRecord {
  return {
    relationId: relation.relationId,
    kind: relation.kind,
    sourceEntityId: relation.sourceEntityId,
    targetEntityId: relation.targetEntityId,
    status: relation.status,
    ...(relation.summary ? { summary: relation.summary } : {}),
    ...(relation.metadata ? { metadata: relation.metadata } : {})
  };
}

function normalizeConstraint(constraint: ArchitectureLedgerConstraintRecord): ArchitectureLedgerConstraintRecord {
  return {
    constraintId: constraint.constraintId,
    kind: constraint.kind,
    subjectId: constraint.subjectId,
    status: constraint.status,
    ...(constraint.severity ? { severity: constraint.severity } : {}),
    ...(constraint.summary ? { summary: constraint.summary } : {}),
    ...(constraint.metadata ? { metadata: constraint.metadata } : {})
  };
}

function requireNonEmpty(value: string, label: string, eventId: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`architecture-ledger-invalid-operation: ${label} required for ${eventId}`);
  }
}

function requireActiveStatus(value: string, eventId: string): void {
  if (!["active", "planned", "deprecated", "removed"].includes(value)) {
    throw new Error(`architecture-ledger-invalid-operation: invalid status for ${eventId}`);
  }
}

function assertRecord(value: Json, label: string): asserts value is { [key: string]: Json } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`architecture-ledger-invalid-payload: ${label} must be an object`);
  }
}
