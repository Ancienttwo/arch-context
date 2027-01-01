import { FailureError, okEnvelope, type Json, type JsonEnvelope } from "@archcontext/contracts";
import { computeWorktreeDigest, readDependencyConstraints } from "@archcontext/core/architecture-domain";
import { loadNativeModelFromModelFiles, type NativeModel } from "@archcontext/core/projection-engine";
import { findRepositoryRoot, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { listModelFiles, type ModelFile } from "@archcontext/local-runtime/model-store-yaml";
import { evaluateWorktreeDependencyConstraints } from "./refactor-scan";
import { selectedProducerFailureEnvelope } from "./producer-failure";
import { observeGeneratedModule } from "./generated-modules";

/** Uses Git-visible model authority and reads existing code facts without starting a runtime. */
export function runConstraintCheckCommand(cwd: string, inputs?: {
  modelFiles: ModelFile[];
  model(): NativeModel;
  files(): string[];
  readImports: NonNullable<Parameters<typeof evaluateWorktreeDependencyConstraints>[0]["readImports"]>;
}): JsonEnvelope {
  try {
    let root: string;
    try { root = findRepositoryRoot(cwd); }
    catch { throw new FailureError("AC_REPO_NOT_FOUND", "git-worktree-required"); }
    const modelFiles = inputs?.modelFiles ?? listModelFiles(root);
    const declarations = readDependencyConstraints(modelFiles);
    if (declarations.errors.length) {
      throw new FailureError("AC_SCHEMA_INVALID", "constraint-model-invalid", { issueCount: declarations.errors.length });
    }
    const model = inputs ? inputs.model() : loadNativeModelFromModelFiles(new Map(modelFiles.map(file => [file.path, file.body])));
    const sourceFiles = inputs?.files() ?? listGitVisibleFiles(root);
    const worktreeDigest = computeWorktreeDigest(root, sourceFiles);
    const result = evaluateWorktreeDependencyConstraints({ root, worktreeDigest, sourceFiles, nodes: model.nodes, constraints: declarations.constraints, readImports: inputs?.readImports });
    return okEnvelope("constraints.check", { ...result, warnings: declarations.warnings } as unknown as Json);
  } catch (error) {
    return selectedProducerFailureEnvelope("constraints.check", error, "cli");
  }
}

/** The caller builds explicitly between capture and observation; this command never runs a builder. */
export function runGeneratedModuleBuildCommand(cwd: string, output?: string, expectedSourceDigest?: string): JsonEnvelope {
  const requestId = "constraints.generated-build";
  try {
    const root = findRepositoryRoot(cwd);
    const sourceFiles = listGitVisibleFiles(root);
    const sourceDigest = computeWorktreeDigest(root, sourceFiles);
    if (output === undefined && expectedSourceDigest === undefined) return okEnvelope(requestId, { sourceDigest });
    if (output === undefined || sourceDigest !== expectedSourceDigest) throw new FailureError("AC_SCHEMA_INVALID", "cli-input-invalid");
    const model = loadNativeModelFromModelFiles(new Map(listModelFiles(root).map(file => [file.path, file.body])));
    const receipt = observeGeneratedModule(root, model.nodes, sourceFiles, output, sourceDigest);
    if (receipt === undefined || computeWorktreeDigest(root, listGitVisibleFiles(root)) !== sourceDigest) throw new FailureError("AC_SCHEMA_INVALID", "cli-input-invalid");
    return okEnvelope(requestId, receipt as unknown as Json);
  } catch (error) { return selectedProducerFailureEnvelope(requestId, error, "cli"); }
}
