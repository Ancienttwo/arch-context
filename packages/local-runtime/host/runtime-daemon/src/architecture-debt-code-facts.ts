import { checkArchitectureFlowSelectors } from "@archcontext/core/architecture-domain";
import { computeWorktreeDigest } from "@archcontext/core/architecture-domain";
import { loadCapabilitySourceFootprints, type NativeModel } from "@archcontext/core/projection-engine";
import type { ArchitectureDebtEvidence } from "@archcontext/core/review-engine";
import {
  inspectBuiltinRepositoryCodeFacts,
  loadBuiltinCapabilityProjectionInputs,
  type RepositoryCodeFactsV2
} from "@archcontext/local-runtime/builtin-code-facts";
import { listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { projectionArchitectureDebt } from "./projection-architecture-debt";

type CodeFactsDebtEvidence = Pick<ArchitectureDebtEvidence, "dependencies" | "flows" | "unavailable">;

export interface ReadArchitectureDebtCodeFactsOptions {
  databasePath?: string;
  importNodeLimit?: number;
}

/**
 * Full dependency/flow evidence for the completion consumer. Deliberately separate from the
 * edit-time reader: no sync, renderer, daemon or baseline writes, but repository-scale reads.
 * An unavailable producer yields coverage gaps, never invented clean facts.
 */
export function readArchitectureDebtCodeFacts(
  root: string,
  model: NativeModel,
  options: ReadArchitectureDebtCodeFactsOptions = {}
): CodeFactsDebtEvidence {
  const sourceFiles = listGitVisibleFiles(root);
  const worktreeDigest = computeWorktreeDigest(root, sourceFiles);
  const before = inspectBuiltinRepositoryCodeFacts(root, {
    ...(options.databasePath ? { databasePath: options.databasePath } : {}),
    tier: "freshness"
  });
  if (before.state !== "ready") return unavailable(inspectionReasons(before));
  let inputs: ReturnType<typeof loadBuiltinCapabilityProjectionInputs>;
  try {
    const footprints = loadCapabilitySourceFootprints(root, model, sourceFiles);
    inputs = loadBuiltinCapabilityProjectionInputs(root, model, {
      sourceFiles,
      footprints,
      ...(options.databasePath ? { databasePath: options.databasePath } : {}),
      ...(options.importNodeLimit !== undefined ? { importNodeLimit: options.importNodeLimit } : {})
    });
  } catch {
    // Read-only open/query refusal is observable. Never retry with a writable handle or sync.
    return unavailable(["code-facts-read-failed"]);
  }
  const after = inspectBuiltinRepositoryCodeFacts(root, {
    ...(options.databasePath ? { databasePath: options.databasePath } : {}),
    tier: "freshness"
  });
  if (after.state !== "ready") return unavailable(inspectionReasons(after));
  if (worktreeDigest !== computeWorktreeDigest(root, listGitVisibleFiles(root))) {
    return unavailable(["worktree-changed-during-read"]);
  }
  return {
    dependencies: projectionArchitectureDebt(model, {
      root, sourceFiles, population: inputs.importPopulation, codeFactsStatus: "ready", worktreeDigest
    }),
    flows: checkArchitectureFlowSelectors({
      model, selectorEvidence: inputs.selectorEvidence,
      codeFacts: { availability: "ready", version: after.codeFactsVersion }
    })
  };
}

function inspectionReasons(facts: RepositoryCodeFactsV2): string[] {
  if (facts.state === "unavailable") return [facts.reasonCode];
  return [...new Set([
    ...(facts.state === "index-missing" ? ["index-missing"] : []),
    ...facts.issues.map(issue => issue.code)
  ])].sort();
}

function unavailable(reasons: string[]): CodeFactsDebtEvidence {
  return { unavailable: { dependencies: reasons, flows: reasons } };
}
