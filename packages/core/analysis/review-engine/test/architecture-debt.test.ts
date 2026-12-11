import { expect, test } from "bun:test";
import { architectureDebtReportIssues, type ArchitectureFlowSelectorCheckV2, type CapabilityDependenciesV1, type DocsAnchorsReportV2, type PracticeEnforcementEvaluationV1 } from "@archcontext/contracts";
import { publishedSchemaIssues } from "../../../../contracts/test/published-schemas";
import { completeTaskGate } from "../src/index";
import { dependencyDebtFromMeasurement, evaluateArchitectureDebt, type ArchitectureDebtEvidence } from "../src/architecture-debt";

const anchors: DocsAnchorsReportV2 = {
  schemaVersion: "archcontext.docs-anchors/v2", profile: "default", codeFacts: { availability: "unavailable", reasonCode: "index-missing" },
  summary: { nodes: 0, documents: 0, citations: 0, findings: 0, unchecked: 0, byKind: { "line-moved": 0, "line-out-of-range": 0, "missing-path": 0, "missing-symbol": 0, "unknown-selector": 0 } }, nodes: []
};
const flows: ArchitectureFlowSelectorCheckV2 = { schemaVersion: "archcontext.flow-selector-check/v2", ok: true, codeFacts: { availability: "ready", version: "builtin-v3" },
  summary: { selectors: 0, proven: 0, unproven: 0, usedUnproven: 0 }, selectors: [], capabilities: [] };
const practices = { schemaVersion: "archcontext.practice-enforcement-evaluation/v1", results: [], violations: [], nonBlockingViolations: [], waiversApplied: [], actionsRequired: [] } as unknown as PracticeEnforcementEvaluationV1;
function clean(): ArchitectureDebtEvidence {
  return { scope: { kind: "changed-paths", changedPaths: ["src/a.ts"], capabilityIds: ["capability.a"] },
    ownership: [], anchors, dependencies: { coverage: "complete", coverageReasonCodes: [], items: [] }, flows, stateMachines: { machines: [] }, practices,
    scopedNodeIds: ["capability.a"], capabilityByNodeId: new Map([["capability.a", "capability.a"]]) };
}

test("measured clean input produces no task, and byte stamps are not an input", () => {
  const result = evaluateArchitectureDebt(clean());
  expect(result.coverage).toBe("complete");
  expect(result.items).toEqual([]);
  expect(result.actionsRequired).toEqual([]);
  expect(architectureDebtReportIssues(result)).toEqual([]);
  expect(publishedSchemaIssues("runtime/architecture-debt.schema.json", result)).toEqual([]);
});

test("missing or deferred producers stay partial even next to actionable ownership", () => {
  const input = clean();
  delete input.dependencies; delete input.flows; delete input.practices;
  input.ownership = [{ path: "src/a.ts", nodeIds: [], capabilityIds: [], status: "unowned" }];
  const result = evaluateArchitectureDebt(input);
  expect(result.coverage).toBe("partial");
  expect(result.items.map(item => item.kind)).toEqual(["unowned-path"]);
  expect(result.checks.find(check => check.check === "flows")?.coverage).toBe("unknown");
  expect(result.actionsRequired).toHaveLength(1);
  expect(architectureDebtReportIssues(result)).toEqual([]);
  expect(publishedSchemaIssues("runtime/architecture-debt.schema.json", result)).toEqual([]);
});

test("dependency debt uses producer declarations and scopes either endpoint without changing its count", () => {
  const measured = { imports: { coverage: "complete", reasonCodes: [] }, matrix: [
    { from: "capability.a", to: "capability.a", imports: 1, declared: true },
    { from: "capability.a", to: "capability.b", imports: 3, declared: false },
    { from: "capability.c", to: "capability.d", imports: 9, declared: false },
    { from: "capability.b", to: "capability.a", imports: 2, declared: true }
  ] } as unknown as CapabilityDependenciesV1;
  const dependencies = dependencyDebtFromMeasurement(measured);
  const report = evaluateArchitectureDebt({ ...clean(), dependencies });
  expect(report.items).toHaveLength(1);
  expect(report.items[0]!.details).toMatchObject({ fromCapabilityId: "capability.a", toCapabilityId: "capability.b", importEdgeCount: 3 });
  const all = evaluateArchitectureDebt({ ...clean(), scope: { kind: "repository", changedPaths: [], capabilityIds: [] }, dependencies });
  expect(all.items.filter(item => item.kind === "undeclared-dependency").map(item => ({
    reasonCode: item.reasonCode, fromCapabilityId: item.details.fromCapabilityId, toCapabilityId: item.details.toCapabilityId, importEdgeCount: item.details.importEdgeCount
  })).sort((a,b)=>String(a.fromCapabilityId).localeCompare(String(b.fromCapabilityId)))).toEqual(dependencies.items);
  expect(dependencyDebtFromMeasurement(measured, ["workspace-resolution-failed"]).coverage).toBe("partial");
  expect(architectureDebtReportIssues(report)).toEqual([]);
});

test("a missing flow evidence producer is not a fabricated failed flow", () => {
  const report = evaluateArchitectureDebt({ ...clean(), flows: { ...flows, codeFacts: { availability: "unavailable", version: "builtin-v3" }, capabilities: [
    { capabilityId: "capability.a", p2Status: "unprovable", diagnostics: [{ code: "evidence-missing", detail: "not measured" }] }
  ] } });
  expect(report.items).toEqual([]);
  expect(report.coverageReasonCodes).toContain("flows:code-facts-unavailable");
});

test("a failed proof names the capability and precise flow step without copying provider text", () => {
  const report = evaluateArchitectureDebt({ ...clean(), flows: { ...flows, ok: false, capabilities: [
    { capabilityId: "capability.a", p2Status: "unprovable", diagnostics: [{ code: "selector-unproven", flowId: "flow.a", stepId: "step.write", detail: "raw source must not escape" }] },
    { capabilityId: "capability.b", p2Status: "unprovable", diagnostics: [{ code: "selector-unproven", detail: "unrelated" }] }
  ] } });
  expect(report.items).toHaveLength(1);
  expect(report.items[0]!.details).toEqual({ modelField: "flows.steps.evidence", flowId: "flow.a", stepId: "step.write" });
  expect(JSON.stringify(report)).not.toContain("raw source");
});

test("a changed cited path reaches a different capability's human document, but unrelated citations do not", () => {
  const report = evaluateArchitectureDebt({ ...clean(), anchors: { ...anchors, nodes: [
    { nodeId: "capability.b", documentPath: "docs/b.md", citationCount: 2, unchecked: [], findings: [
      { kind: "line-out-of-range", origin: { kind: "document", path: "docs/b.md", line: 7 }, citation: { text: "src/a.ts:99", path: "src/a.ts", line: 99 }, lineCount: 3 },
      { kind: "missing-path", origin: { kind: "document", path: "docs/b.md", line: 8 }, citation: { text: "src/other.ts", path: "src/other.ts" } }
    ] }
  ] } });
  expect(report.items).toHaveLength(1);
  expect(report.items[0]!.paths).toEqual(["docs/b.md", "src/a.ts"]);
  expect(report.items[0]!.reasonCode).toBe("line-out-of-range");
});

test("debt ids are stable across input ordering and import count changes", () => {
  const input = clean();
  input.dependencies = { coverage: "complete", coverageReasonCodes: [], items: [{ reasonCode: "undeclared-dependency", fromCapabilityId: "capability.a", toCapabilityId: "capability.b", importEdgeCount: 1 }] };
  const first = evaluateArchitectureDebt(input);
  input.dependencies.items[0]!.importEdgeCount = 2;
  expect(evaluateArchitectureDebt(input).items[0]!.id).toBe(first.items[0]!.id);
  expect(architectureDebtReportIssues({ ...first, actionsRequired: [] })).toContain("actionsRequired must name the measured debt actions");
});

test("state machine debt: broken and resolved rules, built-in breaks and stale anchors; unchecked anchors are a gap (SM-S20, SM-S21)", () => {
  const digest = `sha256:${"d".repeat(64)}`;
  const report = evaluateArchitectureDebt({ ...clean(), stateMachines: { machines: [{ id: "state-machine.a.job", capabilityId: "capability.a",
    rules: [{ id: "broken", kind: "never", status: "broken", state: { job: "done" }, path: [] }, { id: "open", kind: "never", status: "finding-open", tracking: "https://example.com/1", state: { job: "done" }, path: [] },
      { id: "resolved", kind: "final", status: "finding-resolved", tracking: "https://example.com/2" }, { id: "holds", kind: "final", status: "holds" }],
    breaks: [{ kind: "unreachable-state", region: "job", state: "lost" }, { kind: "dead-step", event: "retry", step: 2 }, { kind: "deadlock", state: { job: "stuck" }, path: [], count: 1 }],
    anchors: [{ owner: "region", ownerId: "job", path: "src/job.ts", status: "anchor-changed", digest },
      { owner: "event", ownerId: "claim", path: "src/job.ts", symbol: "Store.claim", status: "confirmed", digest },
      { owner: "event", ownerId: "retry", path: "src/retry.ts", symbol: "Store.retry", status: "unchecked", reason: "index-missing" },
      { owner: "event", ownerId: "done", path: "src/gone.ts", symbol: "done", status: "anchor-missing-path" }] }] } });
  const machineCheck = report.checks.find(check => check.check === "state-machines")!;
  expect(machineCheck).toEqual({ check: "state-machines", coverage: "partial", reasonCodes: ["index-missing"] });
  expect(report.items.map(item => [item.kind, item.reasonCode, item.paths, item.details]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
    ["state-machine-rule", "dead-step", [], { stateMachineId: "state-machine.a.job", event: "retry", step: 2 }],
    ["state-machine-rule", "deadlock", [], { stateMachineId: "state-machine.a.job" }],
    ["state-machine-rule", "finding-resolved", [], { stateMachineId: "state-machine.a.job", ruleId: "resolved" }],
    ["state-machine-rule", "rule-broken", [], { stateMachineId: "state-machine.a.job", ruleId: "broken" }],
    ["state-machine-rule", "unreachable-state", [], { stateMachineId: "state-machine.a.job", region: "job", state: "lost" }],
    ["state-machine-stale", "anchor-changed", ["src/job.ts"], { stateMachineId: "state-machine.a.job", owner: "region", ownerId: "job" }],
    ["state-machine-stale", "anchor-missing-path", ["src/gone.ts"], { stateMachineId: "state-machine.a.job", owner: "event", ownerId: "done", symbol: "done" }]
  ]);
  expect(report.items.every(item => item.action === "archctx state-machines check --json" && item.nodeIds[0] === "capability.a" && item.capabilityIds[0] === "capability.a")).toBe(true);
  expect(architectureDebtReportIssues(report)).toEqual([]);
  expect(publishedSchemaIssues("runtime/architecture-debt.schema.json", report)).toEqual([]);
});

const gateInput = { taskSessionId: "task.debt", posture: "normal" as const, headSha: "abc", currentHeadSha: "abc",
  worktreeDigest: `sha256:${"a".repeat(64)}`, modelDigest: `sha256:${"b".repeat(64)}`, codeFactsDigest: `sha256:${"c".repeat(64)}` };

test("completion gates measured debt and returns the same report with repair actions", () => {
  const debt = evaluateArchitectureDebt({ ...clean(),
    ownership: [{ path: "src/a.ts", nodeIds: [], capabilityIds: [], status: "unowned" }],
    dependencies: { coverage: "complete", coverageReasonCodes: [], items: [{ reasonCode: "undeclared-dependency", fromCapabilityId: "capability.a", toCapabilityId: "capability.b", importEdgeCount: 1 }] },
    flows: { ...flows, ok: false, capabilities: [{ capabilityId: "capability.a", p2Status: "unprovable", diagnostics: [{ code: "selector-unproven", flowId: "flow.a", stepId: "step.a", detail: "not copied" }] }] }
  });
  const review = completeTaskGate({ ...gateInput, architectureDebt: debt });
  expect(review.result).toBe("fail_action_required");
  expect(review.findings.map(finding => finding.id).sort()).toEqual(debt.items.map(item => item.id));
  expect(review.actionsRequired).toEqual(debt.actionsRequired);
  expect(review.debt).toEqual(debt);
  expect(publishedSchemaIssues("runtime/review-result.schema.json", review)).toEqual([]);
});

test("real coverage gaps give one warning without repair actions, intentional disabled checks do not", () => {
  const evidence = clean(); delete evidence.dependencies; delete evidence.flows;
  const debt = evaluateArchitectureDebt({ ...evidence, unavailable: { dependencies: ["index-missing"], flows: ["index-missing"] } });
  const review = completeTaskGate({ ...gateInput, architectureDebt: debt });
  expect(review.result).toBe("pass_with_warnings");
  expect(review.findings).toHaveLength(1);
  expect(review.findings[0]).toMatchObject({ type: "architecture-debt-coverage", severity: "warning" });
  expect(review.findings[0]!.message).toContain("coverage=partial");
  expect(review.findings[0]!.message).toContain("dependencies:index-missing");
  expect(review.actionsRequired).toEqual([]);
  const disabled = clean(); delete disabled.practices;
  expect(completeTaskGate({ ...gateInput, architectureDebt: evaluateArchitectureDebt({ ...disabled, unavailable: { practices: ["not-enabled"] } }) }).result).toBe("pass");
  expect(completeTaskGate({ ...gateInput, architectureDebt: evaluateArchitectureDebt({ ...disabled }) }).result).toBe("pass_with_warnings");
});

test("stale task skips debt findings and does not publish debt as its judgment", () => {
  const debt = evaluateArchitectureDebt({ ...clean(), ownership: [{ path: "src/a.ts", nodeIds: [], capabilityIds: [], status: "unowned" }] });
  const review = completeTaskGate({ ...gateInput, headSha: "old", architectureDebt: debt });
  expect(review.findings.map(finding => finding.type)).toEqual(["stale-context"]);
  expect(review.debt).toBeUndefined();
  expect(review.extensions.architectureDebtChecksSkipped).toBe("stale-context");
  expect(review.actionsRequired).toEqual(["archctx prepare --task <task>"]);
});

test("completion rejects inconsistent debt digest or missing debt actions", () => {
  const debt = evaluateArchitectureDebt(clean());
  expect(() => completeTaskGate({ ...gateInput, architectureDebt: { ...debt, digest: "bad" } })).toThrow("architecture-debt-report-invalid");
});
