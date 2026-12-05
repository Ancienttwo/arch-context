import { FailureError, okEnvelope, type Json, type JsonEnvelope } from "@archcontext/contracts";
import { architectureDocumentationSourceTreeDigest, checkArchitectureFlowSelectors, loadNativeModelFromArchContext, type NativeModel } from "@archcontext/core/projection-engine";
import { assertProjectionCodeFactsAvailable, loadCapabilityCodeGraphProjectionInputs, prepareProjectionCodeFacts, REQUIRED_CODEGRAPH_VERSION, seedProjectionCodeGraphIndex } from "@archcontext/local-runtime/codegraph-adapter";
import {
  assertBuiltinRepositoryCodeFactsReady,
  inspectBuiltinRepositoryCodeFactsReadiness,
  loadBuiltinCapabilityProjectionInputs,
  prepareBuiltinProjectionCodeFacts,
  resolveEffectiveRepositoryProvider
} from "@archcontext/local-runtime/builtin-code-facts";
import type { CodeGraphReadSession } from "../../codegraph-adapter/src/read-session";
import { codeFactsReadFailure, withReadyCodeGraphIndex } from "../../codegraph-adapter/src/ready-index-read";
import { findRepositoryRoot, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { selectedProducerFailureEnvelope } from "./producer-failure";

/**
 * `archctx flows check`: the P2 flow proof of every capability and the proof status of every
 * declared selector, without rendering. Its control path is daemonless:
 * no daemon, no local store, no runtime state, no task session, no ChangeSet. It takes the same
 * CodeGraph handshake as a projection (version, status, `codegraph sync`) and reads selector
 * evidence through the same producer, but skips the import-graph query and every renderer.
 * `noSync` requires a ready existing index and reads it in-process and read-only (ADR-0058).
 */
export function runFlowSelectorCheckCommand(cwd: string, options: { binary?: string; noSync?: boolean } = {}, inputs?: {
  model: NativeModel;
  files: readonly string[];
  readySession?(): CodeGraphReadSession;
  builtinReadySelectors?(): ReturnType<typeof loadBuiltinCapabilityProjectionInputs>["selectorEvidence"];
}): JsonEnvelope {
  try {
    let root: string;
    try { root = findRepositoryRoot(cwd); }
    catch { throw new FailureError("AC_REPO_NOT_FOUND", "git-worktree-required"); }
    const model = inputs?.model ?? loadNativeModelFromArchContext(root);
    const useBuiltin = !options.binary && !inputs?.readySession && (
      Boolean(inputs?.builtinReadySelectors) ||
      resolveEffectiveRepositoryProvider(root, { forceCodeGraph: Boolean(options.binary) }) === "builtin"
    );
    if (inputs || options.noSync) {
      let selectorEvidence;
      if (inputs?.builtinReadySelectors) {
        selectorEvidence = inputs.builtinReadySelectors();
      } else if (useBuiltin) {
        assertBuiltinRepositoryCodeFactsReady(root, { tier: "compatibility" });
        const readiness = inspectBuiltinRepositoryCodeFactsReadiness(root, { tier: "freshness" });
        if (readiness.facts.state !== "ready") throw codeFactsReadFailure(readiness);
        selectorEvidence = loadBuiltinCapabilityProjectionInputs(root, model, { importGraphs: false }).selectorEvidence;
      } else if (inputs?.readySession) {
        selectorEvidence = loadCapabilityCodeGraphProjectionInputs(root, model, {
          sourceFiles: inputs.files, importGraphs: false, session: inputs.readySession()
        }).selectorEvidence;
      } else {
        selectorEvidence = withReadyCodeGraphIndex(root, graph => loadCapabilityCodeGraphProjectionInputs(root, model, {
          importGraphs: false,
          // The read session owns the handle, including the post-read revision check.
          selectorIndexFactory: () => ({
            getNodesByName: name => graph.getNodesByName(name),
            getNodesInFile: path => graph.getNodesInFile(path),
            getNode: id => graph.getNode(id),
            getOutgoingEdges: id => graph.getOutgoingEdges(id),
            close: () => undefined
          })
        }).selectorEvidence);
      }
      return okEnvelope("flows.check", checkArchitectureFlowSelectors({
        model, selectorEvidence, codeGraph: { availability: "ready", version: REQUIRED_CODEGRAPH_VERSION }
      }) as unknown as Json);
    }
    const sourceFiles = listGitVisibleFiles(root);
    const prepared = useBuiltin
      ? prepareBuiltinProjectionCodeFacts(root, model, {
          sourceTreeDigest: architectureDocumentationSourceTreeDigest(root, model, sourceFiles),
          sourceFiles,
          importGraphs: false
        })
      : (() => {
          seedProjectionCodeGraphIndex(root, options.binary ? { binary: options.binary } : {});
          const refreshedFiles = listGitVisibleFiles(root);
          return prepareProjectionCodeFacts(root, model, {
            sourceTreeDigest: architectureDocumentationSourceTreeDigest(root, model, refreshedFiles),
            sourceFiles: refreshedFiles,
            importGraphs: false,
            ...(options.binary ? { binary: options.binary } : {})
          });
        })();
    assertProjectionCodeFactsAvailable(root, prepared);
    return okEnvelope("flows.check", checkArchitectureFlowSelectors({
      model,
      selectorEvidence: prepared.selectorEvidence,
      codeGraph: { availability: prepared.handshake.availability, version: prepared.handshake.actualVersion }
    }) as unknown as Json);
  } catch (error) {
    return selectedProducerFailureEnvelope("flows.check", error, "flows-check");
  }
}
