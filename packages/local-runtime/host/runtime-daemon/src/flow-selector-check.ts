import { checkArchitectureFlowSelectors } from "@archcontext/core/architecture-domain";
import { ARCHCONTEXT_CODE_FACTS_VERSION, FailureError, okEnvelope, type Json, type JsonEnvelope } from "@archcontext/contracts";
import { architectureDocumentationSourceTreeDigest, loadNativeModelFromArchContext, type NativeModel } from "@archcontext/core/projection-engine";
import {
  assertProjectionCodeFactsAvailable,
  codeFactsReadFailure,
  inspectBuiltinRepositoryCodeFactsReadiness,
  loadBuiltinCapabilityProjectionInputs,
  prepareBuiltinProjectionCodeFacts
} from "@archcontext/local-runtime/builtin-code-facts";
import { findRepositoryRoot, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { selectedProducerFailureEnvelope } from "./producer-failure";

/**
 * `archctx flows check`: the P2 flow proof of every capability and the proof status of every
 * declared selector, without rendering. Its control path is daemonless:
 * no daemon, no local store, no runtime state, no task session, no ChangeSet.
 * `noSync` requires a ready existing `code-facts.sqlite` store and reads it strictly read-only.
 */
export function runFlowSelectorCheckCommand(
  cwd: string,
  options: { databasePath?: string; noSync?: boolean } = {},
  inputs?: {
    model: NativeModel;
    files: readonly string[];
    builtinReadySelectors(): ReturnType<typeof loadBuiltinCapabilityProjectionInputs>["selectorEvidence"];
  }
): JsonEnvelope {
  try {
    let root: string;
    try { root = findRepositoryRoot(cwd); }
    catch { throw new FailureError("AC_REPO_NOT_FOUND", "git-worktree-required"); }
    const model = inputs?.model ?? loadNativeModelFromArchContext(root);
    const dbOpt = options.databasePath ? { databasePath: options.databasePath } : {};
    if (inputs || options.noSync) {
      let selectorEvidence: ReturnType<typeof loadBuiltinCapabilityProjectionInputs>["selectorEvidence"];
      if (inputs) {
        selectorEvidence = inputs.builtinReadySelectors();
      } else {
        // A read-only read refuses a store it cannot use as `code-facts-read-not-ready` with the
        // readiness issues, exactly like a stale one; `AC_CODE_FACTS_NOT_READY` is the
        // complete/prepare refusal that points at `doctor` and a reindex (ADR-0058).
        const compatibility = inspectBuiltinRepositoryCodeFactsReadiness(root, { ...dbOpt, tier: "compatibility" });
        if (compatibility.facts.state !== "ready") throw codeFactsReadFailure(compatibility);
        const before = inspectBuiltinRepositoryCodeFactsReadiness(root, { ...dbOpt, tier: "freshness" });
        if (before.facts.state !== "ready") throw codeFactsReadFailure(before);
        selectorEvidence = loadBuiltinCapabilityProjectionInputs(root, model, {
          ...dbOpt,
          importGraphs: false
        }).selectorEvidence;
        const after = inspectBuiltinRepositoryCodeFactsReadiness(root, { ...dbOpt, tier: "freshness" });
        if (after.facts.state !== "ready") throw codeFactsReadFailure(after);
      }
      return okEnvelope("flows.check", checkArchitectureFlowSelectors({
        model, selectorEvidence, codeFacts: { availability: "ready", version: ARCHCONTEXT_CODE_FACTS_VERSION }
      }) as unknown as Json);
    }
    const sourceFiles = listGitVisibleFiles(root);
    const prepared = prepareBuiltinProjectionCodeFacts(root, model, {
      ...dbOpt,
      sourceTreeDigest: architectureDocumentationSourceTreeDigest(root, model, sourceFiles),
      sourceFiles,
      importGraphs: false
    });
    assertProjectionCodeFactsAvailable(root, prepared);
    return okEnvelope("flows.check", checkArchitectureFlowSelectors({
      model,
      selectorEvidence: prepared.selectorEvidence,
      codeFacts: { availability: prepared.handshake.availability, version: prepared.handshake.version }
    }) as unknown as Json);
  } catch (error) {
    return selectedProducerFailureEnvelope("flows.check", error, "flows-check");
  }
}
