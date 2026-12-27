import { posix } from "node:path";
import type { ProjectionSliceEntrypointV1 } from "@archcontext/contracts";
import { nativeNodeSource, nodeSubtreeIds, type NativeModel, type NativeNode, type NativeRelation } from "@archcontext/core/architecture-domain";
import type { SemanticCapabilityDiagramCompilation } from "./semantic-diagrams";
import type { ArchitectureCapabilityScaleV1, ArchitectureDecisionRecord } from "./docs-types";
import { ENTITY_SUMMARY_TEXT, type EntitySummaryText } from "./entity-summary-text";
import { scaleMagnitudeBucketLabel } from "./footprints";

/** Shared §1.2 rows for a module document and its pull request slice. */
export function renderProjectionEntrypoints(node: NativeNode, components: readonly NativeNode[], text = ENTITY_SUMMARY_TEXT.legacy): {
  entrypoints: ProjectionSliceEntrypointV1[];
  lines: string[];
} {
  const entrypoints: ProjectionSliceEntrypointV1[] = [];
  const rows = (owner: NativeNode, component: boolean) => (nativeNodeSource(owner)?.entrypoints ?? []).flatMap((entry) =>
    entry.symbols.map((symbol) => {
      entrypoints.push({ nodeId: owner.id, entrypointId: entry.id, path: entry.path, symbol: symbol.name });
      const sinks = symbol.sinks.map((sink) => `\`${sink.id}\` → \`${sink.path}#${sink.symbol}\``).join(text.separator);
      const ownerCell = component ? `\`${owner.id}\` | ` : "";
      return `| ${ownerCell}\`${entry.id}\` | \`${entry.path}#${symbol.name}\` | ${sinks} |`;
    })
  );
  const capabilityRows = rows(node, false);
  const componentRows = components.flatMap((component) => rows(component, true));
  const columns = `${text.entrypoint} | ${text.anchor} | ${text.responsibility}`;
  const lines = capabilityRows.length > 0
    ? [`| ${columns} |`, "| --- | --- | --- |", ...capabilityRows]
    : [`- ${text.noEntrypoints}`];
  if (components.length > 0) lines.push(
    "",
    `${text.componentEntrypoints}${text.colon}`,
    "",
    ...(componentRows.length > 0
      ? [`| ${text.component} | ${columns} |`, "| --- | --- | --- | --- |", ...componentRows]
      : [`- ${text.noComponentEntrypoints}`])
  );
  return { entrypoints, lines };
}

/** §1.4 groups outbound relations by direct component. */
export function renderComponentOutboundRelations(components: readonly NativeNode[], relations: readonly NativeRelation[], text: EntitySummaryText): string[] {
  if (components.length === 0) return [];
  return [
    "",
    `${text.componentOutgoing}${text.colon}`,
    "",
    ...components.flatMap((component) => {
      const outgoing = relations.filter((relation) => relation.source === component.id);
      return [
        `- \`${component.id}\`${text.colon}`,
        ...(outgoing.length === 0 ? [`  - ${text.none}${text.period}`] : outgoing.map((relation) => `  - \`${relation.kind}\` → \`${relation.target}\` — ${relation.intent}`))
      ];
    })
  ];
}

export function renderScaleMagnitude(scale: ArchitectureCapabilityScaleV1, text: EntitySummaryText): string {
  return `\`${scaleMagnitudeBucketLabel(scale.fileCountBucket)}\` ${text.files} / \`${scaleMagnitudeBucketLabel(scale.lineCountBucket)}\` ${text.lines}`;
}

/**
 * §1.5 for a node with components: id, name, the 1–2–5 scale buckets of the component's own
 * declared footprint (the same measurement and buckets as §1.3) and its entrypoint ids.
 */
export function renderComponentTable(
  components: readonly NativeNode[],
  scaleByNodeId: ReadonlyMap<string, ArchitectureCapabilityScaleV1>,
  text: EntitySummaryText
): string[] {
  if (components.length === 0) return [];
  return [
    "",
    `### 1.5 ${text.structure}`,
    "",
    `| ${text.component} | ${text.name} | ${text.magnitude} | ${text.entrypoint} |`,
    "| --- | --- | --- | --- |",
    ...components.map((component) => {
      const source = nativeNodeSource(component);
      let scaleCell = `${text.undeclared} \`source.include\``;
      if ((source?.include ?? []).length > 0) {
        const scale = scaleByNodeId.get(component.id);
        if (!scale) throw new Error(`architecture-docs-projection-scale-signal-missing: ${component.id}`);
        scaleCell = renderScaleMagnitude(scale, text);
      }
      const entrypointIds = (source?.entrypoints ?? []).map((entry) => `\`${entry.id}\``);
      return `| \`${component.id}\` | ${component.name.replaceAll("|", "\\|")} | ${scaleCell} | ${entrypointIds.length > 0 ? entrypointIds.join(text.separator) : text.undeclared} |`;
    })
  ];
}

export function renderSemanticP1Section(compilation: SemanticCapabilityDiagramCompilation, text: EntitySummaryText): string[] {
  if (compilation.p1.status === "proven") {
    return [
      compilation.p1.mermaid!,
      "",
      `- ${text.proof}: \`proven\` (\`${compilation.proofDigest}\`).`,
      `- ${text.semanticNodes}: \`${compilation.p1.nodes.length}\`; ${text.declaredRelations}: \`${compilation.p1.edges.length}\`.`
    ];
  }
  return [
    `> **human-action-required**: ${text.noP1}`,
    ...compilation.p1.diagnostics.map((diagnostic) => `- \`${diagnostic.code}\`: ${renderDiagnosticDetail(diagnostic.detail)}`)
  ];
}

export function renderSemanticP2Section(compilation: SemanticCapabilityDiagramCompilation, text: EntitySummaryText): string[] {
  if (compilation.p2.status === "proven") {
    return [
      `> **${text.proof}**: \`proven\` (\`${compilation.proofDigest}\`); ${text.selectors} \`${compilation.evidenceCoverage.provenSelectors}/${compilation.evidenceCoverage.requiredSelectors}\`.`,
      "",
      ...compilation.p2.mermaid.flatMap((diagram, index) => [
        ...(index === 0 ? [] : [""]),
        diagram
      ])
    ];
  }
  if (compilation.p2.status === "not-applicable") {
    return [`> **not-applicable**: ${compilation.p2.rationale}`];
  }
  return [
    `> **human-action-required**: ${text.noP2}`,
    ...compilation.p2.diagnostics.map((diagnostic) => `- \`${diagnostic.code}\`: ${renderDiagnosticDetail(diagnostic.detail)}`)
  ];
}

function renderDiagnosticDetail(detail: string): string {
  return detail.replaceAll("\0", " :: ");
}

export function renderRelationSummary(relation: NativeRelation, model: NativeModel): string {
  const source = model.nodes.find((node) => node.id === relation.source);
  const target = model.nodes.find((node) => node.id === relation.target);
  const lines = [
    `# ${relation.source} -> ${relation.target}`,
    "",
    `- ID: \`${relation.id}\``,
    `- Kind: \`${relation.kind}\``,
    `- Source: \`${relation.source}\`${source ? ` (${source.name})` : ""}`,
    `- Target: \`${relation.target}\`${target ? ` (${target.name})` : ""}`,
    `- Intent: ${relation.intent}`
  ];
  return `${lines.join("\n")}\n`;
}

export function renderDecisionIndex(decisions: ArchitectureDecisionRecord[], indexPath: string): string {
  const lines = [
    "# Architecture Decision Index",
    "",
    ...(decisions.length === 0
      ? ["- No ADRs selected for this projection."]
      : decisions.map((decision) => `- [${decision.title}](${posix.relative(posix.dirname(indexPath), decision.path)})${decision.status ? ` — ${decision.status}` : ""}`))
  ];
  return `${lines.join("\n")}\n`;
}

/** §1.6 for a capability or entity summary: ADRs applying to this node or any descendant. */
export function renderEntityDecisionsSection(
  node: NativeNode,
  allNodes: readonly NativeNode[],
  decisions: readonly ArchitectureDecisionRecord[],
  targetPath: string,
  text: EntitySummaryText
): string[] {
  const subtreeIds = nodeSubtreeIds(allNodes, node.id);
  const matching = decisions
    .filter((decision) => (decision.appliesTo ?? []).some((id) => subtreeIds.has(id)))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  if (matching.length === 0) return [];
  return [
    "",
    `### 1.6 ${text.decisions}`,
    "",
    ...matching.map((decision) =>
      `- [${decision.title}](${posix.relative(posix.dirname(targetPath), decision.path)}) (\`${decision.id}\`)${decision.status ? ` — ${decision.status}` : ""}`
    )
  ];
}
