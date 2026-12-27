import {
  PROJECTION_TARGET_SCHEMA_VERSION,
  type ProjectionTargetV1,
  type ArchitectureHistory,
  type StateMachineV1
} from "@archcontext/contracts";
import { nativeNodeSource, type NativeModel, type NativeNode } from "@archcontext/core/architecture-domain";
import { renderHistoryMarkdown } from "./architecture-history";
import {
  REPO_HARNESS_PROJECTION_PROFILE,
  contractFilesForNode,
  type ArchitectureDocumentationLayout,
  type ProjectionLayoutTargetDraft
} from "./layout";
import type { SemanticCapabilityDiagramCompilation } from "./semantic-diagrams";
import { renderStateMachineSection } from "./state-machine-diagrams";
import {
  renderComponentOutboundRelations,
  renderComponentTable,
  renderDecisionIndex,
  renderEntityDecisionsSection,
  renderProjectionEntrypoints,
  renderRelationSummary,
  renderScaleMagnitude,
  renderSemanticP1Section,
  renderSemanticP2Section
} from "./docs-sections";
import {
  ARCHITECTURE_DOCS_RENDERER_VERSION,
  type ArchitectureCapabilityScaleV1,
  type ArchitectureDecisionRecord,
  type ArchitectureDocsLanguage,
  type CapabilitySourceScaleSignal
} from "./docs-types";
import { exportDocumentationLikeC4Model, exportDocumentationStructurizrWorkspace, exportMermaidModel, pathSegment } from "./exports-dsl";
import type { EntitySummaryText } from "./entity-summary-text";
import { entitySummarySkeleton, generatedEndMarker, generatedStartMarker } from "./regions";
import { exportRuntimeTopologyMermaid, renderRuntimeTopologySummary } from "./runtime-topology";

export interface ProjectionTargetDraft extends ProjectionLayoutTargetDraft {
  /**
   * Human-owned scaffold written only when the target file does not exist yet. The projection
   * never rewrites it afterwards: the title and the §3/§4/Backlog headings live outside the
   * generated region, so every later projection splices the region and leaves them untouched.
   */
  skeleton?: { prefix: string; suffix: string };
}

export function architectureDocumentationTargetDrafts(
  model: NativeModel,
  layout: ArchitectureDocumentationLayout,
  docsLanguage: ArchitectureDocsLanguage | undefined
): ProjectionTargetDraft[] {
  return layout.targets.map((target) => target.type === "entity-summary"
    ? { ...target, skeleton: entitySummarySkeleton(model.nodes.find((node) => node.id === target.scope.id)!, docsLanguage) }
    : target);
}

export function projectionTarget(input: ProjectionTargetDraft & {
  rendererVersion: typeof ARCHITECTURE_DOCS_RENDERER_VERSION;
  sourceDigest: string;
  outputDigest: string;
}): ProjectionTargetV1 {
  const common = {
    schemaVersion: PROJECTION_TARGET_SCHEMA_VERSION,
    targetId: input.targetId,
    type: input.type,
    scope: input.scope,
    path: input.path,
    rendererVersion: input.rendererVersion,
    format: input.format,
    sourceDigest: input.sourceDigest,
    outputDigest: input.outputDigest
  };
  if (input.ownership === "generated") return { ...common, ownership: "generated" };
  return {
    ...common,
    ownership: "mixed",
    generatedRegion: {
      startMarker: generatedStartMarker(input.targetId, input.rendererVersion, input.outputDigest),
      endMarker: generatedEndMarker(input.targetId)
    }
  };
}

export function renderTargetGeneratedBody(
  target: ProjectionTargetDraft,
  model: NativeModel,
  input: {
    entityText: EntitySummaryText;
    scaleSignalsByNodeId: Map<string, CapabilitySourceScaleSignal>;
    scaleByNodeId: Map<string, ArchitectureCapabilityScaleV1>;
    semanticCompilationsByNodeId: Map<string, SemanticCapabilityDiagramCompilation>;
    stateMachines: readonly StateMachineV1[];
    decisions: ArchitectureDecisionRecord[];
    architectureHistory: ArchitectureHistory | undefined;
    layout: ArchitectureDocumentationLayout;
  }
): string {
  if (target.type === "architecture-index") return renderArchitectureIndex(model, input.layout);
  if (target.type === "entity-summary") {
    const node = model.nodes.find((entry) => entry.id === target.scope.id)!;
    return renderEntitySummary(node, model, input.entityText, {
      scaleSignal: input.scaleSignalsByNodeId.get(node.id),
      scale: input.scaleByNodeId.get(node.id),
      scaleByNodeId: input.scaleByNodeId,
      semanticCompilation: input.semanticCompilationsByNodeId.get(node.id)!,
      stateMachines: input.stateMachines.filter((machine) => machine.capabilityId === node.id),
      decisions: input.decisions,
      targetPath: target.path
    });
  }
  if (target.type === "relation-summary") return renderRelationSummary(model.relations.find((relation) => relation.id === target.scope.id)!, model);
  if (target.type === "decision-index") return renderDecisionIndex(input.decisions, target.path);
  if (target.type === "diagram-mermaid") return exportMermaidModel(model).files[0].content;
  if (target.type === "diagram-structurizr") return exportDocumentationStructurizrWorkspace(model).files[0].content;
  if (target.type === "diagram-likec4") return exportDocumentationLikeC4Model(model).files[0].content;
  if (target.type === "diagram-runtime-topology") return exportRuntimeTopologyMermaid(model).files[0].content;
  if (target.type === "runtime-topology-summary") return renderRuntimeTopologySummary(model, target.path);
  if (target.type === "architecture-history") return renderHistoryMarkdown(input.architectureHistory!);
  return "";
}

/** A link from `docs/architecture/index.md` to another file under `docs/architecture/`. */
function architectureIndexLink(path: string): string {
  return path.replace(/^docs\/architecture\//, "");
}

function renderArchitectureIndex(model: NativeModel, layout: ArchitectureDocumentationLayout): string {
  const lines = [
    "# Architecture Index",
    "",
    "## Entities",
    "",
    ...model.nodes.filter((node) => layout.entityPathByNodeId.has(node.id)).map((node) => {
      const path = layout.entityPathByNodeId.get(node.id);
      if (!path) throw new Error(`projection-layout-entity-target-missing: ${node.id}`);
      return `- [${node.name}](${path.replace(/^docs\/architecture\//, "")}) — ${node.kind}${node.status ? ` / ${node.status}` : ""}`;
    }),
    ...(layout.entityPathByNodeId.size === 0 ? ["- No architecture entities recorded."] : []),
    "",
    "## Relations",
    "",
    ...model.relations.map((relation) => layout.profile === REPO_HARNESS_PROJECTION_PROFILE
      ? `- ${relation.source} -> ${relation.target} — ${relation.kind}`
      : `- [${relation.source} -> ${relation.target}](relations/${pathSegment(relation.id)}.md) — ${relation.kind}`),
    ...(model.relations.length === 0 ? ["- No architecture relations recorded."] : []),
    "",
    "## Projections",
    "",
    "- [Mermaid](diagrams/architecture.mmd)",
    "- [Structurizr JSON](diagrams/architecture.structurizr.json)",
    "- [LikeC4](diagrams/architecture.likec4)",
    // Only a layout with topology targets links them, so every other index keeps its bytes (ADR-0049).
    ...layout.targets.flatMap((target) => target.type === "diagram-runtime-topology"
      ? [`- [Runtime topology Mermaid](${architectureIndexLink(target.path)})`]
      : target.type === "runtime-topology-summary" ? [`- [Runtime topology](${architectureIndexLink(target.path)})`] : []),
    "- [Decision index](decisions/index.md)"
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Machine-owned region of a capability module document: the intro block plus `## 1` and the
 * `## 2` structural slot. Everything the renderer cannot derive from the model or the measured
 * scale signal is printed as an explicit "not derivable" note — never as an empty diagram fence, a
 * synthesised edge, or an invented line anchor.
 *
 * The selected language, model, proof and bucketed measurements determine the bytes. The
 * repository ref stays out of the region so unrelated commits do not change its digest.
 */
function renderEntitySummary(
  node: NativeNode,
  model: NativeModel,
  text: EntitySummaryText,
  input: {
    scaleSignal?: CapabilitySourceScaleSignal;
    /** `architectureCapabilityScale(scaleSignal)`, the buckets the document prints for this node. */
    scale?: ArchitectureCapabilityScaleV1;
    /** The measured scale of every node that declares `source.include`; components read theirs here. */
    scaleByNodeId: ReadonlyMap<string, ArchitectureCapabilityScaleV1>;
    semanticCompilation: SemanticCapabilityDiagramCompilation;
    stateMachines: readonly StateMachineV1[];
    decisions: readonly ArchitectureDecisionRecord[];
    targetPath: string;
  }
): string {
  const source = nativeNodeSource(node);
  const include = source?.include ?? [];
  if (include.length > 0 && (!input.scaleSignal || !input.scale)) {
    throw new Error(`architecture-docs-projection-scale-signal-missing: ${node.id}`);
  }
  const incoming = model.relations.filter((relation) => relation.target === node.id);
  const outgoing = model.relations.filter((relation) => relation.source === node.id);
  const localContracts = contractFilesForNode(node);
  const components = model.nodes.filter((entry) => entry.parent === node.id && entry.kind === "component");
  const fact = (label: string, value: string) => `> **${label}**${text.labelSeparator}${value}`;
  const paths = (values: readonly string[]) => values.map((path) => `\`${path}\``).join(text.separator);
  const noRelations = `- ${text.none}${text.period}`;
  const lines = [
    fact(text.status, node.status ? `\`${node.status}\`` : text.missingStatus),
    fact(text.capabilityId, `\`${node.id}\`${text.kindPrefix}\`${node.kind}\`${text.kindSuffix}`),
    fact(text.prefixes, include.length > 0 ? paths(include) : text.missingPrefixes),
    fact(text.contracts, localContracts.length > 0 ? paths(localContracts) : text.missingContracts),
    fact(text.precedence, text.introduction),
    ...(node.summary ? ["", node.summary] : []),
    "",
    `## 1. ${text.p1}`,
    "",
    `### 1.1 ${text.diagram}`,
    "",
    ...renderSemanticP1Section(input.semanticCompilation, text),
    "",
    `### 1.2 ${text.responsibilities}`,
    "",
    ...renderProjectionEntrypoints(node, components, text).lines,
    "",
    `### 1.3 ${text.scale}`,
    "",
    ...(input.scaleSignal && input.scale
      ? [
        `- ${text.magnitude}${text.labelSeparator}${renderScaleMagnitude(input.scale, text)}`,
        `- ${text.matched}${text.labelSeparator}${paths(input.scaleSignal.includePatterns)}`,
        ...(input.scaleSignal.excludePatterns.length > 0
          ? [`- ${text.excluded}${text.labelSeparator}${paths(input.scaleSignal.excludePatterns)}`]
          : []),
        `- ${text.derivation}`
      ]
      : [`- ${text.noScale}`]),
    "",
    `### 1.4 ${text.dependencies}`,
    "",
    `${text.outgoing}${text.colon}`,
    "",
    ...(outgoing.length === 0 ? [noRelations] : outgoing.map((relation) => `- \`${relation.kind}\` → \`${relation.target}\` — ${relation.intent}`)),
    "",
    `${text.incoming}${text.colon}`,
    "",
    ...(incoming.length === 0 ? [noRelations] : incoming.map((relation) => `- \`${relation.kind}\` ← \`${relation.source}\` — ${relation.intent}`)),
    ...renderComponentOutboundRelations(components, model.relations, text),
    ...renderComponentTable(components, input.scaleByNodeId, text),
    ...renderEntityDecisionsSection(node, model.nodes, input.decisions, input.targetPath, text),
    "",
    `## 2. ${text.p2}`,
    "",
    ...renderSemanticP2Section(input.semanticCompilation, text),
    ...renderStateMachineSection(input.stateMachines, text)
  ];
  return `${lines.join("\n")}\n`;
}
