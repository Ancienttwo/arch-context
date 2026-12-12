import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ARCHCONTEXT_CODE_FACTS_VERSION,
  failureIssues,
  projectionApplyCommittedDetails,
  projectionApplyReadbackRequestFromReceipt,
  projectionApplyReceiptInvariantIssues,
  projectionResultInvariantIssues,
  stableYaml,
  type ProjectionApplyReceiptV1,
  type ProjectionRequestV1,
  type ProjectionResultV4
} from "@archcontext/contracts";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { runCli } from "../src/main";

/** The issue #427 shape: a superseded manifest with counts but no `targets` array. */
const SUPERSEDED = [
  "archcontext.architecture-docs-projection-manifest/v1",
  "archcontext.architecture-docs-projection-manifest/v2",
  "archcontext.architecture-docs-projection-manifest/v3",
  "archcontext.architecture-docs-projection-manifest/v4"
] as const;
const SUPPORTED = "archcontext.architecture-docs-projection-manifest/v5";
const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const CLI_PRELOAD = resolve(import.meta.dir, "../bin/bun-darwin-sqlite.ts");
const MANIFEST_DIRECTORY = "docs/architecture";
const MIGRATION_DETAILS = {
  manifestPath: "docs/architecture/.projection-manifest.json",
  supportedSchemaVersion: SUPPORTED,
  upgradeCommand: "archctx docs apply --approved --profile <default|repo-harness/v1>",
  migrationGuide: "docs/runbooks/architecture-documentation-projections.md"
} as const;

type CliResult = { ok: boolean; requestId: string; error: any };

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "archctx-manifest-diagnostics-"));
  execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
  return root;
}

function writeManifest(root: string, body: Record<string, unknown>): void {
  mkdirSync(join(root, MANIFEST_DIRECTORY), { recursive: true });
  writeFileSync(join(root, MIGRATION_DETAILS.manifestPath), `${JSON.stringify(body, null, 2)}\n`, "utf8");
}

/** Everything the fail-closed refusal must leave untouched: bytes, directory entries and Git status. */
function snapshot(root: string): Record<string, unknown> {
  return {
    manifest: readFileSync(join(root, MIGRATION_DETAILS.manifestPath), "utf8"),
    entries: readdirSync(join(root, MANIFEST_DIRECTORY)).sort(),
    modelPresent: existsSync(join(root, ".archcontext")),
    status: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })
  };
}

async function freshness(root: string): Promise<CliResult> {
  return await runCli("projection", ["freshness", "--json"], root) as unknown as CliResult;
}

test("a v1, v2, v3 or v4 manifest with targetCount/fileCount but no targets returns structured upgrade diagnostics without writes", async () => {
  for (const foundSchemaVersion of SUPERSEDED) {
    const root = fixture();
    try {
      // Exactly the reported shape: counts only, no targets array, and no model or docs to read.
      writeManifest(root, { schemaVersion: foundSchemaVersion, targetCount: 9, fileCount: 27 });
      const before = snapshot(root);

      const result = await freshness(root);
      expect(result.ok).toBe(false);
      expect(result.requestId).toBe("projection.freshness");
      expect(result.error).toEqual({
        code: "AC_PRECONDITION_FAILED",
        message: expect.stringContaining("re-baselining"),
        severity: "warning",
        retryable: true,
        action: "rebuild-plan",
        reasonCode: "projection-manifest-upgrade-required",
        details: {
          ...MIGRATION_DETAILS,
          foundSchemaVersion
        }
      });
      // The public details are a closed registered vocabulary, not free-form diagnostics.
      expect(failureIssues(result.error)).toEqual([]);
      // The refusal names the committed manifest and both formats without leaking the worktree.
      expect(result.error.details.manifestPath).toBe("docs/architecture/.projection-manifest.json");
      expect(JSON.stringify(result)).not.toContain(root);

      // Fail closed means zero writes: the manifest bytes, the docs directory and Git status hold.
      expect(snapshot(root)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a malformed v5 manifest keeps the distinct invalid-contract refusal, never the upgrade hint", async () => {
  for (const body of [
    { schemaVersion: SUPPORTED, targetCount: 9, fileCount: 27 },
    { schemaVersion: SUPPORTED, targets: [] }
  ]) {
    const root = fixture();
    try {
      writeManifest(root, body);
      const before = snapshot(root);

      const result = await freshness(root);
      expect(result.ok).toBe(false);
      expect(result.error).toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "projection-manifest-invalid",
        action: "rebuild-plan",
        details: {}
      });
      // No upgrade facts: a v4 that fails its contract is a different repair, not a migration.
      for (const key of ["manifestPath", "foundSchemaVersion", "supportedSchemaVersion", "upgradeCommand", "migrationGuide"]) {
        expect(result.error.details).not.toHaveProperty(key);
      }
      expect(failureIssues(result.error)).toEqual([]);
      expect(snapshot(root)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("the two refusals stay separate: upgrade-required names both schemas, invalid names none", async () => {
  const upgradeRoot = fixture();
  const invalidRoot = fixture();
  try {
    writeManifest(upgradeRoot, { schemaVersion: SUPERSEDED[0], targetCount: 9, fileCount: 27 });
    writeManifest(invalidRoot, { schemaVersion: SUPPORTED, targets: [] });
    const upgrade = await freshness(upgradeRoot);
    const invalid = await freshness(invalidRoot);
    expect(upgrade.error.reasonCode).toBe("projection-manifest-upgrade-required");
    expect(invalid.error.reasonCode).toBe("projection-manifest-invalid");
    expect(upgrade.error.reasonCode).not.toBe(invalid.error.reasonCode);
    expect(upgrade.error.details.foundSchemaVersion).toBe(SUPERSEDED[0]);
    expect(invalid.error.details).toEqual({});
  } finally {
    rmSync(upgradeRoot, { recursive: true, force: true });
    rmSync(invalidRoot, { recursive: true, force: true });
  }
});

test("upgrading a committed 0.19.1 v4 downstream fixture re-baselines to v5, reaches noop check on real builtin code facts, and keeps legacy receipts separate (#679)", () => {
  const root = mkdtempSync(join(tmpdir(), "archctx-v4-upgrade-fixture-"));
  const stateDir = mkdtempSync(join(tmpdir(), "archctx-v4-upgrade-state-"));
  const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body, "utf8");
  };
  const cli = (...args: string[]) => {
    const out = spawnSync(process.execPath, ["--preload", CLI_PRELOAD, CLI_ENTRY, ...args], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
    if (out.error) throw out.error;
    return { status: out.status ?? 1, json: JSON.parse(out.stdout) as any };
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("-c", "user.name=ArchContext Test", "-c", "user.email=archcontext@example.test", "commit", "-q", "-m", message);
  };

  try {
    git("init", "--quiet");
    initializeArchContextModel(root, "Downstream Upgrade App", { noHooks: true, noSkills: true });
    rmSync(join(root, ".archcontext/model/nodes/capability.architecture.context.yaml"), { force: true });
    write("src/ledger/record.ts", [
      "export function recordCharge(amount: number): number {",
      "  return amount;",
      "}",
      ""
    ].join("\n"));
    write("src/billing/charge.ts", [
      'import { recordCharge } from "../ledger/record";',
      "export function chargeOrder(amount: number): number {",
      "  return recordCharge(amount);",
      "}",
      ""
    ].join("\n"));
    write(".archcontext/model/nodes/component.commerce.ledger.yaml", stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "component.commerce.ledger",
      kind: "component",
      parent: "capability.commerce.billing",
      name: "Ledger",
      status: "active",
      summary: "Records settled charges.",
      responsibilities: ["Persist settled order charges."],
      source: { include: ["src/ledger/**/*.ts"] }
    }));
    write(".archcontext/model/nodes/capability.commerce.billing.yaml", stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.commerce.billing",
      kind: "capability",
      name: "Billing",
      status: "active",
      summary: "Executes order charges.",
      responsibilities: ["Record order charges."],
      source: {
        include: ["src/billing/**/*.ts"],
        entrypoints: [{
          id: "entrypoint.billing.charge",
          path: "src/billing/charge.ts",
          symbols: [{
            name: "chargeOrder",
            sinks: [{ id: "sink.billing.record", path: "src/ledger/record.ts", symbol: "recordCharge" }]
          }]
        }]
      },
      extensions: {
        contractFiles: {
          agents: "src/billing/AGENTS.md",
          claude: "src/billing/CLAUDE.md"
        }
      }
    }));
    write(".archcontext/model/relations/relation.billing.calls-ledger.yaml", stableYaml({
      schemaVersion: "archcontext.relation/v1",
      id: "relation.billing.calls-ledger",
      kind: "calls",
      source: "capability.commerce.billing",
      target: "component.commerce.ledger",
      intent: "Billing records charges in Ledger."
    }));
    const flowStep = {
      id: "step.billing.record",
      from: "participant.billing",
      to: "participant.ledger",
      label: "Record order charge",
      evidence: { entrypointId: "entrypoint.billing.charge", sourceSymbol: "chargeOrder", sinkId: "sink.billing.record" }
    };
    write(".archcontext/model/flows/flow.billing.charge.yaml", stableYaml({
      schemaVersion: "archcontext.flow/v1",
      id: "flow.billing.charge",
      capabilityId: "capability.commerce.billing",
      name: "Charge order",
      applicability: "required",
      participants: [
        { id: "participant.billing", nodeId: "capability.commerce.billing" },
        { id: "participant.ledger", nodeId: "component.commerce.ledger" }
      ],
      steps: [flowStep],
      outcomes: [
        {
          id: "outcome.charge.ok",
          kind: "success",
          label: "Recorded",
          steps: [flowStep],
          terminal: { participant: "participant.ledger", label: "Charge recorded" }
        },
        {
          id: "outcome.charge.err",
          kind: "error",
          label: "Rejected",
          steps: [flowStep],
          terminal: { participant: "participant.billing", label: "Charge rejected" }
        }
      ]
    }));
    commit("seed downstream model and source");

    // 1. Populate real built-in code facts and project once, then downgrade the committed manifest
    //    and store engine meta to the exact 0.19.1 committed baseline (v4 + built_with_version=1.6.4).
    const seeded = cli("index", "seed", "--json");
    expect(seeded.status, JSON.stringify(seeded.json)).toBe(0);
    expect(seeded.json.ok, JSON.stringify(seeded.json)).toBe(true);
    const initialApply = cli("docs", "apply", "--approved", "--profile", "repo-harness/v1", "--json");
    expect(initialApply.status, JSON.stringify(initialApply.json)).toBe(0);
    expect(initialApply.json.ok, JSON.stringify(initialApply.json)).toBe(true);

    const manifestPath = join(root, MIGRATION_DETAILS.manifestPath);
    const v5Manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const v4Manifest = {
      ...v5Manifest,
      schemaVersion: "archcontext.architecture-docs-projection-manifest/v4",
      generatedFrom: { codeGraphPackage: "@colbymchenry/codegraph", codeGraphVersion: "1.6.4" }
    };
    writeFileSync(manifestPath, `${JSON.stringify(v4Manifest, null, 2)}\n`, "utf8");
    commit("commit 0.19.1 v4 projection baseline");

    const dbPath = defaultCodeFactsStorePath(root, env);
    const store = CodeFactsBlobStore.openWritable(dbPath);
    try {
      store.writeEngineMeta("built_with_version", "1.6.4");
    } finally {
      store.close();
    }

    // 2. Diagnostics on the committed 0.19.1 fixture point to executable upgrade steps without writes.
    const statusBefore = git("status", "--porcelain");
    const doctorBefore = cli("doctor", "--json");
    expect(doctorBefore.status).toBe(0);
    expect(doctorBefore.json.data.codeFacts).toMatchObject({
      schemaVersion: "archcontext.repository-code-facts/v2",
      provider: "builtin",
      state: "not-ready",
      codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
      indexBuiltWithVersion: "1.6.4",
      reindexRecommended: true,
      issues: [{ code: "version-mismatch", message: expect.any(String) }]
    });
    expect(doctorBefore.json.data.codeFacts).not.toHaveProperty("codeGraphVersion");
    expect(doctorBefore.json.data.codeFacts).not.toHaveProperty("requiredVersion");
    expect(doctorBefore.json.data.egress).toMatchObject({ codeFacts: { provider: "builtin", telemetry: "disabled" } });
    expect(doctorBefore.json.data.egress).not.toHaveProperty("codeGraph");

    const driftBefore = cli("docs", "drift", "--json");
    expect(driftBefore.json.ok).toBe(false);
    expect(driftBefore.json.error).toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "projection-manifest-upgrade-required",
      action: "rebuild-plan",
      details: {
        ...MIGRATION_DETAILS,
        foundSchemaVersion: "archcontext.architecture-docs-projection-manifest/v4"
      }
    });
    expect(failureIssues(driftBefore.json.error)).toEqual([]);
    expect(git("status", "--porcelain")).toBe(statusBefore);

    // 3. Refresh builtin code facts store and run the documented re-baseline once.
    const reseed = cli("index", "seed", "--json");
    expect(reseed.status).toBe(0);
    expect(reseed.json.ok).toBe(true);
    const doctorAfterSeed = cli("doctor", "--json");
    expect(doctorAfterSeed.json.data.codeFacts).toMatchObject({
      state: "ready",
      codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
      indexBuiltWithVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
      issues: []
    });

    const rebaseline = cli("docs", "apply", "--approved", "--profile", "repo-harness/v1", "--json");
    expect(rebaseline.status, JSON.stringify(rebaseline.json)).toBe(0);
    expect(rebaseline.json.ok).toBe(true);
    commit("re-baseline projection manifest from v4 to v5");

    const upgradedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(upgradedManifest.schemaVersion).toBe(SUPPORTED);
    expect(upgradedManifest.generatedFrom).toEqual({
      codeFactsProvider: "builtin",
      codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION
    });
    const billingBaseline = upgradedManifest.semanticBaseline.capabilities.find((c: any) => c.capabilityId === "capability.commerce.billing");
    expect(billingBaseline?.proofStatus).toEqual({ p1: "proven", p2: "proven" });

    // 4. Clean-room check mode returns noop and proves real built-in code facts with zero `.codegraph`.
    const snap = cli("projection", "snapshot", "--json");
    expect(snap.status).toBe(0);
    const checkRequest: ProjectionRequestV1 = {
      schemaVersion: "archcontext.projection-request/v1",
      requestId: "projection_request.v5_clean_room",
      profile: "repo-harness/v1",
      mode: "check",
      targets: ["architecture-docs"],
      changedPaths: [],
      expected: snap.json.data.expected
    };
    const check = cli("projection", "run", "--request-json", JSON.stringify(checkRequest));
    expect(check.status, JSON.stringify(check.json)).toBe(0);
    expect(check.json.ok).toBe(true);
    const checkResult = check.json.data as ProjectionResultV4;
    expect(projectionResultInvariantIssues(checkResult)).toEqual([]);
    expect(checkResult.schemaVersion).toBe("archcontext.projection-result/v4");
    expect(checkResult.status, JSON.stringify({ status: checkResult.status, humanActions: checkResult.humanActions, files: checkResult.files })).toBe("noop");
    expect(checkResult.freshness).toEqual({ ok: true, reasonCodes: [], staleTargets: [] });
    expect(checkResult.outputSnapshot.generatedFrom).toEqual({
      codeFactsProvider: "builtin",
      codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
      codeFactsStatus: "ready"
    });
    expect(checkResult.outputSnapshot).not.toHaveProperty("codeGraphDigest");
    expect(checkResult.outputSnapshot.generatedFrom).not.toHaveProperty("codeGraphStatus");
    expect(existsSync(join(root, ".codegraph"))).toBe(false);

    // 5. A legacy 0.19.1 committed apply receipt stays cleanly separated from manifest re-baseline:
    //    validators fail closed on v3/v2 receipt schemas while preserving complete lookupKey/applyId.
    const legacyDigest = `sha256:${"a".repeat(64)}` as const;
    const legacyIdentity = {
      schemaVersion: "archcontext.projection-apply-identity/v1",
      lookupKey: legacyDigest,
      applyId: `sha256:${"b".repeat(64)}`,
      repositoryId: checkResult.outputSnapshot.repositoryId,
      workspaceId: checkResult.outputSnapshot.workspaceId,
      acceptedChange: {
        changeSetId: "changeset.legacy.0191",
        eventId: "event.legacy.0191",
        reasonCodes: ["responsibility-changed"],
        affectedNodeIds: ["capability.commerce.billing"]
      },
      semanticCommit: { changeSetId: "changeset.legacy.0191.commit", idempotencyKey: "projection.legacy.0191" },
      ownedFilesDigest: legacyDigest,
      refreshSignalsDigest: legacyDigest
    };
    const legacyReceipt = {
      schemaVersion: "archcontext.projection-apply-receipt/v1",
      identity: legacyIdentity,
      result: {
        ...checkResult,
        schemaVersion: "archcontext.projection-result/v3",
        status: "applied",
        applyReceipt: legacyIdentity,
        inputSnapshot: { ...checkResult.inputSnapshot, generatedFrom: { codeGraphPackage: "@colbymchenry/codegraph", codeGraphVersion: "1.6.4", codeGraphStatus: "ready" } },
        outputSnapshot: { ...checkResult.outputSnapshot, generatedFrom: { codeGraphPackage: "@colbymchenry/codegraph", codeGraphVersion: "1.6.4", codeGraphStatus: "ready" } }
      },
      recovery: {
        schemaVersion: "archcontext.projection-apply-recovery-binding/v2",
        targets: ["architecture-docs"],
        changedPaths: [],
        originalExpectedSnapshot: snap.json.data.expected,
        expectedResultingDigests: { modelDigest: legacyDigest, flowProofDigest: legacyDigest, projectionDigest: legacyDigest },
        rendererVersion: "archcontext.docs-renderer/v6",
        layoutVersion: "archcontext.docs-layout/v1",
        generatedFrom: { codeGraphPackage: "@colbymchenry/codegraph", codeGraphVersion: "1.6.4", codeGraphStatus: "ready" },
        ownedOutputDigest: legacyDigest,
        receiptDigest: checkResult.receiptDigest,
        requestDigest: legacyDigest
      }
    } as unknown as ProjectionApplyReceiptV1;

    const receiptIssues = projectionApplyReceiptInvariantIssues(legacyReceipt);
    expect(receiptIssues).toContain("projection result schemaVersion is invalid");
    expect(receiptIssues).toContain("recovery schemaVersion is invalid");
    expect(projectionApplyReadbackRequestFromReceipt(legacyReceipt)).toBeUndefined();
    const legacyDetails = projectionApplyCommittedDetails(legacyReceipt, false);
    expect(legacyDetails).toMatchObject({
      requestId: checkRequest.requestId,
      lookupKey: legacyDigest,
      applyId: `sha256:${"b".repeat(64)}`
    });
    expect(Object.hasOwn(legacyDetails, "readbackRequest")).toBe(false);
  } finally {
    // Windows refuses to remove a state root while its auto-spawned daemon holds the lock database and log open.
    cli("daemon", "stop", "--json");
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 240_000);
