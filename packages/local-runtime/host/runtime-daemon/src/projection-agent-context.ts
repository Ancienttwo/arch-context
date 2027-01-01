import { readFileSync } from "node:fs";
import { digestJson, okEnvelope, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH, serializeArchitectureDocsProjectionManifest, type ArchitectureDocsProjectionManifestV5, type Json } from "@archcontext/contracts";
import { computeWorktreeDigest } from "@archcontext/core/architecture-domain";
import {
  REPO_HARNESS_PROJECTION_PROFILE,
  loadAgentContextProjectionFiles,
  loadArchitectureProjectionInstructionsEnabled,
  loadNativeModelFromArchContext,
  renderAgentContextProjection,
  readRetiredHumanDocsManifest
} from "@archcontext/core/projection-engine";
import { assertPathHasNoSymlinkSegments, type ChangeOperation } from "@archcontext/core/changeset-engine";
import { findRepositoryRoot, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import {
  committedArchitectureDocsProfile,
  projectionFailureEnvelope,
  projectionFilesBoundToRenderInput
} from "./projection-docs-helpers";
import { publicFailureEnvelope, publicOperationFailure } from "./public-operation-failure";
import type { RuntimeAgentContextProjectionInput, RuntimeDaemonClient } from "./runtime-types";

export type ProjectionServiceHost = Pick<RuntimeDaemonClient, "planUpdate" | "applyUpdate">;

/**
 * `archctx agent-context plan|preview|apply` — the ADR-0043 capability contract files.
 */
export async function runAgentContextProjectionCommand(input: RuntimeAgentContextProjectionInput, cwd: string, daemon: ProjectionServiceHost) {
  try {
    const subcommand = input.action ?? "plan";
    if (!["plan", "preview", "apply"].includes(subcommand)) {
      return publicFailureEnvelope("agent-context", "AC_SCHEMA_INVALID", "agent-context-input-invalid", {});
    }
    const channel = `agent-context.${subcommand}`;
    const root = findRepositoryRoot(cwd);
    let projection: ReturnType<typeof buildAgentContextProjection>;
    let retired: { manifest: ArchitectureDocsProjectionManifestV5; body: string } | undefined;
    try {
      if (!loadArchitectureProjectionInstructionsEnabled(root)) return publicFailureEnvelope(channel, "AC_PRECONDITION_FAILED", "instructions-projection-disabled", {});
      if (committedArchitectureDocsProfile(root) === REPO_HARNESS_PROJECTION_PROFILE) {
        const body = readFileSync(assertPathHasNoSymlinkSegments(root, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH), "utf8");
        const manifest = readRetiredHumanDocsManifest(body);
        if (!manifest) return publicFailureEnvelope(channel, "AC_PRECONDITION_FAILED", "agent-context-owned-by-projection", {});
        retired = { manifest, body };
      }
      projection = buildAgentContextProjection(root);
    } catch (error) {
      return projectionFailureEnvelope(channel, error);
    }
    // The retired repo-harness profile still excludes root contract regions. The existing
    // dedicated renderer is the authority for capability-local contracts, never human docs.
    const files = retired ? projection.plan.files.filter(file => file.path !== "AGENTS.md" && file.path !== "CLAUDE.md") : projection.plan.files;
    const targets = retired ? projection.plan.targets.filter(target => target.path !== "AGENTS.md" && target.path !== "CLAUDE.md") : projection.plan.targets;
    const operations: ChangeOperation[] = [];
    if (!retired || files.length) operations.push({
      op: "render_agent_context",
      expectedHash: "missing",
      projectionFiles: projectionFilesBoundToRenderInput(projection.existingFiles, files)
    });
    if (retired) {
      const rows: ArchitectureDocsProjectionManifestV5["targets"] = Object.fromEntries(targets.map(target => [target.targetId, {
        type: target.type, scope: target.scope, path: target.path, ownership: target.ownership,
        format: target.format, outputDigest: target.outputDigest
      }]));
      const body = serializeArchitectureDocsProjectionManifest({ ...retired.manifest, targets: rows });
      if (body !== retired.body) operations.push({
        op: "render_projection", expectedHash: "missing",
        projectionFiles: [{ path: ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH, expectedHash: digestJson({ body: retired.body }), body }]
      });
    }
    if (!operations.length && retired) return okEnvelope(channel, { status: "noop", targetCount: 0, fileCount: 0 });
    const changeSetId = input.id
      ?? `changeset.agent-context-${projection.sourceDigest.replace(/^sha256:/, "").slice(0, 16)}`;
    const plan = await daemon.planUpdate(root, {
      id: changeSetId,
      reason: { taskSessionId: input.taskSessionId ?? "task_agent_context_projection" },
      operations
    });
    if (!plan.ok) return plan;
    if (subcommand === "apply") {
      return daemon.applyUpdate(root, {
        id: changeSetId,
        approved: input.approved === true,
        expectedWorktreeDigest: input.expectedWorktreeDigest ?? computeWorktreeDigest(root, listGitVisibleFiles(root))
      });
    }
    return okEnvelope(channel, {
      schemaVersion: "archcontext.agent-context-projection-change-set/v1",
      sourceDigest: projection.sourceDigest,
      rendererVersion: projection.plan.rendererVersion,
      targetCount: targets.length,
      fileCount: files.length,
      targets: targets.map((target) => ({
        targetId: target.targetId,
        nodeId: target.scope.id,
        path: target.path,
        outputDigest: target.outputDigest
      })),
      draft: (plan.data as any).draft,
      preview: (plan.data as any).preview
    } as unknown as Json);
  } catch (error) {
    throw publicOperationFailure(error);
  }
}

function buildAgentContextProjection(root: string) {
  const model = loadNativeModelFromArchContext(root);
  const sourceDigest = digestJson({ model } as unknown as Json);
  const existingFiles = loadAgentContextProjectionFiles(root, model);
  return {
    model,
    sourceDigest,
    existingFiles,
    plan: renderAgentContextProjection({ model, existingFiles })
  };
}
