import {
  ARCHITECTURE_DEBT_CHECKS, architectureDebtReportIssues, contractDriftPacketIssues, FailureError, failureEnvelope, knownFailure, normalizeFailureResult, isRepoRelativePosixPath, okEnvelope,
  type ArchContextErrorCode, type StrictFailure,
  type ArchitectureDebtReportV1, type Json, type JsonEnvelope, type PracticeEnforcementEvaluationV1, type StateMachineV1
} from "@archcontext/contracts";
import { resolveOwnership } from "@archcontext/core/module-statistics";
import { ancestorChain, loadNativeModelFromArchContext, nativeNodeSource, type NativeModel } from "@archcontext/core/projection-engine";
import { evaluateArchitectureDebt, type ArchitectureDebtEvidence } from "@archcontext/core/review-engine";
import { checkStateMachines, loadStateMachinesFromArchContext } from "@archcontext/core/state-machine-engine";
import { findRepositoryRoot, isGitRevisionArgument, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import {
  assertBuiltinRepositoryCodeFactsReady,
  builtinCodeFactsStorePresent,
  type BuiltinSymbolReaderResult,
  type RepositoryCodeFactsInspectionOptions
} from "@archcontext/local-runtime/builtin-code-facts";
import { selectedProducerFailure, selectedProducerFailureEnvelope } from "./producer-failure";
export { selectedProducerFailure, selectedProducerFailureEnvelope } from "./producer-failure";
import { hasIntentConfiguration } from "@archcontext/core/practice-catalog";
import { readArchitectureDebtCodeFacts } from "./architecture-debt-code-facts";
import { readIncrementalContractDrift, readIncrementalContractDriftAsync } from "./contract-drift";
export { readIncrementalContractDrift, readIncrementalContractDriftAsync };
import { runDocsAnchorsCommand } from "./docs-anchors";
import { stateMachineAnchors } from "./state-machine-anchors";
import type { DocsAnchorsReportV2 } from "@archcontext/contracts";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface ArchitectureDebtReadInput { changedPaths?: string[] }

interface ArchitectureDebtReadInputs {
  model(): NativeModel;
  files(): string[];
  docs(): JsonEnvelope;
  machines(): readonly StateMachineV1[];
  symbols: BuiltinSymbolReaderResult;
  assertCodeFactsCompatible(): void;
}

/**
 * Edit-time debt (#328's measured >3s falsifier): ownership, human citation, state machine anchor,
 * and incremental intent contract-drift checks only.
 * This function does not open a runtime session, sync CodeGraph, render or write any state.
 * Unmeasured dependency/flow/practice checks remain explicit gaps, never a clean full verdict.
 */
export function readArchitectureDebt(root: string, input: ArchitectureDebtReadInput = {}, inputs?: ArchitectureDebtReadInputs): ArchitectureDebtReportV1 {
  try {
    const { model, files, evidence } = readArchitectureDebtEvidence(root, input, inputs);
    const contractDrift = hasIntentConfiguration(root)
      ? readIncrementalContractDrift(root, { changedPaths: evidence.scope.changedPaths, model, files })
      : undefined;
    return checkedDebt({ ...evidence,
      ...(contractDrift === undefined ? {} : { contractDrift }),
      unavailable: { dependencies: ["deferred-to-complete"], flows: ["deferred-to-complete"], practices: ["deferred-to-complete"] }
    });
  } catch (error) { throw selectedProducerFailure(error, "debt"); }
}

/** Repository-wide completion measurement; practice evidence stays owned by the daemon. */
export function readCompleteTaskArchitectureDebt(root: string, practices?: PracticeEnforcementEvaluationV1): ArchitectureDebtReportV1 {
  try {
    if (!existsSync(join(root, ".archcontext/manifest.yaml"))) return unadoptedDebt();
    const { model, files, evidence } = readArchitectureDebtEvidence(root, {});
    const codeFacts = readArchitectureDebtCodeFacts(root, model);
    const contractDrift = hasIntentConfiguration(root)
      ? readIncrementalContractDrift(root, { model, files })
      : undefined;
    return checkedDebt({ ...evidence, ...codeFacts, practices,
      ...(contractDrift === undefined ? {} : { contractDrift }),
      unavailable: { ...codeFacts.unavailable, ...(practices === undefined ? { practices: ["not-enabled"] } : {}) }
    });
  } catch (error) { throw selectedProducerFailure(error, "debt"); }
}

export function unadoptedDebt(): ArchitectureDebtReportV1 {
  return checkedDebt({ scope: { kind: "repository", changedPaths: [], capabilityIds: [] },
    unavailable: Object.fromEntries(ARCHITECTURE_DEBT_CHECKS.map(check => [check, ["model-not-adopted"]])) });
}

function checkedDebt(evidence: ArchitectureDebtEvidence): ArchitectureDebtReportV1 {
  const report = evaluateArchitectureDebt(evidence);
  if (architectureDebtReportIssues(report).length > 0) {
    throw new ArchitectureDebtReadError("AC_SCHEMA_INVALID", "Architecture debt evidence violates its contract", "debt-report-invalid");
  }
  return report;
}

function readArchitectureDebtEvidence(root: string, input: ArchitectureDebtReadInput, inputs?: ArchitectureDebtReadInputs): { model: NativeModel; files: string[]; evidence: ArchitectureDebtEvidence } {
  if (input.changedPaths !== undefined && (!Array.isArray(input.changedPaths) || input.changedPaths.some(path => typeof path !== "string"))) {
    throw new ArchitectureDebtReadError("AC_SCHEMA_INVALID", "changedPaths must be an array of paths", "changed-path-invalid");
  }
  const changedPaths = [...new Set(input.changedPaths ?? [])].sort();
  if (changedPaths.some(path => !isRepoRelativePosixPath(path))) throw new ArchitectureDebtReadError("AC_SCHEMA_INVALID", "changedPaths must contain repository-relative POSIX paths", "changed-path-invalid");
  if (!existsSync(join(root, ".archcontext/manifest.yaml"))) throw new ArchitectureDebtReadError("AC_MODEL_ADOPTION_REQUIRED", "Architecture debt requires an adopted architecture model", "model-missing");
  const model = inputs?.model() ?? loadNativeModelFromArchContext(root);
  const files = inputs?.files() ?? listGitVisibleFiles(root);
  const visible = new Set(files);
  // Model/policy edits can change any capability's obligations. Source and human-doc edits stay scoped.
  const repository = changedPaths.length === 0 || changedPaths.some(path => path.startsWith(".archcontext/"));
  const measuredPaths = repository ? files : changedPaths.filter(path => visible.has(path));
  const owners = resolveOwnership(model.nodes, measuredPaths);
  const capabilityByNodeId = nodeCapabilities(model);
  const touchedNodeIds = new Set<string>();
  for (const entry of owners.byPath.values()) for (const id of entry.owners) touchedNodeIds.add(id);
  for (const node of model.nodes) {
    const entrypoints = nativeNodeSource(node)?.entrypoints ?? [];
    if (entrypoints.some(entry => changedPaths.includes(entry.path)
      || entry.symbols.some(symbol => symbol.sinks.some(sink => changedPaths.includes(sink.path))))) touchedNodeIds.add(node.id);
  }
  const capabilityIds = [...new Set((repository ? model.nodes.map(node => node.id) : [...touchedNodeIds])
    .flatMap(id => capabilityByNodeId.has(id) ? [capabilityByNodeId.get(id)!] : []))].sort();
  const scopedNodeIds = model.nodes.filter(node => touchedNodeIds.has(node.id)
    || capabilityIds.includes(capabilityByNodeId.get(node.id) ?? "")).map(node => node.id);
  const unowned = new Set(owners.unownedPaths);
  const ownership: NonNullable<ArchitectureDebtEvidence["ownership"]> = [...owners.byPath].flatMap(([path, entry]) => {
    if (!entry.ambiguous && !unowned.has(path)) return [];
    return [{ path, nodeIds: entry.owners, capabilityIds: entry.owners.flatMap(id => capabilityByNodeId.has(id) ? [capabilityByNodeId.get(id)!] : []),
      status: entry.ambiguous ? "ambiguous" as const : "unowned" as const }];
  });
  // Ownership and citations use the same call-local model/file discovery. A new
  // invocation still reads both again, so edits and repairs are never cached.
  const anchors = inputs?.docs() ?? runDocsAnchorsCommand(root, {}, { model, files });
  if (!anchors.ok) {
    const normalized = normalizeFailureResult(anchors, "debt", "docs.anchors") as JsonEnvelope;
    const failure = normalized.error!;
    throw new ArchitectureDebtReadError(failure.code, failure.message, failure.reasonCode!, failure.details, failure);
  }
  return { model, files, evidence: {
    scope: { kind: repository ? "repository" : "changed-paths", changedPaths, capabilityIds },
    // SAFETY: The successful docs producer validated its report before wrapping it.
    ownership, anchors: anchors.data as unknown as DocsAnchorsReportV2, stateMachines: stateMachineEvidence(root, model, visible, repository ? undefined : changedPaths, inputs),
    scopedNodeIds, capabilityByNodeId
  } };
}

/**
 * The repository read checks every rule and anchor without the protection run. A changed-paths
 * read checks no rule and only the anchors on changed paths or with a callee on them: a rule
 * result depends only on the model, and a changed model file already widens the read to the
 * repository.
 */
function stateMachineEvidence(root: string, model: NativeModel, files: ReadonlySet<string>, changedPaths: string[] | undefined, inputs?: ArchitectureDebtReadInputs): NonNullable<ArchitectureDebtEvidence["stateMachines"]> {
  const machines = inputs?.machines() ?? loadStateMachinesFromArchContext(root, model.nodes);
  const anchors = stateMachineAnchors(root, machines, { files, symbols: inputs?.symbols, ...(changedPaths === undefined ? {} : { paths: new Set(changedPaths) }) });
  if (changedPaths === undefined) {
    return { machines: checkStateMachines(machines, { protection: false }).map((machine, index) => ({ ...machine, anchors: anchors[index]! })) };
  }
  return { machines: machines.flatMap((machine, index) => anchors[index]!.length === 0 ? []
    : [{ id: machine.id, capabilityId: machine.capabilityId, rules: [], breaks: [], anchors: anchors[index]! }]) };
}

export function runArchitectureDebtCommand(cwd: string, input: ArchitectureDebtReadInput & { complete?: boolean } = {}, codeFactsOptions: RepositoryCodeFactsInspectionOptions = {}, inputs?: ArchitectureDebtReadInputs): JsonEnvelope {
  let root: string;
  try { root = findRepositoryRoot(cwd); }
  catch { return failureEnvelope("debt", knownFailure("AC_REPO_NOT_FOUND", "git-worktree-required", { checks: ["ownership", "anchors"] })); }
  try {
    if (input.complete) {
      // SAFETY: Debt reports contain only JSON fields, including their coverage metadata.
      return okEnvelope("debt", readCompleteTaskArchitectureDebt(root) as unknown as Json);
    }
    // Checkpoint can report partial ownership/anchor debt without an index. A present but
    // incompatible index must be repaired, rather than treated as usable code facts.
    if (inputs) inputs.assertCodeFactsCompatible();
    else if (builtinCodeFactsStorePresent(root, codeFactsOptions.databasePath)) {
      assertBuiltinRepositoryCodeFactsReady(root, {
        ...(codeFactsOptions.databasePath ? { databasePath: codeFactsOptions.databasePath } : {}),
        tier: "compatibility"
      });
    }
    // SAFETY: Debt reports contain only JSON fields.
    return okEnvelope("debt", readArchitectureDebt(root, input, inputs) as unknown as Json);
  }
  catch (error) { return selectedProducerFailureEnvelope("debt", error, "debt"); }
}

export function runContractDriftCommand(
  cwd: string,
  requestId: "checkpoint" | "debt",
  options: {
    changedPaths?: readonly string[];
    baseRef?: string;
    databasePath?: string;
    checkProjectionFreshness?: boolean;
  } = {}
): JsonEnvelope {
  try {
    const changedPaths = [...new Set(options.changedPaths ?? [])].sort();
    if (changedPaths.some((p) => !isRepoRelativePosixPath(p))) {
      return failureEnvelope(requestId, knownFailure("AC_SCHEMA_INVALID", "changed-path-invalid"));
    }
    if (options.baseRef !== undefined && !isGitRevisionArgument(options.baseRef)) {
      return failureEnvelope(requestId, knownFailure("AC_SCHEMA_INVALID", "cli-input-invalid"));
    }
    let root: string;
    try {
      root = findRepositoryRoot(cwd);
    } catch {
      return failureEnvelope(requestId, knownFailure("AC_REPO_NOT_FOUND", "git-worktree-required"));
    }
    const packet = readIncrementalContractDrift(root, {
      ...(changedPaths.length > 0 ? { changedPaths } : {}),
      ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
      ...(options.databasePath !== undefined ? { databasePath: options.databasePath } : {}),
      allowUnconfigured: true,
      ...(options.checkProjectionFreshness ? { checkProjectionFreshness: true } : {})
    });
    if (!packet || contractDriftPacketIssues(packet).length > 0) {
      return failureEnvelope(requestId, knownFailure("AC_SCHEMA_INVALID", "debt-report-invalid"));
    }
    return okEnvelope(requestId, packet as unknown as Json);
  } catch (error) {
    return selectedProducerFailureEnvelope(requestId, error, "debt");
  }
}

function nodeCapabilities(model: NativeModel): Map<string, string> {
  const parents = new Map(model.nodes.map(node => [node.id, node.parent]));
  const capabilities = new Set(model.nodes.filter(node => node.kind === "capability").map(node => node.id));
  return new Map(model.nodes.flatMap(node => {
    const owner = [...ancestorChain(node.id, parents)].find(id => capabilities.has(id));
    return owner ? [[node.id, owner] as const] : [];
  }));
}

export class ArchitectureDebtReadError extends FailureError<ArchContextErrorCode> {
  constructor(code: ArchContextErrorCode, _message: string, reasonCode: string, details: unknown = { checks: ["ownership", "anchors"] }, attributes: Partial<StrictFailure> = {}) {
    super(code, reasonCode, details, attributes);
    this.name = "ArchitectureDebtReadError";
  }
}
