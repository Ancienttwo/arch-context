import { nativeNodeSource, normalizeNativeModel, type NativeModel } from "./native-model";
import {
  ARCHITECTURE_FLOW_SELECTOR_CHECK_SCHEMA_VERSION,
  type ArchitectureFlowEvidenceSelectorV1,
  type ArchitectureFlowSelectorCheckV2,
  type ArchitectureFlowSelectorProofStatus,
  type ArchitectureFlowStepV1,
  type ArchitectureFlowV1,
  type ArchitectureNodeSourceV2,
  type Json
} from "@archcontext/contracts";

export type SemanticProofStatus = "proven" | "not-applicable" | "unprovable";

export interface SemanticArchitectureNode {
  id: string;
  kind: string;
  name: string;
  parent?: string;
  source?: ArchitectureNodeSourceV2;
}

export interface SemanticArchitectureRelation {
  id: string;
  kind: string;
  source: string;
  target: string;
  intent: string;
}

export interface ArchitectureSelectorEvidenceV1 {
  nodeId: string;
  entrypointId: string;
  sourcePath: string;
  sourceSymbol: string;
  sinkId: string;
  sinkPath: string;
  sinkSymbol: string;
  matched: boolean;
  /** More than one indexed source or exact sink identity matched the selector. */
  ambiguous?: boolean;
  truncated: boolean;
  callSites: Array<{ path: string; line?: number }>;
  /**
   * `calls` edges to the exact sink that the producer rejected as false built-in edges: the sink
   * carries a runtime built-in name and the source file does not import the sink file. They never
   * prove the selector. Present only when a call was rejected.
   */
  rejectedBuiltinCallSites?: Array<{ path: string; line?: number }>;
  /**
   * `references` edges from the source to the exact sink (wiring by value). They never prove the
   * selector. Present only when no call proves it.
   */
  referenceSites?: Array<{ path: string; line?: number }>;
}

export interface SemanticProofDiagnostic {
  code:
    | "capability-node-missing"
    | "parent-node-missing"
    | "semantic-edge-missing"
    | "flow-missing"
    | "flow-capability-mismatch"
    | "participant-node-missing"
    | "participant-id-duplicate"
    | "participant-reference-missing"
    | "relation-binding-missing"
    | "selector-declaration-missing"
    | "selector-declaration-ambiguous"
    | "selector-evidence-missing"
    | "selector-evidence-ambiguous"
    | "selector-evidence-truncated"
    | "selector-evidence-unmatched"
    | "outcome-kind-missing"
    | "terminal-participant-missing";
  flowId?: string;
  stepId?: string;
  detail: string;
}

export interface SemanticP1NodeAst {
  id: string;
  label: string;
  kind: string;
}

export interface SemanticP1EdgeAst {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface SemanticP1Proof {
  status: Exclude<SemanticProofStatus, "not-applicable">;
  nodes: SemanticP1NodeAst[];
  edges: SemanticP1EdgeAst[];
  diagnostics: SemanticProofDiagnostic[];
}

export interface SemanticP2DiagramAst {
  flowId: string;
  name: string;
  participants: Array<{ id: string; label: string }>;
  steps: ArchitectureFlowStepV1[];
  outcomes: Array<{
    id: string;
    kind: "success" | "error";
    label: string;
    steps: ArchitectureFlowStepV1[];
    terminal: { participant: string; label: string };
  }>;
}

export interface SemanticP2Proof {
  status: SemanticProofStatus;
  rationale?: string;
  diagrams: SemanticP2DiagramAst[];
  diagnostics: SemanticProofDiagnostic[];
}

export interface SemanticCapabilityProof {
  capabilityId: string;
  p1: SemanticP1Proof;
  p2: SemanticP2Proof;
  evidenceCoverage: {
    requiredSelectors: number;
    provenSelectors: number;
    unboundSelectors: string[];
  };
}

export interface SemanticCapabilityProofInput {
  capabilityId: string;
  nodes: SemanticArchitectureNode[];
  relations: SemanticArchitectureRelation[];
  flows: ArchitectureFlowV1[];
  evidence: ArchitectureSelectorEvidenceV1[];
}

export function compileSemanticCapabilityProof(input: SemanticCapabilityProofInput): SemanticCapabilityProof {
  const nodesById = uniqueById(input.nodes, "architecture node");
  const capability = nodesById.get(input.capabilityId);
  const capabilityFlows = input.flows.filter((flow) => flow.capabilityId === input.capabilityId)
    .sort((left, right) => left.id.localeCompare(right.id));
  const foreignFlow = input.flows.find((flow) => flow.id.startsWith(`flow.${input.capabilityId.slice("capability.".length)}.`)
    && flow.capabilityId !== input.capabilityId);
  const p2Diagnostics: SemanticProofDiagnostic[] = [];
  if (foreignFlow) {
    p2Diagnostics.push({
      code: "flow-capability-mismatch",
      flowId: foreignFlow.id,
      detail: `${foreignFlow.id} names this capability but declares ${foreignFlow.capabilityId}`
    });
  }

  const requiredFlows = capabilityFlows.filter((flow) => flow.applicability === "required");
  const notApplicableFlows = capabilityFlows.filter((flow) => flow.applicability === "not-applicable");
  const requiredSelectorKeys: string[] = [];
  const provenSelectorKeys = new Set<string>();
  const diagrams: SemanticP2DiagramAst[] = [];

  if (!capability) {
    p2Diagnostics.push({ code: "capability-node-missing", detail: `missing ${input.capabilityId}` });
  }
  if (capabilityFlows.length === 0) {
    p2Diagnostics.push({ code: "flow-missing", detail: `no ArchitectureFlowV1 declares ${input.capabilityId}` });
  }

  for (const flow of requiredFlows) {
    const flowDiagnosticsStart = p2Diagnostics.length;
    const participantsById = new Map<string, { id: string; nodeId: string }>();
    for (const participant of flow.participants) {
      if (participantsById.has(participant.id)) {
        p2Diagnostics.push({ code: "participant-id-duplicate", flowId: flow.id, detail: `duplicate participant ${participant.id}` });
        continue;
      }
      participantsById.set(participant.id, participant);
      if (!nodesById.has(participant.nodeId)) {
        p2Diagnostics.push({ code: "participant-node-missing", flowId: flow.id, detail: `${participant.id} references ${participant.nodeId}` });
      }
    }

    const successCount = flow.outcomes.filter((outcome) => outcome.kind === "success").length;
    const errorCount = flow.outcomes.filter((outcome) => outcome.kind === "error").length;
    if (successCount === 0) p2Diagnostics.push({ code: "outcome-kind-missing", flowId: flow.id, detail: "success outcome missing" });
    if (errorCount === 0) p2Diagnostics.push({ code: "outcome-kind-missing", flowId: flow.id, detail: "error outcome missing" });

    const allSteps = [...flow.steps, ...flow.outcomes.flatMap((outcome) => outcome.steps)];
    for (const step of allSteps) {
      validateStep({
        flowId: flow.id,
        step,
        participantsById,
        nodesById,
        relations: input.relations,
        evidence: input.evidence,
        diagnostics: p2Diagnostics,
        requiredSelectorKeys,
        provenSelectorKeys
      });
    }
    for (const outcome of flow.outcomes) {
      if (!participantsById.has(outcome.terminal.participant)) {
        p2Diagnostics.push({
          code: "terminal-participant-missing",
          flowId: flow.id,
          detail: `${outcome.id} terminates at unknown participant ${outcome.terminal.participant}`
        });
      }
    }

    if (p2Diagnostics.length === flowDiagnosticsStart) {
      diagrams.push({
        flowId: flow.id,
        name: flow.name,
        participants: flow.participants.map((participant) => ({
          id: participant.id,
          label: nodesById.get(participant.nodeId)!.name
        })),
        steps: flow.steps,
        outcomes: flow.outcomes
      });
    }
  }

  const p2Status: SemanticProofStatus = p2Diagnostics.length > 0
    ? "unprovable"
    : requiredFlows.length > 0
      ? "proven"
      : notApplicableFlows.length > 0
        ? "not-applicable"
        : "unprovable";
  const p2: SemanticP2Proof = {
    status: p2Status,
    ...(p2Status === "not-applicable" ? { rationale: notApplicableFlows.map((flow) => flow.rationale).join("; ") } : {}),
    diagrams: p2Status === "proven" ? diagrams : [],
    diagnostics: p2Diagnostics
  };

  const p1 = compileSemanticP1Proof(input.capabilityId, input.nodes, input.relations, semanticP1Scope(input.capabilityId, input.nodes, requiredFlows));
  const unboundSelectors = [...new Set(requiredSelectorKeys.filter((key) => !provenSelectorKeys.has(key)))].sort();
  return {
    capabilityId: input.capabilityId,
    p1,
    p2,
    evidenceCoverage: {
      requiredSelectors: new Set(requiredSelectorKeys).size,
      provenSelectors: provenSelectorKeys.size,
      unboundSelectors
    }
  };
}

/** P1 binds declared participants whether or not CodeGraph can prove their P2 flow. */
export type SemanticP1ModelNode = Pick<SemanticArchitectureNode, "id" | "parent" | "name" | "kind">;

export function semanticP1Scope(capabilityId: string, nodes: SemanticP1ModelNode[], flows: ArchitectureFlowV1[]): Set<string> {
  const scopedNodeIds = descendantNodeIds(capabilityId, nodes);
  const known = new Set(nodes.map((node) => node.id));
  for (const flow of flows) {
    if (flow.capabilityId !== capabilityId || flow.applicability !== "required") continue;
    const participants = new Set<string>();
    for (const participant of flow.participants) {
      if (participants.has(participant.id)) continue;
      participants.add(participant.id);
      if (known.has(participant.nodeId)) scopedNodeIds.add(participant.nodeId);
    }
  }
  return scopedNodeIds;
}

export function compileSemanticP1Proof(
  capabilityId: string,
  nodes: SemanticP1ModelNode[],
  relations: SemanticArchitectureRelation[],
  scopedNodeIds: ReadonlySet<string>
): SemanticP1Proof {
  const nodesById = uniqueById(nodes, "architecture node");
  const p1Nodes = [...scopedNodeIds]
    .map((id) => nodesById.get(id))
    .filter((node): node is SemanticP1ModelNode => node !== undefined)
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((node) => ({ id: node.id, label: node.name, kind: node.kind }));
  const p1Edges = relations
    .filter((relation) => scopedNodeIds.has(relation.source) && scopedNodeIds.has(relation.target))
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((relation) => ({ id: relation.id, source: relation.source, target: relation.target, label: relation.intent }));
  const p1Diagnostics: SemanticProofDiagnostic[] = [];
  if (!nodesById.has(capabilityId)) p1Diagnostics.push({ code: "capability-node-missing", detail: `missing ${capabilityId}` });
  for (const node of nodes.filter((entry) => entry.parent && !nodesById.has(entry.parent))) {
    p1Diagnostics.push({ code: "parent-node-missing", detail: `${node.id} references ${node.parent}` });
  }
  if (p1Edges.length === 0) {
    p1Diagnostics.push({ code: "semantic-edge-missing", detail: `${capabilityId} has no declared in-scope relation` });
  }
  const p1Status = p1Diagnostics.length === 0 ? "proven" : "unprovable";
  return {
    status: p1Status,
    nodes: p1Status === "proven" ? p1Nodes : [],
    edges: p1Status === "proven" ? p1Edges : [],
    diagnostics: p1Diagnostics
  };
}

function validateStep(input: {
  flowId: string;
  step: ArchitectureFlowStepV1;
  participantsById: Map<string, { id: string; nodeId: string }>;
  nodesById: Map<string, SemanticArchitectureNode>;
  relations: SemanticArchitectureRelation[];
  evidence: ArchitectureSelectorEvidenceV1[];
  diagnostics: SemanticProofDiagnostic[];
  requiredSelectorKeys: string[];
  provenSelectorKeys: Set<string>;
}): void {
  const from = input.participantsById.get(input.step.from);
  const to = input.participantsById.get(input.step.to);
  if (!from || !to) {
    input.diagnostics.push({
      code: "participant-reference-missing",
      flowId: input.flowId,
      stepId: input.step.id,
      detail: `${input.step.from} -> ${input.step.to}`
    });
    return;
  }
  if (!input.relations.some((relation) => relation.source === from.nodeId && relation.target === to.nodeId)) {
    input.diagnostics.push({
      code: "relation-binding-missing",
      flowId: input.flowId,
      stepId: input.step.id,
      detail: `${from.nodeId} -> ${to.nodeId}`
    });
  }

  const selectorKey = evidenceSelectorKey(input.step.evidence);
  input.requiredSelectorKeys.push(selectorKey);
  const declarations = architectureSelectorDeclarations([...input.nodesById.values()])
    .filter((declaration) => declaration.key === selectorKey);
  if (declarations.length === 0) {
    input.diagnostics.push({ code: "selector-declaration-missing", flowId: input.flowId, stepId: input.step.id, detail: selectorKey });
    return;
  }
  if (declarations.length > 1) {
    input.diagnostics.push({ code: "selector-declaration-ambiguous", flowId: input.flowId, stepId: input.step.id, detail: selectorKey });
    return;
  }
  const status = architectureSelectorProofStatus(
    input.evidence.filter((entry) => evidenceSelectorKey(entry) === selectorKey && entry.nodeId === declarations[0].nodeId)
  );
  if (status !== "proven") {
    input.diagnostics.push({ code: SELECTOR_STATUS_DIAGNOSTICS[status], flowId: input.flowId, stepId: input.step.id, detail: selectorKey });
    return;
  }
  input.provenSelectorKeys.add(selectorKey);
}

const SELECTOR_STATUS_DIAGNOSTICS: Record<Exclude<ArchitectureFlowSelectorProofStatus, "proven">, SemanticProofDiagnostic["code"]> = {
  "ambiguous-symbol": "selector-evidence-ambiguous",
  "evidence-missing": "selector-evidence-missing",
  "evidence-truncated": "selector-evidence-truncated",
  "false-builtin-call": "selector-evidence-unmatched",
  "no-direct-call": "selector-evidence-unmatched",
  "only-references": "selector-evidence-unmatched"
};

/**
 * The single selector proof rule. `evidence` holds every entry measured for one selector of one
 * declaring node. The P2 flow proof and `archctx flows check` both read a selector through this
 * function, so the check can never disagree with a projection. Only `proven` binds a flow step.
 */
export function architectureSelectorProofStatus(evidence: readonly ArchitectureSelectorEvidenceV1[]): ArchitectureFlowSelectorProofStatus {
  if (evidence.length === 0) return "evidence-missing";
  if (evidence.length > 1 || evidence[0].ambiguous) return "ambiguous-symbol";
  if (evidence[0].truncated) return "evidence-truncated";
  if (evidence[0].matched && evidence[0].callSites.length > 0) return "proven";
  if ((evidence[0].rejectedBuiltinCallSites ?? []).length > 0) return "false-builtin-call";
  if ((evidence[0].referenceSites ?? []).length > 0) return "only-references";
  return "no-direct-call";
}

/**
 * Every declared selector with its proof status and the required-flow steps that use it, plus the
 * P2 proof of every capability that declares a flow, compiled exactly as a projection compiles it.
 * Nothing is rendered; the result is a pure function of the model and the evidence.
 */
export function checkSemanticFlowSelectors(input: {
  nodes: SemanticArchitectureNode[];
  relations: SemanticArchitectureRelation[];
  flows: ArchitectureFlowV1[];
  evidence: ArchitectureSelectorEvidenceV1[];
}): Pick<ArchitectureFlowSelectorCheckV2, "ok" | "summary" | "selectors" | "capabilities"> {
  const stepsByKey = new Map<string, Array<{ flowId: string; stepId: string }>>();
  for (const flow of [...input.flows].sort((left, right) => left.id.localeCompare(right.id))) {
    if (flow.applicability !== "required") continue;
    for (const step of [...flow.steps, ...flow.outcomes.flatMap((outcome) => outcome.steps)]) {
      const key = evidenceSelectorKey(step.evidence);
      stepsByKey.set(key, [...stepsByKey.get(key) ?? [], { flowId: flow.id, stepId: step.id }]);
    }
  }
  const selectors = input.nodes.flatMap((node) => (node.source?.entrypoints ?? []).flatMap((entrypoint) =>
    entrypoint.symbols.flatMap((source) => source.sinks.map((sink) => {
      const key = evidenceSelectorKey({ entrypointId: entrypoint.id, sourceSymbol: source.name, sinkId: sink.id });
      const evidence = input.evidence.filter((entry) => evidenceSelectorKey(entry) === key && entry.nodeId === node.id);
      const single = evidence.length === 1 ? evidence[0] : undefined;
      return {
        nodeId: node.id,
        entrypointId: entrypoint.id,
        sourcePath: entrypoint.path,
        sourceSymbol: source.name,
        sinkId: sink.id,
        sinkPath: sink.path,
        sinkSymbol: sink.symbol,
        status: architectureSelectorProofStatus(evidence),
        callSites: single?.callSites ?? [],
        referenceSites: single?.referenceSites ?? [],
        rejectedBuiltinCallSites: single?.rejectedBuiltinCallSites ?? [],
        flowSteps: stepsByKey.get(key) ?? []
      };
    }))))
    .sort((left, right) => compareStrings(left.nodeId, right.nodeId)
      || compareStrings(left.entrypointId, right.entrypointId)
      || compareStrings(left.sourceSymbol, right.sourceSymbol)
      || compareStrings(left.sinkId, right.sinkId));
  const capabilityIds = [...new Set(input.flows.map((flow) => flow.capabilityId))].sort(compareStrings);
  const capabilities = capabilityIds.map((capabilityId) => {
    const { p2 } = compileSemanticCapabilityProof({ capabilityId, nodes: input.nodes, relations: input.relations, flows: input.flows, evidence: input.evidence });
    return { capabilityId, p2Status: p2.status, diagnostics: p2.diagnostics };
  });
  const unproven = selectors.filter((selector) => selector.status !== "proven");
  return {
    ok: capabilities.every((capability) => capability.p2Status !== "unprovable"),
    summary: {
      selectors: selectors.length,
      proven: selectors.length - unproven.length,
      unproven: unproven.length,
      usedUnproven: unproven.filter((selector) => selector.flowSteps.length > 0).length
    },
    selectors,
    capabilities
  };
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Exactly the per-entry facts `validateStep` reads from selector evidence: identity (node, selector
 * key parts), the truthiness of `matched`/`ambiguous`/`truncated`, and whether any call site exists.
 * Call-site paths and lines never reach a proof, so they are excluded. `referenceSites` and
 * `rejectedBuiltinCallSites` only choose between unproven statuses that map to the same
 * `selector-evidence-unmatched` diagnostic, so they are excluded too. Entries are sorted, and
 * duplicates are kept because `validateStep` treats more than one matching entry as ambiguous.
 * Keep this next to `validateStep`: a proof input added there must be added here.
 */
export function proofRelevantSelectorEvidence(evidence: readonly ArchitectureSelectorEvidenceV1[]): Json[] {
  return evidence
    .map((entry) => ({
      nodeId: entry.nodeId,
      entrypointId: entry.entrypointId,
      sourceSymbol: entry.sourceSymbol,
      sinkId: entry.sinkId,
      matched: Boolean(entry.matched),
      ambiguous: Boolean(entry.ambiguous),
      truncated: Boolean(entry.truncated),
      hasCallSites: entry.callSites.length > 0
    }))
    .map((entry) => ({ entry, key: JSON.stringify(entry) }))
    .sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    .map(({ entry }) => entry as unknown as Json);
}

/**
 * `proofRelevantSelectorEvidence` for one capability: the entries of the selectors its flows cite
 * in a step, which are the only selector evidence its P2 proof reads (`validateStep`). Per-capability
 * proof acceptance compares the digest of this value, so a selector change in one capability never
 * stands in for an evidence change of another.
 */
export function capabilityProofRelevantSelectorEvidence(input: {
  capabilityId: string;
  flows: readonly ArchitectureFlowV1[];
  evidence: readonly ArchitectureSelectorEvidenceV1[];
}): Json[] {
  const cited = new Set(input.flows
    .filter((flow) => flow.capabilityId === input.capabilityId)
    .flatMap((flow) => flow.applicability === "required" ? [...flow.steps, ...flow.outcomes.flatMap((outcome) => outcome.steps)] : [])
    .map((step) => evidenceSelectorKey(step.evidence)));
  return proofRelevantSelectorEvidence(input.evidence.filter((entry) => cited.has(evidenceSelectorKey(entry))));
}

function architectureSelectorDeclarations(nodes: SemanticArchitectureNode[]): Array<{ key: string; nodeId: string }> {
  return nodes.flatMap((node) => (node.source?.entrypoints ?? []).flatMap((entrypoint) =>
    entrypoint.symbols.flatMap((source) => source.sinks.map((sink) => ({
      key: evidenceSelectorKey({ entrypointId: entrypoint.id, sourceSymbol: source.name, sinkId: sink.id }),
      nodeId: node.id
    })))));
}

function evidenceSelectorKey(selector: ArchitectureFlowEvidenceSelectorV1): string {
  return `${selector.entrypointId}\0${selector.sourceSymbol}\0${selector.sinkId}`;
}

function descendantNodeIds(capabilityId: string, nodes: SemanticP1ModelNode[]): Set<string> {
  const out = new Set<string>([capabilityId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (node.parent && out.has(node.parent) && !out.has(node.id)) {
        out.add(node.id);
        changed = true;
      }
    }
  }
  return out;
}

function uniqueById<T extends { id: string }>(values: T[], kind: string): Map<string, T> {
  const out = new Map<string, T>();
  for (const value of values) {
    if (out.has(value.id)) throw new Error(`semantic-diagram-${kind.replace(/ /g, "-")}-duplicate: ${value.id}`);
    out.set(value.id, value);
  }
  return out;
}

export function semanticArchitectureNodes(model: NativeModel): SemanticArchitectureNode[] {
  return model.nodes.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    ...(entry.parent ? { parent: entry.parent } : {}),
    ...(nativeNodeSource(entry) ? { source: nativeNodeSource(entry) } : {})
  }));
}

/**
 * `archctx flows check`: every declared selector's proof status and the P2 proof of every
 * capability that declares a flow, from the same model normalization and proof code a projection
 * uses, without rendering anything.
 */
export function checkArchitectureFlowSelectors(input: {
  model: NativeModel;
  selectorEvidence: ArchitectureSelectorEvidenceV1[];
  codeFacts: ArchitectureFlowSelectorCheckV2["codeFacts"];
}): ArchitectureFlowSelectorCheckV2 {
  const model = normalizeNativeModel(input.model);
  return {
    schemaVersion: ARCHITECTURE_FLOW_SELECTOR_CHECK_SCHEMA_VERSION,
    codeFacts: input.codeFacts,
    ...checkSemanticFlowSelectors({
      nodes: semanticArchitectureNodes(model),
      relations: model.relations,
      flows: model.flows ?? [],
      evidence: input.selectorEvidence
    })
  };
}
