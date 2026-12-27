import {
  ARCHCONTEXT_CODE_FACTS_PROVIDER,
  ARCHCONTEXT_CODE_FACTS_VERSION,
  CODE_FACTS_ISSUE_MESSAGES,
  FailureError,
  NativeContextError,
  RUNTIME_VERIFY_SCHEMA_VERSION,
  okEnvelope,
  type Json,
  type JsonEnvelope,
  type ModelValidationResult,
  type RuntimeVerifyCheck,
  type RuntimeVerifyV2
} from "@archcontext/contracts";
import { loadNativeModelFromModelFiles } from "@archcontext/core/projection-engine";
import { loadStateMachinesFromArchContext } from "@archcontext/core/state-machine-engine";
import { findRepositoryRoot, isGitRevisionArgument, listGitVisibleFiles, readHeadSha, resolveNativeGitSnapshot } from "@archcontext/local-runtime/git-adapter";
import { listModelFiles, validateRepositoryModel } from "@archcontext/local-runtime/model-store-yaml";
import {
  assertBuiltinRepositoryCodeFactsReady,
  builtinCodeFactsStorePresent,
  builtinRepositoryImportPairs,
  codeFactsReadFailure,
  inspectBuiltinRepositoryCodeFactsReadiness,
  loadBuiltinCapabilityProjectionInputs,
  openBuiltinSymbolReader,
  prepareBuiltinArchitectureDocumentationProjectionSnapshot,
  type BuiltinSymbolReaderResult
} from "@archcontext/local-runtime/builtin-code-facts";
import { runArchitectureDebtCommand } from "./architecture-debt";
import { runConstraintCheckCommand } from "./constraints-check";
import { runDocsAnchorsCommand } from "./docs-anchors";
import { runFlowSelectorCheckCommand } from "./flow-selector-check";
import { selectedProducerFailureEnvelope } from "./producer-failure";
import { runProjectionCheckCommand } from "./projection-check";
import { runProjectionSnapshotCommand } from "./projection-service";
import { runProjectionVerifyPrCommand } from "./projection-writer";
import { publicFailureEnvelope } from "./public-operation-failure";
import { runStateMachineCheckCommand } from "./state-machine-check";

export function modelValidationEnvelope(result: ModelValidationResult): JsonEnvelope {
  if (result.allowedTargetErrors?.length) {
    return publicFailureEnvelope("validate", "AC_SCHEMA_INVALID", "constraint-model-invalid", { issueCount: result.allowedTargetErrors.length });
  }
  // SAFETY: ModelValidationResult contains only JSON fields.
  return okEnvelope("validate", result as unknown as Json);
}

export interface RuntimeVerifyOptions {
  databasePath?: string;
}

/** Read the PR worktree in-process. Each producer owns its report and failure semantics. */
export function runRuntimeVerifyCommand(cwd: string, base: string, options: RuntimeVerifyOptions = {}): JsonEnvelope {
  let root: string;
  try { root = findRepositoryRoot(cwd); }
  catch { return publicFailureEnvelope("verify", "AC_REPO_NOT_FOUND", "git-worktree-required"); }
  if (!isGitRevisionArgument(base)) return publicFailureEnvelope("verify", "AC_SCHEMA_INVALID", "cli-input-invalid");
  try {
    const { commitSha: baseSha } = resolveNativeGitSnapshot(root, base);
    const { commitSha: headSha } = resolveNativeGitSnapshot(root, "HEAD");
    const revisions = { baseSha, headSha };
    const modelFiles = once(() => listModelFiles(root));
    const model = once(() => loadNativeModelFromModelFiles(new Map(modelFiles().map(file => [file.path, file.body]))));
    const machines = once(() => loadStateMachinesFromArchContext(root, model().nodes));
    const files = once(() => listGitVisibleFiles(root));
    // Verify measures the checkout's YAML even when standalone validate serves YAML authority.
    const validate = check<ModelValidationResult>("validate", "cli", () => modelValidationEnvelope(validateRepositoryModel(root, modelFiles())));

    const inputs = { modelFiles, model, machines, files };
    const codeFacts = verifyBuiltinCodeFacts(root, options.databasePath);
    let checks: Omit<RuntimeVerifyV2["checks"], "validate">;
    try {
      const found = readChecks(root, base, revisions, inputs, codeFacts);
      // Recheck freshness after all producers finish; if the index or sources moved mid-verify,
      // keep pure model checks and mark code-facts-dependent checks retryably not-ready.
      checks = codeFacts.unchanged() ? found : readChecks(root, base, revisions, inputs, verifyMovingCodeFacts());
    } finally {
      codeFacts.close?.();
    }
    if (readHeadSha(root) !== headSha) throw new NativeContextError("native-context-input-changed", { category: "head-or-tree" });
    const result: RuntimeVerifyV2 = { schemaVersion: RUNTIME_VERIFY_SCHEMA_VERSION, base, ...revisions, checks: { validate, ...checks } };
    // SAFETY: The existing producer reports and failure envelopes contain only JSON fields.
    return okEnvelope("verify", result as unknown as Json);
  } catch (error) {
    return selectedProducerFailureEnvelope("verify", error, "cli");
  }
}

interface VerifyModelInputs {
  modelFiles(): ReturnType<typeof listModelFiles>;
  model(): ReturnType<typeof loadNativeModelFromModelFiles>;
  machines(): ReturnType<typeof loadStateMachinesFromArchContext>;
  files(): string[];
}

interface VerifyCodeFactsAdapter {
  symbols: BuiltinSymbolReaderResult;
  builtinReadySelectors: () => ReturnType<typeof loadBuiltinCapabilityProjectionInputs>["selectorEvidence"];
  prepareBuiltinSnapshot: (model: ReturnType<VerifyModelInputs["model"]>, sourceFiles: string[]) => ReturnType<typeof prepareBuiltinArchitectureDocumentationProjectionSnapshot>;
  assertCodeFactsCompatible(): void;
  readImports: typeof builtinRepositoryImportPairs;
  unchanged(): boolean;
  close?: () => void;
}

function readChecks(root: string, base: string, revisions: { baseSha: string; headSha: string }, inputs: VerifyModelInputs, codeFacts: VerifyCodeFactsAdapter): Omit<RuntimeVerifyV2["checks"], "validate"> {
  const { model, machines, files } = inputs;
  const { symbols, builtinReadySelectors, prepareBuiltinSnapshot, assertCodeFactsCompatible, readImports } = codeFacts;
  const docs = () => runDocsAnchorsCommand(root, {}, { model: model(), files: files(), symbols });
  // Debt uses the same docs evaluation, including its producer failure if it refused.
  const readDocs = once(() => capture("docs.anchors", "docs-anchors", docs));
  return {
    flows: check("flows.check", "flows-check", () => runFlowSelectorCheckCommand(root, {}, {
      model: model(),
      files: files(),
      builtinReadySelectors
    })),
    "state-machines": check("state-machines.check", "state-machines-check", () => runStateMachineCheckCommand(root, { machines: machines(), files: new Set(files()), symbols })),
    constraints: check("constraints.check", "cli", () => runConstraintCheckCommand(root, { modelFiles: inputs.modelFiles(), model, files, readImports })),
    docs: check("docs.anchors", "docs-anchors", readDocs),
    projection: check("projection.verify-pr", "public-operation", () => runProjectionVerifyPrCommand({
      cwd: root, base, revisions,
      snapshot: () => runProjectionSnapshotCommand(root, { model, files }),
      check: (request) => runProjectionCheckCommand(request, root, {
        model, machines,
        prepareCodeFacts: () => prepareBuiltinSnapshot(model(), files())
      })
    })),
    debt: check("debt", "debt", () => runArchitectureDebtCommand(root, {}, {}, { model, machines, files, symbols, docs: readDocs, assertCodeFactsCompatible }))
  };
}

function verifyBuiltinCodeFacts(root: string, databasePath?: string): VerifyCodeFactsAdapter {
  const dbOpt = databasePath ? { databasePath } : {};
  const hasStore = builtinCodeFactsStorePresent(root, databasePath);
  const symbols = openBuiltinSymbolReader(root, dbOpt);
  const readiness = once(() => inspectBuiltinRepositoryCodeFactsReadiness(root, { ...dbOpt, tier: "freshness" }));
  const assertReady = () => {
    const r = readiness();
    if (r.facts.state === "index-missing") throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-missing");
    if (r.facts.state === "unavailable") throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed");
    if (r.facts.state !== "ready") throw codeFactsReadFailure(r);
  };
  return {
    symbols,
    builtinReadySelectors: () => {
      assertReady();
      return loadBuiltinCapabilityProjectionInputs(root, loadNativeModelFromModelFiles(new Map(listModelFiles(root).map((f) => [f.path, f.body]))), {
        ...dbOpt,
        importGraphs: false
      }).selectorEvidence;
    },
    prepareBuiltinSnapshot: (m, sourceFiles) => {
      assertReady();
      return prepareBuiltinArchitectureDocumentationProjectionSnapshot(root, m, { ...dbOpt, sourceFiles, indexSynced: true });
    },
    assertCodeFactsCompatible() {
      if (hasStore) assertBuiltinRepositoryCodeFactsReady(root, { ...dbOpt, tier: "compatibility" });
    },
    readImports: ((r, limit, digest, f) => {
      const state = readiness().facts.state;
      if (state !== "ready") {
        throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", state === "index-missing" ? "index-missing" : "index-open-failed");
      }
      return builtinRepositoryImportPairs(r, limit, digest, f, dbOpt);
    }) satisfies typeof builtinRepositoryImportPairs,
    unchanged() {
      if (!hasStore) return true;
      try {
        const before = readiness();
        if (before.facts.state === "ready") {
          const after = inspectBuiltinRepositoryCodeFactsReadiness(root, { ...dbOpt, tier: "freshness" });
          return after.facts.state === "ready";
        }
        return true;
      } catch {
        return false;
      }
    },
    close() {
      if (symbols.availability === "ready") symbols.reader.close();
    }
  };
}

function verifyMovingCodeFacts(): VerifyCodeFactsAdapter {
  const moving = {
    facts: {
      schemaVersion: "archcontext.repository-code-facts/v2" as const,
      provider: ARCHCONTEXT_CODE_FACTS_PROVIDER,
      state: "not-ready" as const,
      indexPresent: true as const,
      codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
      indexBuiltWithVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
      extractionVersion: { builtWith: null, current: null },
      indexState: "building",
      reindexRecommended: false,
      pendingRefs: null,
      pendingChanges: null,
      issues: [{ code: "index-incomplete" as const, message: CODE_FACTS_ISSUE_MESSAGES["index-incomplete"] }]
    },
    retryable: true
  };
  return {
    symbols: { availability: "unavailable", reasonCode: "index-open-failed" },
    builtinReadySelectors() { throw codeFactsReadFailure(moving); },
    prepareBuiltinSnapshot() { throw codeFactsReadFailure(moving); },
    assertCodeFactsCompatible() {
      throw new FailureError("AC_CODE_FACTS_NOT_READY", "code-facts-not-ready", { issues: moving.facts.issues }, {
        action: "rebuild-code-facts",
        retryable: true
      });
    },
    readImports() { throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed"); },
    unchanged() { return true; }
  };
}

type CheckStage = Parameters<typeof selectedProducerFailureEnvelope>[2];
function capture(requestId: string, stage: CheckStage, read: () => JsonEnvelope): JsonEnvelope {
  try { return read(); }
  catch (error) { return selectedProducerFailureEnvelope(requestId, error, stage); }
}

function check<T>(requestId: string, stage: CheckStage, read: () => JsonEnvelope): RuntimeVerifyCheck<T> {
  const result = capture(requestId, stage, read);
  // SAFETY: Each check calls its typed producer and keeps the payload or failure exactly as emitted.
  return result.ok ? { ok: true, data: result.data as T } : { ok: false, error: result.error! };
}

/** Share the success or the producer refusal for the duration of this call only. */
function once<T>(read: () => T): () => T {
  let result: { value: T } | { error: unknown } | undefined;
  return () => {
    if (result === undefined) {
      try { result = { value: read() }; }
      catch (error) { result = { error }; }
    }
    if ("error" in result) throw result.error;
    return result.value;
  };
}
