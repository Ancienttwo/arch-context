import { canonicalRepositoryRoot } from "@archcontext/core/architecture-domain";
import { digestJson, type ArchitectureDocumentationProjectionProvenanceV4, type Json, type ProjectionSnapshotV2 } from "@archcontext/contracts";
import type { ArchitectureDocumentationProjectionRuntimeSnapshot } from "@archcontext/core/projection-engine";
export { readCurrentBranch } from "@archcontext/local-runtime/git-adapter";


export function projectionWorkspaceId(root: string): string {
  const canonicalRoot = canonicalRepositoryRoot(root);
  return `workspace.${digestJson({ root: canonicalRoot } as unknown as Json).replace(/^sha256:/, "").slice(0, 16)}`;
}


/**
 * The code-facts identity a protocol snapshot, receipt and recovery binding carry: the committed
 * provider and version plus this run's runtime status. The committed provenance has no status,
 * because whether the store was populated is a fact about one machine (#277, #679).
 */
export function projectionProtocolGeneratedFrom(
  provenance: ArchitectureDocumentationProjectionProvenanceV4,
  runtimeSnapshot: ArchitectureDocumentationProjectionRuntimeSnapshot
): ProjectionSnapshotV2["generatedFrom"] {
  return {
    ...provenance.generatedFrom,
    codeFactsStatus: runtimeSnapshot.codeFactsStatus
  } as ProjectionSnapshotV2["generatedFrom"];
}
