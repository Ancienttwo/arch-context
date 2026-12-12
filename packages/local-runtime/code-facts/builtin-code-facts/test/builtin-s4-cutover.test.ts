import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IndexSeedResultSchema,
  stableYaml,
  validateJsonSchema,
  type DocsAnchorsReportV2,
  type Json,
  type JsonEnvelope,
  type RefactorScanV2,
  type RefactorVerifyV2
} from "@archcontext/contracts";
import {
  loadNativeModelFromArchContext,
  resolveArchitectureDocumentationLayout
} from "@archcontext/core/projection-engine";
import { shutdownSingletonHost } from "@archcontext/local-runtime/host";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { createStartedProductionDaemon } from "@archcontext/local-runtime/runtime-daemon";
import { defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { runCli } from "../../../../surfaces/cli/src/main";
import { resolveCodeFactsProviderId, resolveEffectiveRepositoryProvider } from "../src/index";

const tempDirs: string[] = [];
const hostStateRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

async function withIsolatedStateDir<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const prevState = process.env.ARCHCONTEXT_STATE_DIR;
  const prevProvider = process.env.ARCHCONTEXT_CODE_FACTS_PROVIDER;
  process.env.ARCHCONTEXT_STATE_DIR = stateDir;
  delete process.env.ARCHCONTEXT_CODE_FACTS_PROVIDER;
  try {
    return await fn();
  } finally {
    if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
    else process.env.ARCHCONTEXT_STATE_DIR = prevState;
    if (prevProvider === undefined) delete process.env.ARCHCONTEXT_CODE_FACTS_PROVIDER;
    else process.env.ARCHCONTEXT_CODE_FACTS_PROVIDER = prevProvider;
  }
}

afterEach(async () => {
  // `runCli` routes through the singleton archctxd that it spawns into the test state root. That
  // detached process keeps the state files open (Windows refuses to remove them) until it exits.
  for (const stateRoot of hostStateRoots.splice(0)) {
    await shutdownSingletonHost(stateRoot);
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: dir, stdio: "ignore" });
    } catch {
      // Not every temp dir is a git repo.
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function createMultiCapabilityFixtureRepo(): { root: string; stateDir: string } {
  const root = makeTempDir("archctx-s4-repo-");
  const stateDir = makeTempDir("archctx-s4-state-");
  hostStateRoots.push(stateDir);

  git(root, "init", "--quiet");
  initializeArchContextModel(root, "S4 Builtin Cutover App", { noHooks: true, noSkills: true });

  // Remove scaffold capability node and declare two concrete capabilities: billing -> ledger
  rmSync(join(root, ".archcontext/model/nodes/capability.architecture.context.yaml"), { force: true });

  mkdirSync(join(root, "src/ledger"), { recursive: true });
  writeFileSync(
    join(root, "src/ledger/index.ts"),
    [
      'import { internalAudit } from "./internal";',
      "",
      "export function recordEntry(accountId: string, cents: number): string {",
      "  internalAudit(accountId);",
      "  return `${accountId}:${cents}`;",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    join(root, "src/ledger/internal.ts"),
    [
      "export function internalAudit(accountId: string): string {",
      "  return `audit:${accountId}`;",
      "}",
      "",
      "export function legacySecretBypass(accountId: string): string {",
      "  return `bypass:${accountId}`;",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  mkdirSync(join(root, "src/billing"), { recursive: true });
  writeFileSync(
    join(root, "src/billing/charge.ts"),
    [
      'import { recordEntry } from "../ledger/index";',
      'import { legacySecretBypass } from "../ledger/internal";',
      "",
      "export function chargeAccount(accountId: string, cents: number): string {",
      "  void legacySecretBypass(accountId);",
      "  return recordEntry(accountId, cents);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  writeFileSync(
    join(root, ".archcontext/model/nodes/capability.ledger.yaml"),
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.ledger",
      kind: "capability",
      name: "Ledger",
      status: "active",
      summary: "Records ledger entries in `src/ledger/index.ts#recordEntry`.",
      source: {
        include: ["src/ledger/**"],
        entrypoints: [
          {
            id: "entrypoint.ledger.record",
            path: "src/ledger/index.ts",
            symbols: [{ name: "recordEntry", sinks: [{ id: "sink.ledger.audit", path: "src/ledger/internal.ts", symbol: "internalAudit" }] }]
          }
        ]
      }
    } as unknown as Json),
    "utf8"
  );

  writeFileSync(
    join(root, ".archcontext/model/nodes/capability.billing.yaml"),
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.billing",
      kind: "capability",
      name: "Billing",
      status: "active",
      summary: "Charges customer accounts via `src/billing/charge.ts#chargeAccount`.",
      responsibilities: [
        "Delegates posting to `recordEntry()`.",
        "Tracks stale symbol `missingGhostSymbol()` for anchor checks."
      ],
      source: {
        include: ["src/billing/**"],
        entrypoints: [
          {
            id: "entrypoint.billing.charge",
            path: "src/billing/charge.ts",
            symbols: [
              {
                name: "chargeAccount",
                sinks: [
                  {
                    id: "sink.billing.record",
                    path: "src/ledger/index.ts",
                    symbol: "recordEntry"
                  }
                ]
              }
            ]
          }
        ]
      }
    } as unknown as Json),
    "utf8"
  );

  mkdirSync(join(root, ".archcontext/model/relations"), { recursive: true });
  writeFileSync(
    join(root, ".archcontext/model/relations/relation.billing-calls-ledger.yaml"),
    stableYaml({
      schemaVersion: "archcontext.relation/v1",
      id: "relation.billing.calls.ledger",
      kind: "calls",
      source: "capability.billing",
      target: "capability.ledger",
      intent: "Billing records charges in Ledger"
    } as unknown as Json),
    "utf8"
  );

  mkdirSync(join(root, ".archcontext/model/flows"), { recursive: true });
  writeFileSync(
    join(root, ".archcontext/model/flows/flow.ledger.yaml"),
    stableYaml({
      schemaVersion: "archcontext.flow/v1",
      id: "flow.ledger.record",
      capabilityId: "capability.ledger",
      name: "Ledger Record",
      applicability: "not-applicable",
      rationale: "Leaf ledger storage capability."
    } as unknown as Json),
    "utf8"
  );

  const flowStep = {
    id: "step.charge.to.ledger",
    from: "participant.billing",
    to: "participant.ledger",
    label: "Post charge entry to ledger",
    evidence: {
      entrypointId: "entrypoint.billing.charge",
      sourceSymbol: "chargeAccount",
      sinkId: "sink.billing.record"
    }
  };
  writeFileSync(
    join(root, ".archcontext/model/flows/flow.billing.charge.yaml"),
    stableYaml({
      schemaVersion: "archcontext.flow/v1",
      id: "flow.billing.charge",
      capabilityId: "capability.billing",
      name: "Charge Account Flow",
      applicability: "required",
      participants: [
        { id: "participant.billing", nodeId: "capability.billing" },
        { id: "participant.ledger", nodeId: "capability.ledger" }
      ],
      steps: [flowStep],
      outcomes: [
        {
          id: "outcome.charge.ok",
          kind: "success",
          label: "Posted",
          steps: [flowStep],
          terminal: { participant: "participant.ledger", label: "Entry recorded" }
        },
        {
          id: "outcome.charge.err",
          kind: "error",
          label: "Rejected",
          steps: [flowStep],
          terminal: { participant: "participant.billing", label: "Charge failed" }
        }
      ]
    } as unknown as Json),
    "utf8"
  );

  const model = loadNativeModelFromArchContext(root);
  const layout = resolveArchitectureDocumentationLayout({ nodes: model.nodes, relations: model.relations });
  const billingDocPath = layout.entityPathByNodeId.get("capability.billing")!;
  mkdirSync(join(root, "docs/architecture/modules"), { recursive: true });
  writeFileSync(
    join(root, billingDocPath),
    [
      "# Billing",
      "Entrypoint: `src/billing/charge.ts#chargeAccount`.",
      "Stale symbol: `src/billing/charge.ts#nonExistentCharge`.",
      ""
    ].join("\n"),
    "utf8"
  );

  git(root, "add", "-A");
  git(root, "-c", "user.name=ArchContext Test", "-c", "user.email=test@archcontext.dev", "commit", "-qm", "initial s4 fixture");

  return { root, stateDir };
}

describe("ADR-0059 Slice S4 built-in default cutover & producer wiring", () => {
  test("switches default provider to builtin across env, manifest scaffold, and production daemon", async () => {
    expect(resolveCodeFactsProviderId({})).toBe("builtin");
    expect(resolveCodeFactsProviderId({ ARCHCONTEXT_CODE_FACTS_PROVIDER: "codegraph" })).toBe("builtin");
    expect(resolveCodeFactsProviderId({ ARCHCONTEXT_CODE_FACTS_PROVIDER: "builtin" })).toBe("builtin");

    const { root, stateDir } = createMultiCapabilityFixtureRepo();
    const manifestYaml = readFileSync(join(root, ".archcontext/manifest.yaml"), "utf8");
    expect(manifestYaml).toContain('provider: "builtin"');

    await withIsolatedStateDir(stateDir, async () => {
      expect(resolveEffectiveRepositoryProvider(root)).toBe("builtin");
      const daemon = await createStartedProductionDaemon({ root });
      try {
        expect(daemon.compositionReport().adapters.codeFacts).toBe("builtin");
      } finally {
        await daemon.stop();
      }
    });
  });

  test("wires doctor and index seed across primary and linked worktrees with zero .codegraph footprint", async () => {
    const { root, stateDir } = createMultiCapabilityFixtureRepo();
    const linked = makeTempDir("archctx-s4-linked-");
    rmSync(linked, { recursive: true, force: true });
    git(root, "worktree", "add", "-b", "feat/linked-check", linked);

    await withIsolatedStateDir(stateDir, async () => {
      // 1. Before index seed: doctor reports index-missing with provider="builtin" and writes no state
      const beforeDoctor = (await runCli("doctor", ["--json"], root)) as JsonEnvelope;
      expect(beforeDoctor.ok).toBe(true);
      expect((beforeDoctor.data as any).codeFacts).toMatchObject({
        schemaVersion: "archcontext.repository-code-facts/v2",
        provider: "builtin",
        state: "index-missing",
        indexPresent: false,
        issues: []
      });
      const storePath = defaultCodeFactsStorePath(root);
      expect(existsSync(storePath)).toBe(false);

      // 2. Seed primary checkout -> populates shared code-facts.sqlite, zero .codegraph in worktree
      const seededPrimary = (await runCli("index", ["seed", "--json"], root)) as JsonEnvelope;
      expect(seededPrimary.ok).toBe(true);
      expect(seededPrimary.data).toMatchObject({
        schemaVersion: "archcontext.index-seed/v1",
        mode: "primary-refresh",
        worktreeRole: "primary",
        seededFromBase: false,
        hardlinkedFiles: 0,
        copiedFiles: 0
      });
      expect(validateJsonSchema(IndexSeedResultSchema, seededPrimary.data as Json).issues).toEqual([]);
      expect(existsSync(storePath)).toBe(true);
      expect(existsSync(join(root, ".codegraph"))).toBe(false);
      expect(git(root, "status", "--porcelain")).toBe("");

      // 3. Doctor on BOTH primary and linked worktree immediately reports ready!
      for (const wt of [root, linked]) {
        const readyDoctor = (await runCli("doctor", ["--json"], wt)) as JsonEnvelope;
        expect(readyDoctor.ok).toBe(true);
        expect((readyDoctor.data as any).codeFacts).toMatchObject({
          provider: "builtin",
          state: "ready",
          indexPresent: true,
          pendingChanges: { added: 0, modified: 0, removed: 0 },
          issues: []
        });
      }

      // 4. Index seed on linked worktree sees already-ready shared store
      const seededLinked = (await runCli("index", ["seed", "--json"], linked)) as JsonEnvelope;
      expect(seededLinked.ok).toBe(true);
      expect(seededLinked.data).toMatchObject({
        mode: "already-present",
        worktreeRole: "linked",
        seededFromBase: false
      });
      expect(existsSync(join(linked, ".codegraph"))).toBe(false);

      // 5. Unsynced edit in linked worktree transitions linked doctor to not-ready while primary stays ready
      writeFileSync(
        join(linked, "src/billing/charge.ts"),
        `${readFileSync(join(linked, "src/billing/charge.ts"), "utf8")}\nexport const extraFlag = true;\n`,
        "utf8"
      );
      const dirtyLinkedDoctor = (await runCli("doctor", ["--json"], linked)) as JsonEnvelope;
      expect((dirtyLinkedDoctor.data as any).codeFacts).toMatchObject({
        provider: "builtin",
        state: "not-ready",
        pendingChanges: { added: 0, modified: 1, removed: 0 },
        issues: [{ code: "pending-source-changes" }]
      });
      const cleanPrimaryDoctor = (await runCli("doctor", ["--json"], root)) as JsonEnvelope;
      expect((cleanPrimaryDoctor.data as any).codeFacts.state).toBe("ready");

      // Seeding linked worktree indexes the 1 modified blob and restores ready state
      const reseededLinked = (await runCli("index", ["seed", "--json"], linked)) as JsonEnvelope;
      expect(reseededLinked.ok).toBe(true);
      expect(reseededLinked.data).toMatchObject({
        mode: "worktree-seed",
        worktreeRole: "linked",
        seededFromBase: true
      });
      expect(existsSync(join(linked, ".codegraph"))).toBe(false);
    });
  });

  test("wires deps, docs anchors, flows check, scan -> decide -> verify <id>, and debt end-to-end on builtin store", async () => {
    const { root, stateDir } = createMultiCapabilityFixtureRepo();

    await withIsolatedStateDir(stateDir, async () => {
      // Seed builtin store
      const seedRes = await runCli("index", ["seed", "--json"], root);
      expect(seedRes.ok).toBe(true);

      // 1. `archctx deps`: cross-capability import + call edges from builtin L2 graph
      const depsRes = (await runCli("deps", ["--json"], root)) as JsonEnvelope;
      expect(depsRes.ok, JSON.stringify(depsRes)).toBe(true);
      const depsData = depsRes.data as any;
      expect(depsData.imports.coverage).toBe("complete");
      expect(depsData.calls.coverage).toBe("complete");
      expect(depsData.capabilities).toEqual(["capability.billing", "capability.ledger"]);
      expect(depsData.matrix).toEqual([
        {
          from: "capability.billing",
          to: "capability.ledger",
          imports: 2,
          calls: 2,
          declared: true,
          relationIds: ["relation.billing.calls.ledger"]
        },
        {
          from: "capability.ledger",
          to: "capability.ledger",
          imports: 1,
          calls: 1,
          declared: true,
          relationIds: []
        }
      ]);

      // 2. `archctx docs anchors`: symbol verification without worktree writes
      const anchorsRes = (await runCli("docs", ["anchors", "--json"], root)) as JsonEnvelope;
      expect(anchorsRes.ok, JSON.stringify(anchorsRes)).toBe(true);
      const anchorsReport = anchorsRes.data as unknown as DocsAnchorsReportV2;
      expect(anchorsReport.codeFacts).toEqual({ availability: "ready" });
      const billingFindings = anchorsReport.nodes.find((n) => n.nodeId === "capability.billing")!.findings;
      expect(billingFindings.map((f) => [f.kind, f.citation.text])).toEqual([
        ["missing-symbol", "missingGhostSymbol()"],
        ["missing-symbol", "src/billing/charge.ts#nonExistentCharge"]
      ]);

      // 3. `archctx flows check`: proves P2 entrypoint -> sink call flow
      const flowsRes = (await runCli("flows", ["check", "--json"], root)) as JsonEnvelope;
      expect(flowsRes.ok, JSON.stringify(flowsRes)).toBe(true);
      const flowsData = flowsRes.data as any;
      expect(flowsData.codeFacts.availability).toBe("ready");
      const billingFlow = flowsData.capabilities.find((c: any) => c.capabilityId === "capability.billing");
      expect(flowsData.ok).toBe(true);
      expect(billingFlow.p2Status).toBe("proven");

      // 4. `archctx scan` + `archctx decide accept` + `archctx verify <id>` with symbol killList
      const scanRes = (await runCli("scan", ["--json"], root)) as JsonEnvelope;
      expect(scanRes.ok, JSON.stringify(scanRes)).toBe(true);
      const scan = scanRes.data as unknown as RefactorScanV2;
      expect(scan.coverage.imports).toBe("complete");
      const v1ScanRes = (await runCli("refactor", ["scan", "--json"], root)) as JsonEnvelope;
      expect(v1ScanRes.ok, JSON.stringify(v1ScanRes)).toBe(true);
      expect((v1ScanRes.data as any).snapshot.codeFacts).toMatchObject({
        provider: "builtin",
        coverage: "complete"
      });
      const bypassFinding = scan.findings.find((f) => f.detector === "entrypoint-bypass");
      expect(bypassFinding).toBeDefined();

      const acceptedRes = await runCli("decide", [
        "accept",
        bypassFinding!.recommendationId,
        "--kill-symbol",
        "src/ledger/internal.ts#legacySecretBypass",
        "--reason",
        "Remove entrypoint bypass and legacySecretBypass helper"
      ], root);
      expect(acceptedRes.ok, JSON.stringify(acceptedRes)).toBe(true);
      git(root, "add", "-A");
      git(root, "-c", "user.name=ArchContext Test", "-c", "user.email=test@archcontext.dev", "commit", "-qm", "accept bypass decision");

      // Before removing `legacySecretBypass`, verify reports `still-present`
      const verifyBefore = (await runCli("verify", [bypassFinding!.recommendationId, "--json"], root)) as JsonEnvelope;
      expect(verifyBefore.ok, JSON.stringify(verifyBefore)).toBe(true);
      const beforeV2 = verifyBefore.data as unknown as RefactorVerifyV2;
      expect(beforeV2.disposition).toBe("unresolved");
      expect(beforeV2.killListChecks).toEqual([
        {
          kind: "symbol",
          target: "src/ledger/internal.ts#legacySecretBypass",
          required: true,
          status: "still-present"
        }
      ]);

      // Fix entrypoint bypass and remove `legacySecretBypass`, leaving store unsynced first -> stale!
      writeFileSync(
        join(root, "src/billing/charge.ts"),
        [
          'import { recordEntry } from "../ledger/index";',
          "",
          "export function chargeAccount(accountId: string, cents: number): string {",
          "  return recordEntry(accountId, cents);",
          "}",
          ""
        ].join("\n"),
        "utf8"
      );
      writeFileSync(
        join(root, "src/ledger/internal.ts"),
        [
          "export function internalAudit(accountId: string): string {",
          "  return `audit:${accountId}`;",
          "}",
          ""
        ].join("\n"),
        "utf8"
      );
      git(root, "add", "-A");
      git(root, "-c", "user.name=ArchContext Test", "-c", "user.email=test@archcontext.dev", "commit", "-qm", "remove bypass and legacySecretBypass");

      const verifyStale = (await runCli("verify", [bypassFinding!.recommendationId, "--json"], root)) as JsonEnvelope;
      expect(verifyStale.ok).toBe(true);
      expect((verifyStale.data as unknown as RefactorVerifyV2).disposition).toBe("stale");

      // Now seed builtin store -> verify reports `resolved` and `removed`!
      await runCli("index", ["seed", "--json"], root);
      const verifyAfter = (await runCli("verify", [bypassFinding!.recommendationId, "--json"], root)) as JsonEnvelope;
      expect(verifyAfter.ok, JSON.stringify(verifyAfter)).toBe(true);
      const afterV2 = verifyAfter.data as unknown as RefactorVerifyV2;
      expect(afterV2.disposition).toBe("resolved");
      expect(afterV2.killListChecks).toEqual([
        {
          kind: "symbol",
          target: "src/ledger/internal.ts#legacySecretBypass",
          required: true,
          status: "removed"
        }
      ]);

      // 5. `archctx debt --complete` evaluates full dependency & flow evidence with zero .codegraph
      const debtComplete = (await runCli("debt", ["--complete", "--json"], root)) as JsonEnvelope;
      expect(debtComplete.ok, JSON.stringify(debtComplete)).toBe(true);
      const checksByKind = new Map((debtComplete.data as any).checks.map((c: any) => [c.check, c.coverage]));
      expect(checksByKind.get("dependencies")).toBe("complete");
      expect(checksByKind.get("flows")).toBe("complete");

      // Zero .codegraph directory anywhere in worktree after full lifecycle!
      expect(existsSync(join(root, ".codegraph"))).toBe(false);
      expect(git(root, "status", "--porcelain")).toBe("");
    });
  }, 60_000);
});
