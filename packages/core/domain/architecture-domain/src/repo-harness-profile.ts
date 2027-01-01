import { FailureError, isRepoRelativePosixPath, type Json } from "@archcontext/contracts";

/** The Repo Harness profile identifies a capability and its explicitly declared authority contracts.
 * Neither identity nor contract selection depends on a human projection path. */
export function parseRepoHarnessCapabilityProfile(node: { id: string; kind: string; extensions?: Json }) {
  const match = /^capability\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(node.id);
  if (!match || node.kind !== "capability") {
    throw new FailureError("AC_SCHEMA_INVALID", "repo-harness-profile-node-identity-invalid", { nodeId: node.id, field: !match ? "id" : "kind" });
  }
  const extensions = record(node.extensions);
  const contractFiles = record(extensions.contractFiles);
  const agents = requiredPath(contractFiles.agents, "extensions.contractFiles.agents", node.id);
  const claude = requiredPath(contractFiles.claude, "extensions.contractFiles.claude", node.id);
  if (!agents.endsWith("AGENTS.md") || (agents !== "AGENTS.md" && !agents.endsWith("/AGENTS.md"))) {
    throw new FailureError("AC_SCHEMA_INVALID", "repo-harness-profile-contract-file-invalid", { nodeId: node.id, field: "extensions.contractFiles.agents" });
  }
  if (!claude.endsWith("CLAUDE.md") || (claude !== "CLAUDE.md" && !claude.endsWith("/CLAUDE.md"))) {
    throw new FailureError("AC_SCHEMA_INVALID", "repo-harness-profile-contract-file-invalid", { nodeId: node.id, field: "extensions.contractFiles.claude" });
  }
  return { nodeId: node.id, domain: match[1]!, name: match[2]!, contractFiles: { agents, claude } };
}

function record(value: unknown): Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, Json> : {};
}

function requiredPath(value: unknown, label: string, nodeId: string): string {
  if (typeof value !== "string" || !isRepoRelativePosixPath(value) || value === "." || value.endsWith("/")) {
    throw new FailureError("AC_SCHEMA_INVALID", "projection-layout-path-invalid", { nodeId, field: label });
  }
  return value;
}
