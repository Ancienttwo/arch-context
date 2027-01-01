import { digestJson, type ArchitectureDocsProjectionManifestTargetV5 } from "@archcontext/contracts";
import { scanDocumentRegions } from "./document-regions";
import { entitySummarySkeletonVariants } from "./regions";
import { readCommittedArchitectureDocsProjectionManifest } from "./freshness";

/** Only inspect and validate the new marker; unrelated legacy diagnostics retain their own semantics. */
export function readRetiredHumanDocsManifest(body: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return undefined; }
  return parsed && typeof parsed === "object" && (parsed as { humanDocsRetired?: unknown }).humanDocsRetired === true
    ? readCommittedArchitectureDocsProjectionManifest(body) : undefined;
}

/** No renderer is involved. The committed target row and intact marker are the only ownership proof. */
export function retireHumanProjectionBody(targetId: string, row: ArchitectureDocsProjectionManifestTargetV5, rendererVersion: string, body: string): { action: "delete" | "strip" | "preserve"; body?: string } {
  if (row.type === "agent-context") return { action: "preserve" };
  const outputDigest = (text: string) => digestJson({ targetId, body: text });
  if (row.ownership === "generated") return { action: outputDigest(body) === row.outputDigest ? "delete" : "preserve" };
  const scanned = scanDocumentRegions(body, { generatedBodyLiterals: false });
  if (scanned.diagnostics.length || scanned.generatedRegions.length !== 1) return { action: "preserve" };
  const region = scanned.generatedRegions[0]!;
  if (!region.closed || region.targetId !== targetId || region.attributes.rendererVersion !== rendererVersion
    || region.attributes.outputDigest !== row.outputDigest
    || (region.start !== 0 && body[region.start - 1] !== "\n")
    || body[region.bodyEnd - 1] !== "\n"
    || (region.end !== body.length && body[region.end - 1] !== "\n")
    || !/^\r?\n/.test(body.slice(region.bodyStart))) return { action: "preserve" };
  const generatedBody = body.slice(region.bodyStart, region.bodyEnd).replace(/^\r?\n/, "");
  if (outputDigest(generatedBody) !== row.outputDigest) return { action: "preserve" };
  const prefix = body.slice(0, region.start);
  const suffix = body.slice(region.end);
  if (prefix === "" && suffix === "") return { action: "delete" };
  if (row.type === "entity-summary" && row.scope.id && entitySummarySkeletonVariants({ id: row.scope.id })
    .some(skeleton => skeleton.prefix === prefix && skeleton.suffix === suffix)) return { action: "delete" };
  return { action: "strip", body: prefix + suffix };
}
