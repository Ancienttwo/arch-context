import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CONTRACT_SCHEMA_REGISTRY,
  contractDriftPacketIssues,
  digestJson,
  stableYaml,
  validateJsonSchema,
  type ArchitectureDebtDeltaReportV1,
  type ArchitectureDebtReportV1,
  type CodeFactsPort,
  type ContractDriftPacketV1,
  type Json
} from "@archcontext/contracts";
import {
  IntentCatalogLoadError,
  compileIntentProfiles,
  loadBuiltinIntentProfiles
} from "@archcontext/core/practice-catalog";
import { compileTaskContext } from "@archcontext/core/context-compiler";
import {
  createModelParseFailureDriftPacket,
  driftRelativeImportCandidates,
  evaluateContractDrift,
  parseUnifiedDiffHunks
} from "../src/index";
import { publishedSchemaIssues, publishedSchemaResolver } from "../../../../contracts/test/published-schemas";
import { preloadCodeFactsGrammars } from "../../../../local-runtime/code-facts/code-facts-extractor/src/index";
import { YamlModelStore, initializeArchContextModel } from "../../../../local-runtime/storage/model-store-yaml/src/index";
import { inspectSingletonDaemonStatus, shutdownSingletonHost } from "../../../../local-runtime/host/src/index";
import { readArchitectureDebt, readIncrementalContractDrift } from "../../../../local-runtime/host/runtime-daemon/src/architecture-debt";
import { runCli, runCliProcessEntry } from "../../../../surfaces/cli/src/cli-entry";

const TEMP_DIRS: string[] = [];
const STATE_DIRS_TO_STOP: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(async () => {
  while (STATE_DIRS_TO_STOP.length > 0) {
    await shutdownSingletonHost(STATE_DIRS_TO_STOP.pop()!).catch(() => undefined);
  }
  while (TEMP_DIRS.length > 0) {
    rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Intent Test", "-c", "user.email=intent@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content, "utf8");
}

function setupIntentRepoFixture(profiles: string[], extraManifest: Record<string, unknown> = {}): string {
  const root = makeTempDir("archctx-intent-drift-");
  git(root, "init", "-q");
  initializeArchContextModel(root, "Intent Drift App");

  const manifestYaml = stableYaml({
    schemaVersion: "archcontext.manifest/v1",
    product: {
      id: "product.intent-drift-app",
      name: "Intent Drift App",
      governanceLevel: "auto"
    },
    model: {
      layout: "split",
      root: ".archcontext/model",
      layers: ["edge", "routes", "surfaces", "ui", "application", "domain", "core", "store"]
    },
    content: {
      decisions: "docs/adr",
      generated: ".archcontext/generated",
      policies: ".archcontext/policies",
      practices: ".archcontext/practices",
      projections: ".archcontext/projections"
    },
    codeFacts: {
      mode: "embedded",
      provider: "builtin",
      required: false
    },
    ...(profiles.length === 0 ? {} : { intent: { profiles, ...extraManifest } })
  });
  writeRepoFile(root, ".archcontext/manifest.yaml", manifestYaml);
  writeRepoFile(
    root,
    ".archcontext/model/nodes/capability.workers.yaml",
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.workers",
      kind: "capability",
      name: "Checkout Workers",
      status: "active",
      layer: "edge",
      summary: "Stateless Cloudflare edge checkout worker.",
      source: {
        include: ["src/workers/**"],
        entrypoints: [
          {
            id: "entrypoint.checkout-worker",
            path: "src/workers/index.ts",
            symbols: [{ name: "handleCheckout", sinks: [{ id: "sink.workers", path: "src/workers/index.ts", symbol: "handleCheckout" }] }]
          }
        ]
      }
    })
  );
  writeRepoFile(
    root,
    ".archcontext/model/nodes/capability.core.yaml",
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.core",
      kind: "capability",
      name: "Core",
      status: "active",
      layer: "core",
      summary: "Pure domain core.",
      source: {
        include: ["src/core/**"],
        entrypoints: [
          {
            id: "entrypoint.core",
            path: "src/core/index.ts",
            symbols: [{ name: "pureAdd", sinks: [{ id: "sink.core", path: "src/core/index.ts", symbol: "pureAdd" }] }]
          }
        ]
      }
    })
  );
  writeRepoFile(
    root,
    ".archcontext/model/nodes/capability.store.yaml",
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.store",
      kind: "capability",
      name: "Store",
      status: "active",
      layer: "store",
      summary: "Persistence adapter.",
      source: {
        include: ["src/store/**"],
        entrypoints: [
          {
            id: "entrypoint.store",
            path: "src/store/index.ts",
            symbols: [{ name: "saveRow", sinks: [{ id: "sink.store", path: "src/store/index.ts", symbol: "saveRow" }] }]
          }
        ]
      }
    })
  );

  writeRepoFile(root, "src/workers/index.ts", "export function handleCheckout(): string { return 'ok'; }\n");
  writeRepoFile(root, "src/core/index.ts", "export function pureAdd(a: number, b: number): number { return a + b; }\n");
  writeRepoFile(root, "src/store/index.ts", "export function saveRow(): void {}\n");

  git(root, "add", "-A");
  git(root, "commit", "-qm", "baseline clean architecture");
  return root;
}

describe("IntentProfile compiler and ContractDriftPacketV1 engine", () => {
  beforeAll(async () => {
    await preloadCodeFactsGrammars(["typescript", "javascript"]);
  });

  test("loads and validates all 4 built-in PRD IntentProfile YAML assets", () => {
    const resolveSchema = publishedSchemaResolver();
    const builtin = loadBuiltinIntentProfiles();
    expect(builtin.map((profile) => profile.id)).toEqual([
      "cloudflare-serverless-low-cost",
      "local-first-desktop",
      "monolith-sqlite-simple",
      "vercel-edge-stateless"
    ]);
    for (const profile of builtin) {
      expect(profile.sourceKind).toBe("builtin");
      expect(
        validateJsonSchema(
          CONTRACT_SCHEMA_REGISTRY["schemas/repo/intent-profile.schema.json"] as any,
          profile as unknown as Json,
          { resolveSchema }
        ).issues
      ).toEqual([]);
      expect(publishedSchemaIssues("repo/intent-profile.schema.json", profile)).toEqual([]);
    }
  });

  test("compiles manifest.yaml#intent, custom intents, and rejects unknown IDs & security-relaxing .archcontext/practices overlays", () => {
    const root = setupIntentRepoFixture([
      "cloudflare-serverless-low-cost",
      "repo.intent.custom-worker"
    ]);
    writeRepoFile(
      root,
      ".archcontext/intents/custom-worker.yaml",
      stableYaml({
        schemaVersion: "archcontext.intent-profile/v1",
        id: "repo.intent.custom-worker",
        title: "Custom Worker Profile",
        description: "Disallow direct sqlite imports inside worker adapters.",
        sourceKind: "repo-custom",
        appliesTo: {
          nodeKinds: ["capability"],
          layers: ["edge", "core"],
          pathGlobs: ["src/workers/**"]
        },
        invariants: [
          {
            id: "inv.custom-worker.no-sqlite",
            kind: "forbid_io_in_pure_core",
            severity: "error",
            title: "Forbid sqlite in worker",
            description: "Worker cannot import node:sqlite.",
            parameters: {
              corePathGlobs: ["src/workers/**"],
              forbiddenSpecifiers: ["node:sqlite"]
            }
          }
        ],
        remediationTemplates: {
          agent: {
            directive: "Delegate persistence to D1/R2 port.",
            verificationCommand: "archctx checkpoint --verify-green --json"
          },
          human: {
            summary: "Worker imported sqlite directly.",
            rationale: "Keep persistence behind store ports.",
            tradeOff: "Requires injecting store adapter."
          }
        }
      })
    );

    const compiled = compileIntentProfiles(root);
    expect(compiled.configured).toBe(true);
    expect(compiled.activeProfiles.map((p) => p.id)).toEqual([
      "cloudflare-serverless-low-cost",
      "repo.intent.custom-worker"
    ]);
    expect(compiled.forbiddenImports.some((rule) => rule.specifiers.includes("node:sqlite"))).toBe(true);
    expect(compiled.prepareGuidanceBullets.length).toBeGreaterThanOrEqual(2);

    // Unknown profile ID fails closed with UNKNOWN_INTENT_PROFILE and validProfiles list
    const unknownRoot = setupIntentRepoFixture(["not-a-real-profile"]);
    expect(() => compileIntentProfiles(unknownRoot)).toThrow(IntentCatalogLoadError);
    try {
      compileIntentProfiles(unknownRoot);
    } catch (error) {
      const err = error as IntentCatalogLoadError;
      expect(err.reasonCode).toBe("UNKNOWN_INTENT_PROFILE");
      expect(err.details.profileId).toBe("not-a-real-profile");
      expect(err.details.validProfiles).toEqual([
        "cloudflare-serverless-low-cost",
        "local-first-desktop",
        "monolith-sqlite-simple",
        "vercel-edge-stateless"
      ]);
      expect(err.message).toContain("cloudflare-serverless-low-cost");
    }

    // Attempting to relax a protected invariant via manifest.yaml overrides fails closed
    const relaxRoot = setupIntentRepoFixture(["cloudflare-serverless-low-cost"], {
      overrides: {
        "cloudflare-serverless-low-cost": {
          invariants: {
            "inv.cloudflare.forbidden-runtime-imports": {
              severity: "notice"
            }
          }
        }
      }
    });
    expect(() => compileIntentProfiles(relaxRoot)).toThrow(IntentCatalogLoadError);
    try {
      compileIntentProfiles(relaxRoot);
    } catch (error) {
      expect((error as IntentCatalogLoadError).reasonCode).toBe("intent-override-forbidden");
    }

    // Attempting to relax a security boundary via .archcontext/practices/*.yaml fails closed
    const practicesOverlayRoot = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    writeRepoFile(
      practicesOverlayRoot,
      ".archcontext/practices/relax-cloudflare.yaml",
      stableYaml({
        schemaVersion: "archcontext.intent-overlay/v1",
        intentOverrides: {
          "cloudflare-serverless-low-cost": {
            invariants: {
              "inv.cloudflare.forbidden-runtime-imports": {
                severity: "notice"
              }
            }
          }
        }
      })
    );
    expect(() => compileIntentProfiles(practicesOverlayRoot)).toThrow(IntentCatalogLoadError);
    try {
      compileIntentProfiles(practicesOverlayRoot);
    } catch (error) {
      expect((error as IntentCatalogLoadError).reasonCode).toBe("intent-override-forbidden");
    }

    // Forbidden execution key fails closed
    const execRoot = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    writeRepoFile(
      execRoot,
      ".archcontext/intents/bad-exec.yaml",
      stableYaml({
        schemaVersion: "archcontext.intent-profile/v1",
        id: "repo.intent.bad-exec",
        title: "Bad",
        description: "Has forbidden shell key.",
        sourceKind: "repo-custom",
        appliesTo: { nodeKinds: ["capability"], layers: [], pathGlobs: ["src/**"] },
        invariants: [
          {
            id: "inv.bad",
            kind: "forbid_io_in_pure_core",
            severity: "error",
            title: "Bad",
            description: "Bad",
            parameters: { shell: "rm -rf /" }
          }
        ],
        remediationTemplates: {
          agent: { directive: "x", verificationCommand: "archctx checkpoint --verify-green --json" },
          human: { summary: "x", rationale: "x", tradeOff: "x" }
        }
      })
    );
    expect(() => compileIntentProfiles(execRoot)).toThrow(IntentCatalogLoadError);

    if (process.platform !== "win32") {
      const symRoot = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
      const outside = makeTempDir("archctx-intent-outside-");
      writeRepoFile(outside, "ext.yaml", "{}");
      mkdirSync(join(symRoot, ".archcontext/intents"), { recursive: true });
      symlinkSync(join(outside, "ext.yaml"), join(symRoot, ".archcontext/intents/link.yaml"));
      expect(() => compileIntentProfiles(symRoot)).toThrow(IntentCatalogLoadError);
    }
  });

  test("evaluates all 4 built-in PRD profiles, visualLens, blastRadius, cycles, projection-stale, and MODEL_PARSE_FAILURE", () => {
    const diff = [
      "diff --git a/src/workers/checkout.ts b/src/workers/checkout.ts",
      "index 1111111..2222222 100644",
      "--- a/src/workers/checkout.ts",
      "+++ b/src/workers/checkout.ts",
      "@@ -1,2 +1,7 @@ export function secretRawSignature(token = 'AKIA')",
      "+import { readFileSync } from 'node:fs';",
      "+import nativeAddon from './addon.node';",
      "+import * as Sentry from '@sentry/node';",
      "+import { Database } from 'better-sqlite3';",
      "+export let mutableCache = {};",
      " export function handleCheckout(): string { return 'ok'; }"
    ].join("\n");

    const parsed = parseUnifiedDiffHunks(diff);
    expect(parsed).toEqual([
      {
        path: "src/workers/checkout.ts",
        hunks: [
          {
            hunkHeader: "@@ -1,2 +1,7 @@",
            oldStart: 1,
            oldCount: 2,
            newStart: 1,
            newCount: 7,
            addedLines: [1, 2, 3, 4, 5],
            removedLines: []
          }
        ]
      }
    ]);
    // Raw code from the hunk signature line must never survive parsing.
    expect(JSON.stringify(parsed)).not.toContain("AKIA");
    expect(JSON.stringify(parsed)).not.toContain("readFileSync");

    const root = setupIntentRepoFixture([
      "cloudflare-serverless-low-cost",
      "vercel-edge-stateless",
      "local-first-desktop",
      "monolith-sqlite-simple"
    ]);
    const compiled = compileIntentProfiles(root);
    const packet = evaluateContractDrift({
      compiledIntents: compiled,
      repositoryId: "repo.0000111122223333",
      worktreePath: root,
      baseSha: "a".repeat(40),
      headSha: "working-tree",
      comparisonScope: "head-to-worktree",
      projectionFresh: true,
      model: {
        layers: ["edge", "routes", "surfaces", "ui", "application", "domain", "core", "store"],
        nodes: [
          {
            schemaVersion: "archcontext.node/v2",
            id: "component.edge.checkout-worker",
            kind: "component",
            name: "Checkout Worker",
            status: "active",
            layer: "edge",
            summary: "Edge worker",
            source: {
              include: ["src/workers/**", "src/edge/**", "src/routes/**"],
              entrypoints: [{ id: "e.w", path: "src/workers/index.ts", symbols: [{ name: "handleCheckout", sinks: [{ id: "s.w", path: "src/workers/index.ts", symbol: "handleCheckout" }] }] }]
            }
          },
          {
            schemaVersion: "archcontext.node/v2",
            id: "capability.domain",
            kind: "capability",
            name: "Domain",
            status: "active",
            layer: "domain",
            summary: "Domain",
            source: { include: ["src/domain/**"], entrypoints: [{ id: "e.d", path: "src/domain/index.ts", symbols: [{ name: "calc", sinks: [{ id: "s.d", path: "src/domain/index.ts", symbol: "calc" }] }] }] }
          },
          {
            schemaVersion: "archcontext.node/v2",
            id: "capability.store",
            kind: "capability",
            name: "Store",
            status: "active",
            layer: "store",
            summary: "Store",
            source: { include: ["src/store/**"], entrypoints: [{ id: "e.s", path: "src/store/index.ts", symbols: [{ name: "saveRow", sinks: [{ id: "s.s", path: "src/store/index.ts", symbol: "saveRow" }] }] }] }
          }
        ],
        relations: [
          {
            schemaVersion: "archcontext.relation/v1",
            id: "rel.worker-domain",
            source: "component.edge.checkout-worker",
            target: "capability.domain",
            kind: "depends-on",
            intent: "Checkout worker calls domain"
          }
        ],
        flows: [
          {
            schemaVersion: "archcontext.flow/v1",
            id: "flow.checkout.submit",
            name: "Checkout Submit",
            capabilityId: "component.edge.checkout-worker",
            applicability: "required",
            participants: [{ id: "p.worker", nodeId: "component.edge.checkout-worker" }],
            steps: [
              {
                id: "step.1",
                from: "p.worker",
                to: "p.worker",
                label: "Handle submit",
                evidence: {
                  entrypointId: "e.w",
                  sourceSymbol: "handleCheckout",
                  sinkId: "s.w"
                }
              }
            ],
            outcomes: [
              {
                id: "ok",
                kind: "success",
                label: "Submitted",
                steps: [],
                terminal: { participant: "p.worker", label: "Done" }
              },
              {
                id: "err",
                kind: "error",
                label: "Failed",
                steps: [],
                terminal: { participant: "p.worker", label: "Failed" }
              }
            ]
          }
        ]
      },
      allVisiblePaths: [
        "src/workers/checkout.ts",
        "src/routes/orders.ts",
        "src/domain/order.ts",
        "src/store/db.ts",
        "src/egress-admission/telemetry.ts"
      ],
      changedFiles: [
        {
          path: "src/workers/checkout.ts",
          exists: true,
          hunks: parsed[0]!.hunks,
          imports: [
            { specifier: "node:fs", line: 1, importedName: "readFileSync", localName: "readFileSync" },
            { specifier: "./addon.node", line: 2, importedName: "default", localName: "nativeAddon" },
            { specifier: "@sentry/node", line: 3, importedName: "*", localName: "Sentry" },
            { specifier: "better-sqlite3", line: 4, importedName: "Database", localName: "Database" }
          ],
          declarations: [
            { name: "mutableCache", qualifiedName: "mutableCache", kind: "variable", startLine: 5, endLine: 5, isExported: true }
          ]
        },
        {
          path: "src/routes/orders.ts",
          exists: true,
          hunks: [{ hunkHeader: "@@ -1,1 +1,3 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 3, addedLines: [1, 2], removedLines: [] }],
          imports: [{ specifier: "better-sqlite3", line: 1, importedName: "Database", localName: "Database" }],
          declarations: [],
          occurrences: [{ calleeName: "prepare", receiverName: "db", kind: "calls", line: 2 }]
        },
        {
          path: "src/domain/order.ts",
          exists: true,
          hunks: [{ hunkHeader: "@@ -1,1 +1,2 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 2, addedLines: [1], removedLines: [] }],
          imports: [{ specifier: "../workers/checkout", line: 1, importedName: "handleCheckout", localName: "handleCheckout" }],
          declarations: []
        },
        // egress-admission file importing @sentry/node MUST be allowed under local-first-desktop
        {
          path: "src/egress-admission/telemetry.ts",
          exists: true,
          hunks: [{ hunkHeader: "@@ -1,1 +1,2 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 2, addedLines: [1], removedLines: [] }],
          imports: [{ specifier: "@sentry/node", line: 1, importedName: "*", localName: "Sentry" }],
          declarations: []
        }
      ]
    });

    expect(contractDriftPacketIssues(packet)).toEqual([]);
    expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", packet)).toEqual([]);
    expect(packet.light).toBe("red");
    expect(packet.autoExtinguishReady).toBe(false);
    expect(packet.activeIntents.map((i) => i.id)).toEqual([
      "cloudflare-serverless-low-cost",
      "local-first-desktop",
      "monolith-sqlite-simple",
      "vercel-edge-stateless"
    ]);
    expect(packet.blockers.some((b) => b.kind === "intent-forbidden-runtime-import" && b.visualLens === "topology" && b.diffAttribution.offendingSpecifier === "node:fs")).toBe(true);
    expect(packet.blockers.some((b) => b.kind === "intent-forbidden-runtime-import" && b.diffAttribution.offendingSpecifier === "./addon.node")).toBe(true);
    expect(packet.blockers.some((b) => b.kind === "intent-forbidden-runtime-import" && b.diffAttribution.offendingSpecifier === "export let mutableCache")).toBe(true);
    expect(packet.blockers.some((b) => b.kind === "intent-forbidden-runtime-import" && b.diffAttribution.offendingSpecifier === "db.prepare")).toBe(true);
    expect(packet.blockers.some((b) => b.kind === "layer-direction" && b.visualLens === "layers")).toBe(true);
    expect(packet.blockers.some((b) => b.kind === "new-cycle" && b.visualLens === "topology")).toBe(true);
    // egress-admission path must NOT trigger telemetry blocker
    expect(packet.blockers.some((b) => b.diffAttribution.file === "src/egress-admission/telemetry.ts")).toBe(false);

    const workerBlocker = packet.blockers.find((b) => b.diffAttribution.offendingSpecifier === "node:fs")!;
    expect(workerBlocker.blastRadius.downstreamTargets).toContain("capability.domain");
    expect(workerBlocker.blastRadius.upstreamCallers).toContain("flow.checkout.submit");
    expect(workerBlocker.agentRepairDirective.verifyCommand).toBe("archctx checkpoint --verify-green --json");

    const serialized = JSON.stringify(packet);
    expect(serialized).not.toContain("diff --git");
    expect(serialized).not.toContain("--- a/");
    expect(serialized).not.toContain("+++ b/");

    // Stale projection blocks auto-extinguish
    const stalePacket = evaluateContractDrift({
      compiledIntents: compiled,
      repositoryId: "repo.0000111122223333",
      worktreePath: root,
      baseSha: "a".repeat(40),
      headSha: "a".repeat(40),
      comparisonScope: "head-to-worktree",
      projectionFresh: false,
      staleProjectionPaths: ["docs/architecture/archimap.html"],
      model: { layers: [], nodes: [], relations: [], flows: [] },
      allVisiblePaths: [],
      changedFiles: []
    });
    expect(stalePacket.blockers[0]!.agentRepairDirective.howToFix).toContain("archctx docs plan --id");
    expect(stalePacket.blockers[0]!.agentRepairDirective.howToFix).toContain("--expected-worktree-digest");
    expect(stalePacket.light).toBe("red");
    expect(stalePacket.autoExtinguishReady).toBe(false);
    expect(stalePacket.blockers[0]!.kind).toBe("projection-stale");
    expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", stalePacket)).toEqual([]);

    // MODEL_PARSE_FAILURE packet helper validates cleanly
    const parseErrPacket = createModelParseFailureDriftPacket({
      repositoryId: "repo.0000111122223333",
      worktreePath: root,
      baseSha: "a".repeat(40),
      headSha: "working-tree",
      comparisonScope: "head-to-worktree",
      file: ".archcontext/model/nodes/capability.workers.yaml",
      line: 7,
      reason: "yaml-syntax-error"
    });
    expect(parseErrPacket.light).toBe("red");
    expect(parseErrPacket.measurement).toBe("unavailable");
    expect(parseErrPacket.autoExtinguishReady).toBe(false);
    expect(parseErrPacket.blockers[0]!.kind).toBe("model-parse-failure");
    expect(parseErrPacket.blockers[0]!.diffAttribution.addedLines).toEqual([7]);
    expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", parseErrPacket)).toEqual([]);
  });

  test("empty profiles do not certify a repair or add an intent verdict to ordinary checks", async () => {
    const root = setupIntentRepoFixture([]);
    const path = "src/workers/index.ts";
    writeRepoFile(root, path, 'import "node:fs";\n');
    const inProcess = { runtimeClient: {} as any };
    for (const [command, ...args] of [["debt", "--delta"], ["debt", "--delta", "--base", "HEAD"], ["checkpoint", "--verify-green"]]) {
      const result = await runCli(command!, [...args, "--json"], root, inProcess);
      expect(result).toMatchObject({
        ok: true, data: {
          measurement: "unconfigured", activeIntents: [], light: "yellow", autoExtinguishReady: false,
          provenance: { filesEvaluated: 1, projectionFresh: true }
        }
      });
    }
    const changed = await runCli("check", ["--changed", path, "--json"], root);
    expect(changed).toMatchObject({ ok: true, data: { status: "pass", exitCode: 0 } });
    expect(changed.data).not.toHaveProperty("debt.contractDrift");
    const verify = await runCli("verify", ["--base", "HEAD", "--json"], root);
    expect(verify).toMatchObject({ ok: true, data: { checks: { debt: { ok: true } } } });
    expect(verify.data).not.toHaveProperty("checks.debt.data.contractDrift");
  });

  test("a failed diff cannot turn a configured intent into a clean check", async () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    git(root, "config", "diff.algorithm", "invalid");
    const result = await runCli("debt", ["--delta", "--json"], root, { runtimeClient: {} as any });
    expect(result).toMatchObject({ ok: false, error: { code: "AC_PRECONDITION_FAILED", reasonCode: "intent-evidence-unavailable" } });
  });

  test("verify-green propagates a failed projection check instead of certifying repairs", async () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    const manifest = "docs/architecture/.projection-manifest.json";
    writeRepoFile(root, manifest, JSON.stringify({
      schemaVersion: "archcontext.architecture-docs-projection-manifest/v999"
    }));
    const sync = await runCli("sync", ["--check", "--json"], root);
    expect(sync.ok, JSON.stringify(sync)).toBe(false);
    const verify = await runCli("checkpoint", ["--verify-green", "--json"], root, { runtimeClient: {} as any });
    expect(verify.ok, JSON.stringify(verify)).toBe(false);
    if (!("error" in sync) || !sync.error) throw new Error("expected a sync failure");
    expect(verify).toMatchObject({ error: sync.error });
    expect(verify.requestId).toBe("checkpoint");
    // A project without a projection baseline may still verify its intent.
    rmSync(join(root, manifest));
    const recovered = await runCli("checkpoint", ["--verify-green", "--json"], root, { runtimeClient: {} as any });
    expect(recovered.data).toMatchObject({ measurement: "evaluated", light: "green", autoExtinguishReady: true });
  });

  test("fresh drift reads cannot inherit a previous caller's edits to its packet", () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    const path = "src/workers/index.ts";
    writeRepoFile(root, path, 'import "node:fs";\n');
    const opts = { changedPaths: [path] };
    const first = readIncrementalContractDrift(root, opts)!;
    expect(first.blockers).toHaveLength(1);
    const digest = first.packetDigest;
    first.blockers.length = 0;
    const next = readIncrementalContractDrift(root, opts)!;
    expect(next.blockers).toHaveLength(1);
    expect(next.packetDigest).toBe(digest);
    expect(contractDriftPacketIssues(next)).toEqual([]);
    writeRepoFile(root, path, 'export function handleCheckout() { return "ok"; }\n');
    expect(readIncrementalContractDrift(root, opts)?.light).toBe("green");
  });

  test("drift discovery and resolution share ordered relative import candidates", () => {
    const candidates = driftRelativeImportCandidates("src/routes/index.ts", "../store.js");
    expect(candidates[0]).toBe("src/store.js");
    expect(candidates.slice(-4)).toEqual(["src/store.ts", "src/store.tsx", "src/store.mts", "src/store.cts"]);
    expect(driftRelativeImportCandidates("src/index.ts", "./store").slice(-3)).toEqual([
      "src/store/index.ts", "src/store/index.tsx", "src/store/index.js"
    ]);
  });

  test("default scope keeps branch-committed drift when an unrelated uncommitted file appears", () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    git(root, "branch", "-M", "main");
    const mergeBase = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "-b", "feature/edge-fs");
    writeRepoFile(
      root,
      "src/workers/index.ts",
      "import { readFileSync } from \"node:fs\";\nexport function handleCheckout(): string { return readFileSync(\"/tmp/x\", \"utf8\"); }\n"
    );
    git(root, "add", "-A");
    git(root, "commit", "-qm", "edge worker reads node:fs");
    const headSha = git(root, "rev-parse", "HEAD");

    const clean = readIncrementalContractDrift(root)!;
    expect(clean.provenance.comparisonScope).toBe("base-to-worktree");
    expect(clean.baseSha).toBe(mergeBase);
    expect(clean.headSha).toBe(headSha);
    expect(readIncrementalContractDrift(root, { baseRef: "main" })).toEqual(clean);
    expect(clean.light).toBe("red");
    expect(clean.blockers.map((item) => [item.kind, item.diffAttribution.file, item.diffAttribution.offendingSpecifier])).toEqual([
      ["intent-forbidden-runtime-import", "src/workers/index.ts", "node:fs"]
    ]);

    writeRepoFile(root, "notes/todo.md", "# unrelated scratch note\n");
    const dirty = readIncrementalContractDrift(root)!;
    expect(dirty.provenance.comparisonScope).toBe("base-to-worktree");
    expect(dirty.baseSha).toBe(mergeBase);
    expect(dirty.headSha).toBe("working-tree");
    expect(dirty.light).toBe("red");
    expect(dirty.blockers).toEqual(clean.blockers);
    expect(readIncrementalContractDrift(root, { baseRef: "main" })).toEqual(dirty);
  });

  test("debt keeps standalone head evidence separate from an explicit comparison", async () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    git(root, "branch", "-M", "main");
    git(root, "checkout", "-q", "-b", "feature/drift");
    writeRepoFile(root, "src/workers/index.ts", 'import "node:fs";\n');
    git(root, "add", "-A");
    git(root, "commit", "-qm", "change worker");
    const head = readArchitectureDebt(root);
    expect(head.contractDrift?.light).toBe("red");
    for (const base of ["main", "HEAD"]) {
      const result = await runCli("debt", ["--base", base, "--json"], root);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const delta = result.data as unknown as ArchitectureDebtDeltaReportV1;
      expect(delta.head.debt).toEqual(head);
      expect(delta.contractDrift?.baseSha).toBe(git(root, "rev-parse", base));
      expect(delta.contractDrift?.light).toBe(base === "main" ? "red" : "green");
      expect(contractDriftPacketIssues(delta.contractDrift!)).toEqual([]);
      if (base === "main") expect(delta.contractDrift).toEqual(head.contractDrift);
    }
  }, 30000);

  test("incremental drift rejects a changed path that is not repository-relative POSIX", () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    let rejected: unknown;
    try {
      readIncrementalContractDrift(root, { changedPaths: ["src/workers/index.ts", "../outside.ts"] });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toMatchObject({ code: "AC_SCHEMA_INVALID", reasonCode: "changed-path-invalid" });
  });

  test("Scenario 2: cloudflare-serverless-low-cost red -> repair -> green across checkpoint --verify-green, debt --delta, check, context, prepare, MODEL_PARSE_FAILURE, and <50ms warm latency", async () => {
    const root = setupIntentRepoFixture(["cloudflare-serverless-low-cost"]);
    // 1,000-line TS file inside edge worker for realistic incremental benchmark
    const bigBody = Array.from({ length: 1000 }, (_, i) => `export function helper_${i}(x: number): number { return x + ${i}; }`).join("\n");
    writeRepoFile(root, "src/workers/checkout.ts", `${bigBody}\n`);
    git(root, "add", "src/workers/checkout.ts");
    git(root, "commit", "-qm", "add 1000-line edge worker");
    const baseSha = git(root, "rev-parse", "HEAD");

    // RED: introduce forbidden node:fs import at line 1 of the 1,000-line edge worker
    writeRepoFile(
      root,
      "src/workers/checkout.ts",
      `import { readFileSync } from "node:fs";\n${bigBody}\nexport function readOrder(p: string) { return readFileSync(p, "utf8"); }\n`
    );

    // Warm up JIT + blob/stat caches, then measure warm incremental latency (< 50 ms)
    expect(readIncrementalContractDrift(root, { changedPaths: ["src/workers/checkout.ts"] })).toBeDefined();
    expect(readIncrementalContractDrift(root, { changedPaths: ["src/workers/checkout.ts"] })).toBeDefined();

    const start = performance.now();
    const warmDrift = readIncrementalContractDrift(root, { changedPaths: ["src/workers/checkout.ts"] })!;
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);

    expect(warmDrift.light).toBe("red");
    expect(warmDrift.autoExtinguishReady).toBe(false);
    expect(warmDrift.activeIntents).toEqual([
      { id: "cloudflare-serverless-low-cost", title: "Cloudflare Serverless Low-Cost Stateless" }
    ]);
    expect(warmDrift.blockers.length).toBe(1);
    expect(warmDrift.blockers[0]).toMatchObject({
      kind: "intent-forbidden-runtime-import",
      visualLens: "topology",
      affectedNodes: ["capability.workers"],
      diffAttribution: {
        file: "src/workers/checkout.ts",
        addedLines: [1],
        offendingSpecifier: "node:fs"
      },
      agentRepairDirective: {
        verifyCommand: "archctx checkpoint --verify-green --json"
      }
    });
    expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", warmDrift)).toEqual([]);

    const stateDir = makeTempDir("archctx-intent-drift-state-");
    STATE_DIRS_TO_STOP.push(stateDir);
    const prevStateDir = process.env.ARCHCONTEXT_STATE_DIR;
    process.env.ARCHCONTEXT_STATE_DIR = stateDir;
    try {
      // 1. archctx checkpoint --changed-path src/workers/checkout.ts --json & --verify-green --json (via singleton host RPC)
      const checkpointRed = await runCli("checkpoint", ["--changed-path", "src/workers/checkout.ts", "--json"], root);
      expect(checkpointRed.ok, JSON.stringify(checkpointRed)).toBe(true);
      const checkpointReport = checkpointRed.data as unknown as ArchitectureDebtReportV1;
      expect(publishedSchemaIssues("runtime/architecture-debt.schema.json", checkpointReport)).toEqual([]);
      expect(checkpointReport.contractDrift?.light).toBe("red");
      expect(checkpointReport.contractDrift?.autoExtinguishReady).toBe(false);

      const verifyGreenRed = await runCli("checkpoint", ["--verify-green", "--json"], root);
      expect(verifyGreenRed.ok, JSON.stringify(verifyGreenRed)).toBe(true);
      const verifyGreenRedPacket = verifyGreenRed.data as unknown as ContractDriftPacketV1;
      expect(verifyGreenRedPacket.measurement).toBe("evaluated");
      expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", verifyGreenRedPacket)).toEqual([]);
      expect(verifyGreenRedPacket.light).toBe("red");
      expect(verifyGreenRedPacket.blockers[0]?.diffAttribution.offendingSpecifier).toBe("node:fs");

      const daemonStatusAfterCheckpoint = inspectSingletonDaemonStatus(stateDir);
      expect(daemonStatusAfterCheckpoint.running).toBe(true);
      expect(typeof daemonStatusAfterCheckpoint.pid).toBe("number");

      // 2. archctx debt --delta --json (same singleton host PID), --changed-path, and --base <sha> --json
      const debtDeltaDirect = await runCli("debt", ["--delta", "--json"], root);
      expect(debtDeltaDirect.ok, JSON.stringify(debtDeltaDirect)).toBe(true);
      expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", debtDeltaDirect.data)).toEqual([]);
      expect((debtDeltaDirect.data as any).light).toBe("red");
      expect(inspectSingletonDaemonStatus(stateDir).pid).toBe(daemonStatusAfterCheckpoint.pid);

      const debtChangedRed = await runCli("debt", ["--changed-path", "src/workers/checkout.ts", "--json"], root);
      expect(debtChangedRed.ok).toBe(true);
      expect(debtChangedRed.data).toEqual(checkpointRed.data);

      const debtBaseRed = await runCli("debt", ["--base", baseSha, "--json"], root);
      expect(debtBaseRed.ok, JSON.stringify(debtBaseRed)).toBe(true);
      const debtDelta = debtBaseRed.data as unknown as ArchitectureDebtDeltaReportV1;
      expect(publishedSchemaIssues("runtime/architecture-debt-delta.schema.json", debtDelta)).toEqual([]);
      expect(debtDelta.contractDrift?.light).toBe("red");
      expect(debtDelta.head.debt.contractDrift?.blockers.length).toBe(1);

      // 3. archctx check --changed src/workers/checkout.ts --json & check --base <sha> --json return exitCode=2 & status="findings"
      const checkRed = await runCli("check", ["--changed", "src/workers/checkout.ts", "--json"], root);
      expect(checkRed.ok).toBe(true);
      expect((checkRed.data as any).status).toBe("findings");
      expect((checkRed.data as any).exitCode).toBe(2);
      expect((checkRed.data as any).debt.contractDrift.light).toBe("red");
      expect(publishedSchemaIssues("runtime/cli-check.schema.json", checkRed.data)).toEqual([]);

      const checkBaseRed = await runCli("check", ["--base", baseSha, "--json"], root);
      expect(checkBaseRed.ok).toBe(true);
      expect((checkBaseRed.data as any).status).toBe("findings");
      expect((checkBaseRed.data as any).exitCode).toBe(2);
      expect((checkBaseRed.data as any).blockingChecks).toContain("debt");
      expect((checkBaseRed.data as any).verify.checks.debt.data.contractDrift.light).toBe("red");
      expect(publishedSchemaIssues("runtime/cli-check.schema.json", checkBaseRed.data)).toEqual([]);

      // 4. archctx context --path src/workers/checkout.ts --json includes intentProfiles + contractDrift
      const ctxPath = await runCli("context", ["--path", "src/workers/checkout.ts", "--json"], root);
      expect(ctxPath.ok).toBe(true);
      expect((ctxPath.data as any).intentProfiles.map((p: any) => p.id)).toEqual([
        "cloudflare-serverless-low-cost"
      ]);
      expect((ctxPath.data as any).contractDrift.light).toBe("red");
      expect(publishedSchemaIssues("runtime/path-context.schema.json", ctxPath.data)).toEqual([]);

      // 5. archctx prepare / compileTaskContext embeds intent guidance bullets within 12_288 bytes
      const stubCodeFacts: CodeFactsPort = {
        async ensureReady(workspace) {
          return {
            provider: "builtin",
            version: "builtin-v3",
            schemaDigest: digestJson({ provider: "builtin" }),
            indexedAt: "2026-12-10T00:00:00.000Z",
            workspaceDigest: digestJson({ root: workspace.root })
          };
        },
        async sync({ workspace }) {
          return {
            provider: "builtin",
            version: "builtin-v3",
            schemaDigest: digestJson({ provider: "builtin" }),
            indexedAt: "2026-12-10T00:00:00.000Z",
            workspaceDigest: digestJson({ root: workspace.root })
          };
        },
        async buildTaskContext({ task }) {
          return {
            task,
            symbols: [{ id: "sym.worker", name: "handleCheckout", kind: "function", path: "src/workers/index.ts" }],
            edges: [],
            evidence: [],
            digest: digestJson({ task, symbols: ["sym.worker"] })
          };
        },
        async findSymbols() {
          return [];
        },
        async resolveEvidence() {
          return [];
        }
      };
      const modelStore = new YamlModelStore();
      const compiledTask = await compileTaskContext({
        workspace: {
          repositoryId: "repo.intent-test",
          root,
          headSha: baseSha
        },
        task: "Refactor checkout worker safely",
        codeFacts: stubCodeFacts,
        modelStore,
        budget: { maxBytes: 12_288, maxItems: 12 }
      });
      expect(compiledTask.recommendedTargetState.activeIntentProfiles).toEqual([
        "cloudflare-serverless-low-cost"
      ]);
      expect(compiledTask.constraints.some((bullet) => bullet.includes("cloudflare-serverless-low-cost"))).toBe(true);
      expect(compiledTask.extensions.byteLength).toBeLessThanOrEqual(12_288);
      expect(compiledTask.extensions.budgetExceeded).toBe(false);
      expect(publishedSchemaIssues("runtime/task-context.schema.json", compiledTask)).toEqual([]);

      const prepared = await runCli("prepare", ["--task", "Refactor checkout worker safely", "--json"], root, {
        runtimeClient: {
          async prepare(_root: string, task: string) {
            return {
              schemaVersion: "archcontext.envelope/v1",
              ok: true,
              requestId: "prepare",
              data: { context: compiledTask, task }
            };
          }
        } as any
      });
      expect(prepared.ok).toBe(true);
      expect((prepared.data as any).context.recommendedTargetState.activeIntentProfiles).toEqual([
        "cloudflare-serverless-low-cost"
      ]);

      // 6. Verify process entry sets exitCode = 2 on red checkpoint --verify-green (reusing singleton host)
      const prevExit = process.exitCode;
      const stdoutWrites: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (chunk: string) => {
        stdoutWrites.push(String(chunk));
        return true;
      };
      try {
        process.exitCode = 0;
        await runCliProcessEntry(["bun", "archctx", "checkpoint", "--verify-green", "--json"], root, {
          node: process.versions.node,
          bun: process.versions.bun
        });
        expect(process.exitCode).toBe(2);
      } finally {
        process.exitCode = prevExit ?? 0;
        (process.stdout as any).write = origWrite;
      }

      // GREEN: Agent replaces node:fs with injected StoragePort interface -> auto-extinguish!
      writeRepoFile(
        root,
        "src/workers/checkout.ts",
        `export interface StoragePort { read(path: string): string; }\n${bigBody}\nexport function readOrder(port: StoragePort, p: string) { return port.read(p); }\n`
      );

      const checkpointGreen = readArchitectureDebt(root, { changedPaths: ["src/workers/checkout.ts"] });
      expect(checkpointGreen.contractDrift?.light).toBe("green");
      expect(checkpointGreen.contractDrift?.autoExtinguishReady).toBe(true);
      expect(checkpointGreen.contractDrift?.blockers).toEqual([]);

      const verifyGreenPass = await runCli("checkpoint", ["--verify-green", "--json"], root);
      expect(verifyGreenPass.ok).toBe(true);
      expect((verifyGreenPass.data as any).light).toBe("green");
      expect((verifyGreenPass.data as any).autoExtinguishReady).toBe(true);
      expect((verifyGreenPass.data as any).blockers).toEqual([]);
      expect(inspectSingletonDaemonStatus(stateDir).pid).toBe(daemonStatusAfterCheckpoint.pid);

      // A previous green packet cannot certify a newly unreadable projection over RPC.
      const manifest = "docs/architecture/.projection-manifest.json";
      writeRepoFile(root, manifest, JSON.stringify({
        schemaVersion: "archcontext.architecture-docs-projection-manifest/v999"
      }));
      const invalidProjection = await runCli("checkpoint", ["--verify-green", "--json"], root);
      expect(invalidProjection.ok).toBe(false);
      expect(invalidProjection).toHaveProperty("error");
      rmSync(join(root, manifest));
      const afterRemoval = await runCli("checkpoint", ["--verify-green", "--json"], root);
      expect(afterRemoval.data).toMatchObject({ light: "green", autoExtinguishReady: true });
      expect(inspectSingletonDaemonStatus(stateDir).pid).toBe(daemonStatusAfterCheckpoint.pid);

      const checkGreen = await runCli("check", ["--changed", "src/workers/checkout.ts", "--json"], root);
      expect(checkGreen.ok).toBe(true);
      expect((checkGreen.data as any).status).toBe("pass");
      expect((checkGreen.data as any).exitCode).toBe(0);
      expect((checkGreen.data as any).debt.contractDrift.light).toBe("green");

      // 7. MODEL_PARSE_FAILURE blocker points to broken YAML file & line (via singleton host & in-process)
      const originalWorkerNode = execFileSync("git", ["show", "HEAD:.archcontext/model/nodes/capability.workers.yaml"], {
        cwd: root,
        encoding: "utf8"
      });
      writeRepoFile(
        root,
        ".archcontext/model/nodes/capability.workers.yaml",
        `${originalWorkerNode.split("\n").slice(0, 2).join("\n")}\n  broken: [unclosed\n`
      );
      const modelErrVerify = await runCli("checkpoint", ["--verify-green", "--json"], root);
      expect(modelErrVerify.ok).toBe(true);
      const modelErrPacket = modelErrVerify.data as unknown as ContractDriftPacketV1;
      expect(modelErrPacket.measurement).toBe("unavailable");
      expect(modelErrPacket.light).toBe("red");
      expect(modelErrPacket.autoExtinguishReady).toBe(false);
      expect(modelErrPacket.blockers[0]?.kind).toBe("model-parse-failure");
      expect(modelErrPacket.blockers[0]?.diffAttribution.file).toBe(".archcontext/model/nodes/capability.workers.yaml");
      expect(modelErrPacket.blockers[0]?.diffAttribution.addedLines).toEqual([3]);
      expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", modelErrPacket)).toEqual([]);

      // In-process fallback path (when runtimeClient override is passed) stays identical
      const inProcessVerify = await runCli("checkpoint", ["--verify-green", "--json"], root, {
        runtimeClient: {} as any
      });
      expect(inProcessVerify.ok).toBe(true);
      expect((inProcessVerify.data as any).packetDigest).toBe(modelErrPacket.packetDigest);
    } finally {
      if (prevStateDir === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevStateDir;
    }
  }, 60_000);
});
