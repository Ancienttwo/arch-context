import { digestJson, type ArchitectureFlowStepV1, type Json } from "@archcontext/contracts";
import {
  compileSemanticCapabilityProof,
  compileSemanticP1Proof,
  type SemanticCapabilityProofInput,
  type SemanticCapabilityProof,
  type SemanticP1Proof,
  type SemanticP2Proof,
  type SemanticP1ModelNode,
  type SemanticArchitectureRelation,
  type SemanticP1NodeAst,
  type SemanticP1EdgeAst,
  type SemanticP2DiagramAst
} from "@archcontext/core/architecture-domain";

export interface SemanticP1DiagramProof extends SemanticP1Proof {
  mermaid?: string;
}
export interface SemanticP2DiagramProof extends SemanticP2Proof {
  mermaid: string[];
}

export interface SemanticCapabilityDiagramCompilation extends Omit<SemanticCapabilityProof, "p1" | "p2"> {
  schemaVersion: "archcontext.semantic-diagram-compilation/v1";
  p1: SemanticP1DiagramProof;
  p2: SemanticP2DiagramProof;
  proofDigest: string;
}

function renderP1(proof: SemanticP1Proof): SemanticP1DiagramProof {
  return {
    ...proof,
    ...(proof.status === "proven" ? { mermaid: renderSemanticFlowchart(proof.nodes, proof.edges) } : {})
  };
}

export function compileSemanticP1(
  capabilityId: string,
  nodes: SemanticP1ModelNode[],
  relations: SemanticArchitectureRelation[],
  scopedNodeIds: ReadonlySet<string>
): SemanticP1DiagramProof {
  return renderP1(compileSemanticP1Proof(capabilityId, nodes, relations, scopedNodeIds));
}

export function compileSemanticCapabilityDiagrams(input: SemanticCapabilityProofInput): SemanticCapabilityDiagramCompilation {
  const proof = compileSemanticCapabilityProof(input);
  const withoutDigest = {
    schemaVersion: "archcontext.semantic-diagram-compilation/v1" as const,
    capabilityId: proof.capabilityId,
    p1: renderP1(proof.p1),
    p2: {
      ...proof.p2,
      mermaid: proof.p2.status === "proven" ? proof.p2.diagrams.map(renderSemanticSequenceDiagram) : []
    },
    evidenceCoverage: proof.evidenceCoverage
  };
  // The existing persisted renderer digest includes Mermaid. Do not reinterpret it as a new
  // machine proof digest: a later contract migration must compare the two explicitly.
  return { ...withoutDigest, proofDigest: digestJson(withoutDigest as unknown as Json) };
}

export function renderSemanticFlowchart(nodes: SemanticP1NodeAst[], edges: SemanticP1EdgeAst[]): string {
  return `\`\`\`mermaid\n${renderSemanticFlowchartSource(nodes, edges)}\n\`\`\``;
}

export function renderSemanticFlowchartSource(nodes: SemanticP1NodeAst[], edges: SemanticP1EdgeAst[], targets?: ReadonlySet<string>): string {
  const ids = new Map(nodes.map((node) => [node.id, mermaidStableId("p1", node.id)]));
  const targetIds = nodes.filter((node) => targets?.has(node.id)).map((node) => ids.get(node.id)!).sort();
  return [
    "flowchart LR",
    ...nodes.map((node) => `  ${ids.get(node.id)}[\"${escapeMermaidLabel(node.label)}\"]${targets?.has(node.id) ? "" : `:::${mermaidClass(node.kind)}`}`),
    ...edges.map((edge) => `  ${ids.get(edge.source)} -->|\"${escapeMermaidLabel(edge.label)}\"| ${ids.get(edge.target)}`),
    "  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px",
    "  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px",
    "  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px",
    "  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px",
    ...(targetIds.length === 0 ? [] : [
      "  classDef target fill:#FFF4D6,stroke:#B42318,stroke-width:2px,color:#5C3D0A",
      `  class ${targetIds.join(",")} target`
    ])
  ].join("\n");
}

export function renderSemanticSequenceDiagram(diagram: SemanticP2DiagramAst): string {
  const ids = new Map(diagram.participants.map((participant) => [participant.id, mermaidStableId("p2", participant.id)]));
  const success = diagram.outcomes.filter((outcome) => outcome.kind === "success");
  const errors = diagram.outcomes.filter((outcome) => outcome.kind === "error");
  const lines = [
    "```mermaid",
    "%%{init: {\"theme\":\"base\",\"themeVariables\":{\"background\":\"#0d1117\",\"actorBkg\":\"#312e81\",\"actorBorder\":\"#c4b5fd\",\"actorTextColor\":\"#ffffff\",\"signalColor\":\"#e5e7eb\",\"signalTextColor\":\"#e5e7eb\",\"labelBoxBkgColor\":\"#4c1d95\",\"labelBoxBorderColor\":\"#c4b5fd\",\"labelTextColor\":\"#ffffff\",\"noteBkgColor\":\"#78350f\",\"noteBorderColor\":\"#fcd34d\",\"noteTextColor\":\"#ffffff\",\"sequenceNumberColor\":\"#ffffff\"}}}%%",
    "sequenceDiagram",
    "  autonumber",
    ...diagram.participants.map((participant) => `  participant ${ids.get(participant.id)} as ${escapeMermaidLabel(participant.label)}`),
    ...diagram.steps.map((step) => sequenceStep(step, ids))
  ];
  const branches = [...success, ...errors];
  branches.forEach((outcome, index) => {
    lines.push(`  ${index === 0 ? "alt" : "else"} ${escapeMermaidLabel(outcome.label)}`);
    lines.push(...outcome.steps.map((step) => sequenceStep(step, ids)));
    lines.push(`    Note over ${ids.get(outcome.terminal.participant)}: ${escapeMermaidLabel(outcome.terminal.label)}`);
  });
  if (branches.length > 0) lines.push("  end");
  lines.push("```");
  return lines.join("\n");
}

function sequenceStep(step: ArchitectureFlowStepV1, ids: Map<string, string>): string {
  return `  ${ids.get(step.from)}->>${ids.get(step.to)}: ${escapeMermaidLabel(step.label)}`;
}

function mermaidClass(kind: string): "actor" | "component" | "datastore" | "external" {
  if (kind === "datastore") return "datastore";
  if (kind === "external-system") return "external";
  if (kind === "actor") return "actor";
  return "component";
}

function mermaidStableId(prefix: string, value: string): string {
  const slug = value.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node";
  return `${prefix}_${slug}_${digestJson(value as unknown as Json).slice(7, 15)}`;
}

/**
 * Mermaid entity codes keep `"`, `#`, `;` and `,` as the model wrote them in the rendered diagram
 * (#302). One pass replaces each character once, so the `#` of an emitted code is never escaped
 * again, and a literal `#44;` in a label renders as written.
 */
function escapeMermaidLabel(value: string): string {
  return value.replace(/["#;,]/g, (character) => ({ '"': "#quot;", "#": "#35;", ";": "#59;", ",": "#44;" })[character]!);
}
