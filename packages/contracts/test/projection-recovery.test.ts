import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ERROR_CATALOG, PROJECTION_APPLY_RECOVERY_BINDING_SCHEMA_VERSION, PROJECTION_COMMITTED_MANUAL_ONLY, failureEnvelope, failureIssues, knownFailure, normalizeFailureResult, projectionApplyCommittedDetails, projectionApplyManualOnlyDetails, projectionApplyReadbackRequestFromReceipt, projectionApplyReceiptInvariantIssues, projectionApplyRecoveryDetailsBytes, projectionApplyRecoveryDetailsFit, type ProjectionApplyReceiptV1, type ProjectionCommittedReason } from "../src";

function projectionApplyCommittedEnvelope(requestId: string, value: ProjectionApplyReceiptV1, reasonCode: ProjectionCommittedReason, written?: boolean) {
  return projectionApplyRecoveryDetailsFit(value)
    ? failureEnvelope(requestId, knownFailure("AC_PROJECTION_APPLY_COMMITTED", reasonCode, projectionApplyCommittedDetails(value, written)))
    : failureEnvelope(requestId, knownFailure("AC_PROJECTION_APPLY_COMMITTED", PROJECTION_COMMITTED_MANUAL_ONLY, projectionApplyManualOnlyDetails(value, written)));
}

const LIMIT = 256 * 1024;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const sha = (c: string) => `sha256:${c.repeat(64)}`;
function receipt(pathBytes = 0, requestId = "request.recovery"): ProjectionApplyReceiptV1 {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/valid/projection-request.json", import.meta.url), "utf8"));
  return {
    result: { requestId },
    identity: {
      lookupKey: sha("a"), applyId: sha("b"),
      acceptedChange: { changeSetId: "changeset.recovery", eventId: "event.recovery", reasonCodes: ["responsibility-changed"], affectedNodeIds: ["capability.example"] }
    },
    recovery: { schemaVersion: PROJECTION_APPLY_RECOVERY_BINDING_SCHEMA_VERSION, targets: ["architecture-docs"], changedPaths: pathBytes ? ["src/" + "界".repeat(pathBytes) + ".ts"] : [], originalExpectedSnapshot: fixture.expected, requestDigest: sha("c") }
  } as unknown as ProjectionApplyReceiptV1;
}

test("complete committed readback uses its dedicated budget and survives strict normalization", () => {
  const value = receipt(6000);
  const result = projectionApplyCommittedEnvelope("projection.run", value, "projection-accepted-change-committed", false);
  expect(result.ok).toBe(false);
  if (result.ok || !result.error) throw new Error("expected committed failure");
  expect(result.error).toMatchObject({ ...ERROR_CATALOG.AC_PROJECTION_APPLY_COMMITTED, reasonCode: "projection-accepted-change-committed" });
  expect(result.error.details!.readbackRequest as unknown).toEqual(projectionApplyReadbackRequestFromReceipt(value) as unknown);
  expect(bytes(result.error.details)).toBeGreaterThan(8192);
  expect(bytes(result.error.details)).toBeLessThanOrEqual(LIMIT);
  expect(failureIssues(result.error)).toEqual([]);
  expect((normalizeFailureResult(result, "cli", "projection.run") as any).error).toEqual(result.error);
});

test("historical oversized committed metadata is bounded, manual-only and keeps both complete IDs", () => {
  for (const written of [undefined, false, true]) {
    const value = receipt(90000);
    const before = JSON.stringify(value);
    const result = projectionApplyCommittedEnvelope("projection.run", value, "projection-apply-request-differs", written);
    expect(result.ok).toBe(false);
    if (result.ok || !result.error) throw new Error("expected committed failure");
    expect(result.error).toMatchObject({ ...ERROR_CATALOG.AC_PROJECTION_APPLY_COMMITTED, reasonCode: "projection-apply-committed-manual-only", details: {
      requestId: value.result.requestId, lookupKey: value.identity.lookupKey, applyId: value.identity.applyId,
      manualRecoveryRequired: true, readbackUnavailable: "details-budget-exceeded", ...(written === undefined ? {} : { written })
    } });
    expect(Object.hasOwn(result.error.details!, "written")).toBe(written !== undefined);
    expect(result.error.details!.readbackRequest).toBeUndefined();
    expect(bytes(result.error.details)).toBeLessThanOrEqual(LIMIT);
    expect(failureIssues(result.error)).toEqual([]);
    expect(JSON.stringify(value)).toBe(before);
  }
});

test("an unavailable oversized request ID is omitted whole and never truncated", () => {
  const result = projectionApplyCommittedEnvelope("apply_update", receipt(0, "r".repeat(LIMIT + 1)), "projection-accepted-change-committed", false);
  expect(result.ok).toBe(false);
  if (result.ok || !result.error) throw new Error("expected committed failure");
  expect(result.error.reasonCode).toBe("projection-apply-committed-manual-only");
  expect(result.error.details).toMatchObject({ requestIdUnavailable: true, lookupKey: sha("a"), applyId: sha("b"), written: false });
  expect(Object.hasOwn(result.error.details!, "requestId")).toBe(false);
  expect(bytes(result.error.details)).toBeLessThanOrEqual(LIMIT);
});

test("dedicated details never evaluate caller accessors", () => {
  let reads = 0;
  const input = { lookupKey: sha("a"), applyId: sha("b"), requestId: "request.recovery" };
  Object.defineProperty(input, "readbackRequest", { enumerable: true, get() { reads++; throw new Error("private body"); } });
  expect(() => knownFailure("AC_PROJECTION_APPLY_COMMITTED", "projection-accepted-change-committed", input)).toThrow();
  expect(reads).toBe(0);
});


test("the dedicated budget includes full UTF-8 expansion and the longest written branch at exact threshold", () => {
  for (const delta of [-1, 0, 1]) {
    const value = receipt();
    value.recovery!.changedPaths = ["src/.ts"];
    const padding = LIMIT + delta - projectionApplyRecoveryDetailsBytes(value);
    value.recovery!.changedPaths = ["src/" + "界".repeat(Math.floor(padding / 3)) + "x".repeat(padding % 3) + ".ts"];
    expect(projectionApplyRecoveryDetailsBytes(value)).toBe(LIMIT + delta);
    expect(projectionApplyRecoveryDetailsFit(value)).toBe(delta <= 0);
    for (const written of [undefined, false, true]) {
      const output = projectionApplyCommittedEnvelope("projection.run", value, "projection-accepted-change-committed", written);
      if (!output.error) throw new Error("expected committed failure");
      expect(output.error.reasonCode).toBe(delta <= 0 ? "projection-accepted-change-committed" : "projection-apply-committed-manual-only");
      expect(bytes(output.error.details)).toBeLessThanOrEqual(LIMIT);
      expect(failureIssues(output.error)).toEqual([]);
    }
  }
});

test("dedicated metadata cannot change the catalog attributes or admit an unknown binding", () => {
  const value = receipt();
  const output = projectionApplyCommittedEnvelope("projection.run", value, "projection-accepted-change-committed", false);
  if (!output.error) throw new Error("expected committed failure");
  const details = output.error.details;
  for (const attributes of [{ action: "inspect-diagnostics" }, { retryable: true }, { severity: "warning" as const }]) {
    expect(() => knownFailure("AC_PROJECTION_APPLY_COMMITTED", "projection-accepted-change-committed", details, attributes)).toThrow();
  }
  expect(() => knownFailure("AC_PROJECTION_APPLY_COMMITTED", "projection-accepted-change-committed", { ...details, receipt: {} })).toThrow();
});

test("legacy 0.19.1 committed apply receipts fail closed without fabricating a readback request while keeping lookupKey and applyId (#679)", () => {
  const validResult = JSON.parse(readFileSync(new URL("../fixtures/valid/projection-result.json", import.meta.url), "utf8"));
  const validRequest = JSON.parse(readFileSync(new URL("../fixtures/valid/projection-request.json", import.meta.url), "utf8"));
  const legacySnapshot = (snapshot: any) => ({
    repositoryId: snapshot.repositoryId,
    workspaceId: snapshot.workspaceId,
    headSha: snapshot.headSha,
    baseHeadSha: snapshot.baseHeadSha,
    worktreeDigest: snapshot.worktreeDigest,
    sourceTreeDigest: snapshot.sourceTreeDigest,
    modelDigest: snapshot.modelDigest,
    codeGraphDigest: snapshot.codeFactsDigest,
    indexedWorktreeDigest: snapshot.indexedWorktreeDigest,
    projectionInputDigest: snapshot.projectionInputDigest,
    rendererVersion: snapshot.rendererVersion,
    layoutVersion: snapshot.layoutVersion,
    generatedFrom: { codeGraphPackage: "@colbymchenry/codegraph", codeGraphVersion: "1.6.4", codeGraphStatus: "ready" }
  });
  const legacyIdentity = {
    schemaVersion: "archcontext.projection-apply-identity/v1",
    lookupKey: sha("a"),
    applyId: sha("b"),
    repositoryId: validResult.outputSnapshot.repositoryId,
    workspaceId: validResult.outputSnapshot.workspaceId,
    acceptedChange: {
      changeSetId: "changeset.legacy",
      eventId: "event.legacy",
      reasonCodes: ["responsibility-changed"],
      affectedNodeIds: ["capability.api"]
    },
    semanticCommit: { changeSetId: "changeset.legacy.commit", idempotencyKey: "projection.legacy" },
    ownedFilesDigest: sha("c"),
    refreshSignalsDigest: sha("d")
  };
  const legacyReceipt = {
    schemaVersion: "archcontext.projection-apply-receipt/v1",
    identity: legacyIdentity,
    result: {
      ...validResult,
      schemaVersion: "archcontext.projection-result/v3",
      applyReceipt: legacyIdentity,
      inputSnapshot: legacySnapshot(validResult.inputSnapshot),
      outputSnapshot: legacySnapshot(validResult.outputSnapshot)
    },
    recovery: {
      schemaVersion: "archcontext.projection-apply-recovery-binding/v2",
      targets: ["architecture-docs"],
      changedPaths: ["src/a.ts"],
      originalExpectedSnapshot: validRequest.expected,
      expectedResultingDigests: { modelDigest: sha("1"), flowProofDigest: sha("2"), projectionDigest: sha("3") },
      rendererVersion: "archcontext.docs-renderer/v6",
      layoutVersion: "archcontext.docs-layout/v1",
      generatedFrom: { codeGraphPackage: "@colbymchenry/codegraph", codeGraphVersion: "1.6.4", codeGraphStatus: "ready" },
      ownedOutputDigest: sha("4"),
      receiptDigest: validResult.receiptDigest,
      requestDigest: sha("5")
    }
  } as unknown as ProjectionApplyReceiptV1;

  const issues = projectionApplyReceiptInvariantIssues(legacyReceipt);
  expect(issues).toContain("projection result schemaVersion is invalid");
  expect(issues).toContain("recovery schemaVersion is invalid");
  // Automated readback refuses a superseded recovery binding rather than translating it.
  expect(projectionApplyReadbackRequestFromReceipt(legacyReceipt)).toBeUndefined();
  // Explicit legacy inspection/recovery details still surface complete lookupKey/applyId without readbackRequest.
  const committedDetails = projectionApplyCommittedDetails(legacyReceipt, false);
  expect(committedDetails).toEqual({
    requestId: validResult.requestId,
    lookupKey: sha("a"),
    applyId: sha("b"),
    requestDigest: sha("5"),
    written: false
  });
  expect(Object.hasOwn(committedDetails, "readbackRequest")).toBe(false);
  const manualDetails = projectionApplyManualOnlyDetails(legacyReceipt, false);
  expect(manualDetails).toMatchObject({
    requestId: validResult.requestId,
    lookupKey: sha("a"),
    applyId: sha("b"),
    manualRecoveryRequired: true,
    written: false
  });
});
