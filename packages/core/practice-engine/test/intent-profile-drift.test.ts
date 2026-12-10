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
  type Json
} from "@archcontext/contracts";
import {
  IntentCatalogLoadError,
  compileIntentProfiles,
  loadBuiltinIntentProfiles
} from "@archcontext/core/practice-catalog";
import { compileTaskContext } from "@archcontext/core/context-compiler";
import { evaluateContractDrift, parseUnifiedDiffHunks } from "../src/index";
import { publishedSchemaIssues, publishedSchemaResolver } from "../../../contracts/test/published-schemas";
import { preloadCodeFactsGrammars } from "../../../local-runtime/code-facts-extractor/src/index";
import { YamlModelStore, initializeArchContextModel } from "../../../local-runtime/model-store-yaml/src/index";
import { readArchitectureDebt, readIncrementalContractDrift } from "../../../local-runtime/runtime-daemon/src/architecture-debt";
import { runCli, runCliProcessEntry } from "../../../surfaces/cli/src/cli-entry";

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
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
      layers: ["surfaces", "application", "core"]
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
    intent: {
      profiles,
      ...extraManifest
    }
  });
  writeRepoFile(root, ".archcontext/manifest.yaml", manifestYaml);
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
        entrypoints: [{ id: "entrypoint.core", path: "src/core/index.ts", symbols: [{ name: "pureAdd", sinks: [{ id: "sink.core", path: "src/core/index.ts", symbol: "pureAdd" }] }] }]
      }
    })
  );
  writeRepoFile(
    root,
    ".archcontext/model/nodes/capability.surfaces.yaml",
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.surfaces",
      kind: "capability",
      name: "Surfaces",
      status: "active",
      layer: "surfaces",
      summary: "API surfaces.",
      source: {
        include: ["src/api/**"],
        entrypoints: [{ id: "entrypoint.surfaces", path: "src/api/index.ts", symbols: [{ name: "health", sinks: [{ id: "sink.surfaces", path: "src/api/index.ts", symbol: "health" }] }] }]
      }
    })
  );
  writeRepoFile(
    root,
    ".archcontext/model/nodes/capability.billing.yaml",
    stableYaml({
      schemaVersion: "archcontext.node/v2",
      id: "capability.billing",
      kind: "capability",
      name: "Billing",
      status: "active",
      layer: "application",
      summary: "Billing capability.",
      source: {
        include: ["src/billing/**"],
        entrypoints: [{ id: "entrypoint.billing", path: "src/billing/index.ts", symbols: [{ name: "charge", sinks: [{ id: "sink.billing", path: "src/billing/index.ts", symbol: "charge" }] }] }]
      }
    })
  );

  writeRepoFile(root, "src/core/index.ts", "export function pureAdd(a: number, b: number): number { return a + b; }\n");
  writeRepoFile(root, "src/api/index.ts", "export function health(): string { return 'ok'; }\n");
  writeRepoFile(root, "src/billing/index.ts", "export function charge(): number { return 1; }\n");
  writeRepoFile(root, "src/billing/internal.ts", "export function secretTax(): number { return 2; }\n");

  git(root, "add", "-A");
  git(root, "commit", "-qm", "baseline clean architecture");
  return root;
}

describe("IntentProfile compiler and ContractDriftPacketV1 engine", () => {
  beforeAll(async () => {
    await preloadCodeFactsGrammars(["typescript", "javascript"]);
  });

  test("loads and validates all 4 built-in IntentProfile YAML assets", () => {
    const resolveSchema = publishedSchemaResolver();
    const builtin = loadBuiltinIntentProfiles();
    expect(builtin.map((profile) => profile.id)).toEqual([
      "archctx.intent.api-contract-first",
      "archctx.intent.no-implicit-cross-capability",
      "archctx.intent.pure-core-isolation",
      "archctx.intent.strict-domain-boundary"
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

  test("compiles manifest.yaml#intent + .archcontext/intents/*.yaml and fails closed on unknown or unsafe overrides", () => {
    const root = setupIntentRepoFixture([
      "archctx.intent.pure-core-isolation",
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
          layers: ["core"],
          pathGlobs: ["src/core/**"]
        },
        invariants: [
          {
            id: "inv.custom-worker.no-sqlite",
            kind: "forbid_io_in_pure_core",
            severity: "error",
            title: "Forbid sqlite in core",
            description: "Core cannot import node:sqlite.",
            parameters: {
              corePathGlobs: ["src/core/**"],
              forbiddenSpecifiers: ["node:sqlite"]
            }
          }
        ],
        remediationTemplates: {
          agent: {
            directive: "Delegate persistence to repository port.",
            verificationCommand: "archctx checkpoint --changed-path <file> --json"
          },
          human: {
            summary: "Worker/core imported sqlite directly.",
            rationale: "Keep persistence behind store ports.",
            tradeOff: "Requires injecting store adapter."
          }
        }
      })
    );

    const compiled = compileIntentProfiles(root);
    expect(compiled.configured).toBe(true);
    expect(compiled.activeProfiles.map((p) => p.id)).toEqual([
      "archctx.intent.pure-core-isolation",
      "repo.intent.custom-worker"
    ]);
    expect(compiled.forbiddenImports.some((rule) => rule.specifiers.includes("node:sqlite"))).toBe(true);
    expect(compiled.prepareGuidanceBullets.length).toBeGreaterThanOrEqual(2);

    // Unknown profile ID fails closed
    const unknownRoot = setupIntentRepoFixture(["archctx.intent.does-not-exist"]);
    expect(() => compileIntentProfiles(unknownRoot)).toThrow(IntentCatalogLoadError);
    try {
      compileIntentProfiles(unknownRoot);
    } catch (error) {
      expect((error as IntentCatalogLoadError).reasonCode).toBe("intent-profile-unknown");
    }

    // Attempting to relax a protected pure-core invariant fails closed
    const relaxRoot = setupIntentRepoFixture(["archctx.intent.pure-core-isolation"], {
      overrides: {
        "archctx.intent.pure-core-isolation": {
          invariants: {
            "inv.pure-core-isolation.forbid-io": {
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

    // Forbidden execution key fails closed
    const execRoot = setupIntentRepoFixture(["archctx.intent.pure-core-isolation"]);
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
          agent: { directive: "x", verificationCommand: "archctx check --json" },
          human: { summary: "x", rationale: "x", tradeOff: "x" }
        }
      })
    );
    expect(() => compileIntentProfiles(execRoot)).toThrow(IntentCatalogLoadError);

    if (process.platform !== "win32") {
      const symRoot = setupIntentRepoFixture(["archctx.intent.pure-core-isolation"]);
      const outside = makeTempDir("archctx-intent-outside-");
      writeRepoFile(outside, "ext.yaml", "{}");
      mkdirSync(join(symRoot, ".archcontext/intents"), { recursive: true });
      symlinkSync(join(outside, "ext.yaml"), join(symRoot, ".archcontext/intents/link.yaml"));
      expect(() => compileIntentProfiles(symRoot)).toThrow(IntentCatalogLoadError);
    }
  });

  test("parseUnifiedDiffHunks strips raw code and evaluateContractDrift catches all 5 invariant kinds cleanly", () => {
    const diff = [
      "diff --git a/src/core/index.ts b/src/core/index.ts",
      "index 1111111..2222222 100644",
      "--- a/src/core/index.ts",
      "+++ b/src/core/index.ts",
      "@@ -1,2 +1,5 @@ export function secretRawSignature(token = 'AKIA')",
      "+import { readFileSync } from 'node:fs';",
      "+import { health } from '../api/index';",
      "+import { secretTax } from '../billing/internal';",
      " export function pureAdd(a: number, b: number): number { return a + b; }"
    ].join("\n");

    const parsed = parseUnifiedDiffHunks(diff);
    expect(parsed).toEqual([
      {
        path: "src/core/index.ts",
        hunks: [
          {
            hunkHeader: "@@ -1,2 +1,5 @@",
            oldStart: 1,
            oldCount: 2,
            newStart: 1,
            newCount: 5,
            addedLines: [1, 2, 3],
            removedLines: []
          }
        ]
      }
    ]);
    // Raw code from the hunk signature line must never survive parsing.
    expect(JSON.stringify(parsed)).not.toContain("AKIA");
    expect(JSON.stringify(parsed)).not.toContain("readFileSync");

    const root = setupIntentRepoFixture([
      "archctx.intent.pure-core-isolation",
      "archctx.intent.strict-domain-boundary",
      "archctx.intent.api-contract-first",
      "archctx.intent.no-implicit-cross-capability"
    ]);
    const compiled = compileIntentProfiles(root);
    const packet = evaluateContractDrift({
      compiledIntents: compiled,
      model: {
        layers: ["surfaces", "application", "core"],
        nodes: [
          {
            schemaVersion: "archcontext.node/v2",
            id: "capability.core",
            kind: "capability",
            name: "Core",
            status: "active",
            layer: "core",
            summary: "Core",
            source: { include: ["src/core/**"], entrypoints: [{ id: "e.core", path: "src/core/index.ts", symbols: [] }] }
          },
          {
            schemaVersion: "archcontext.node/v2",
            id: "capability.surfaces",
            kind: "capability",
            name: "Surfaces",
            status: "active",
            layer: "surfaces",
            summary: "Surfaces",
            source: { include: ["src/api/**"], entrypoints: [{ id: "e.surf", path: "src/api/index.ts", symbols: [] }] }
          },
          {
            schemaVersion: "archcontext.node/v2",
            id: "capability.billing",
            kind: "capability",
            name: "Billing",
            status: "active",
            layer: "application",
            summary: "Billing",
            source: { include: ["src/billing/**"], entrypoints: [{ id: "e.bill", path: "src/billing/index.ts", symbols: [] }] }
          }
        ],
        relations: [],
        flows: []
      },
      scope: {
        kind: "diff",
        paths: ["src/core/index.ts", "src/api/index.ts"],
        baseRef: "HEAD",
        comparisonMode: "head-to-worktree"
      },
      allVisiblePaths: ["src/core/index.ts", "src/api/index.ts", "src/billing/index.ts", "src/billing/internal.ts"],
      changedFiles: [
        {
          path: "src/core/index.ts",
          exists: true,
          hunks: parsed[0]!.hunks,
          imports: [
            { specifier: "node:fs", line: 1, importedName: "readFileSync", localName: "readFileSync" },
            { specifier: "../api/index", line: 2, importedName: "health", localName: "health" },
            { specifier: "../billing/internal", line: 3, importedName: "secretTax", localName: "secretTax" }
          ],
          declarations: [{ name: "pureAdd", qualifiedName: "pureAdd", kind: "function", startLine: 4, endLine: 4, isExported: true }]
        },
        {
          path: "src/api/index.ts",
          exists: true,
          hunks: [
            { hunkHeader: "@@ -1,1 +1,2 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 2, addedLines: [2], removedLines: [] }
          ],
          imports: [],
          declarations: [{ name: "v2Endpoint", qualifiedName: "v2Endpoint", kind: "function", startLine: 2, endLine: 2, isExported: true }]
        }
      ]
    });

    expect(contractDriftPacketIssues(packet)).toEqual([]);
    expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", packet)).toEqual([]);
    expect(packet.verdict).toBe("drift_detected");
    expect(packet.light).toBe("red");
    const kinds = new Set(packet.items.map((item) => item.invariantKind));
    expect(kinds).toEqual(
      new Set([
        "forbid_io_in_pure_core",
        "layer_direction",
        "forbid_cross_capability_internal_import",
        "require_explicit_entrypoint",
        "require_contract_schema_update"
      ])
    );
    for (const item of packet.items) {
      expect(item.forAgent.directive.length).toBeGreaterThan(0);
      expect(item.forHuman.summary.length).toBeGreaterThan(0);
      expect(item.visualLens.diagram).toContain("flowchart LR");
    }
    const serialized = JSON.stringify(packet);
    expect(serialized).not.toContain("diff --git");
    expect(serialized).not.toContain("--- a/");
    expect(serialized).not.toContain("+++ b/");
  });

  test("red -> repair -> green lifecycle across checkpoint, debt (--changed/--base), check, context, prepare, and <50ms warm latency", async () => {
    const root = setupIntentRepoFixture([
      "archctx.intent.pure-core-isolation",
      "archctx.intent.strict-domain-boundary"
    ]);
    // 1,000-line TS file inside core for realistic incremental benchmark
    const bigBody = Array.from({ length: 1000 }, (_, i) => `export function helper_${i}(x: number): number { return x + ${i}; }`).join("\n");
    writeRepoFile(root, "src/core/service.ts", `${bigBody}\n`);
    git(root, "add", "src/core/service.ts");
    git(root, "commit", "-qm", "add 1000-line core service");
    const baseSha = git(root, "rev-parse", "HEAD");

    // RED: introduce forbidden node:fs import at line 1 of the 1,000-line file
    writeRepoFile(root, "src/core/service.ts", `import { readFileSync } from "node:fs";\n${bigBody}\nexport function readIt(p: string) { return readFileSync(p, "utf8"); }\n`);

    // Warm up JIT + blob cache, then measure warm incremental latency (< 50 ms)
    expect(readIncrementalContractDrift(root, { changedPaths: ["src/core/service.ts"] })).toBeDefined();
    expect(readIncrementalContractDrift(root, { changedPaths: ["src/core/service.ts"] })).toBeDefined();

    const start = performance.now();
    const warmDrift = readIncrementalContractDrift(root, { changedPaths: ["src/core/service.ts"] })!;
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);

    expect(warmDrift.verdict).toBe("drift_detected");
    expect(warmDrift.light).toBe("red");
    expect(warmDrift.summary.blocking).toBe(1);
    expect(warmDrift.items[0]).toMatchObject({
      profileId: "archctx.intent.pure-core-isolation",
      invariantKind: "forbid_io_in_pure_core",
      blocking: true,
      location: {
        file: "src/core/service.ts",
        lineStart: 1,
        lineEnd: 1
      },
      diffSlice: {
        offendingSpecifiers: ["node:fs"],
        offendingSymbols: ["readFileSync"]
      }
    });
    expect(publishedSchemaIssues("runtime/contract-drift-packet.schema.json", warmDrift)).toEqual([]);

    const stateDir = makeTempDir("archctx-intent-drift-state-");
    const prevStateDir = process.env.ARCHCONTEXT_STATE_DIR;
    process.env.ARCHCONTEXT_STATE_DIR = stateDir;
    try {
      // 1. archctx checkpoint --changed-path src/core/service.ts --json
      const checkpointRed = await runCli("checkpoint", ["--changed-path", "src/core/service.ts", "--json"], root);
      expect(checkpointRed.ok, JSON.stringify(checkpointRed)).toBe(true);
      const checkpointReport = checkpointRed.data as unknown as ArchitectureDebtReportV1;
      expect(publishedSchemaIssues("runtime/architecture-debt.schema.json", checkpointReport)).toEqual([]);
      expect(checkpointReport.contractDrift?.light).toBe("red");
      expect(checkpointReport.contractDrift?.summary.blocking).toBe(1);

      // 2. archctx debt --changed src/core/service.ts --json & --base <sha> --json
      const debtChangedRed = await runCli("debt", ["--changed", "src/core/service.ts", "--json"], root);
      expect(debtChangedRed.ok).toBe(true);
      expect(debtChangedRed.data).toEqual(checkpointRed.data);

      const debtBaseRed = await runCli("debt", ["--base", baseSha, "--json"], root);
      expect(debtBaseRed.ok, JSON.stringify(debtBaseRed)).toBe(true);
      const debtDelta = debtBaseRed.data as unknown as ArchitectureDebtDeltaReportV1;
      expect(publishedSchemaIssues("runtime/architecture-debt-delta.schema.json", debtDelta)).toEqual([]);
      expect(debtDelta.contractDrift?.light).toBe("red");
      expect(debtDelta.head.debt.contractDrift?.summary.blocking).toBe(1);

      // 3. archctx check --changed src/core/service.ts --json & check --base <sha> --json return exitCode=2 & status="findings"
      const checkRed = await runCli("check", ["--changed", "src/core/service.ts", "--json"], root);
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

      // 4. archctx context --path src/core/service.ts --json includes intentProfiles + contractDrift
      const ctxPath = await runCli("context", ["--path", "src/core/service.ts", "--json"], root);
      expect(ctxPath.ok).toBe(true);
      expect((ctxPath.data as any).intentProfiles.map((p: any) => p.id)).toEqual([
        "archctx.intent.pure-core-isolation",
        "archctx.intent.strict-domain-boundary"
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
            symbols: [{ id: "sym.core", name: "pureAdd", kind: "function", path: "src/core/index.ts" }],
            edges: [],
            evidence: [],
            digest: digestJson({ task, symbols: ["sym.core"] })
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
        task: "Refactor core service safely",
        codeFacts: stubCodeFacts,
        modelStore,
        budget: { maxBytes: 12_288, maxItems: 12 }
      });
      expect(compiledTask.recommendedTargetState.activeIntentProfiles).toEqual([
        "archctx.intent.pure-core-isolation",
        "archctx.intent.strict-domain-boundary"
      ]);
      expect(compiledTask.constraints.some((bullet) => bullet.includes("archctx.intent.pure-core-isolation"))).toBe(true);
      expect(compiledTask.extensions.byteLength).toBeLessThanOrEqual(12_288);
      expect(compiledTask.extensions.budgetExceeded).toBe(false);
      expect(publishedSchemaIssues("runtime/task-context.schema.json", compiledTask)).toEqual([]);

      const prepared = await runCli("prepare", ["--task", "Refactor core service safely", "--json"], root, {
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
        "archctx.intent.pure-core-isolation",
        "archctx.intent.strict-domain-boundary"
      ]);
    } finally {
      if (prevStateDir === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevStateDir;
    }

    // 6. Verify process entry sets exitCode = 2 on red checkpoint
    const prevExit = process.exitCode;
    const stdoutWrites: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: string) => {
      stdoutWrites.push(String(chunk));
      return true;
    };
    try {
      process.exitCode = 0;
      await runCliProcessEntry(["bun", "archctx", "checkpoint", "--changed-path", "src/core/service.ts", "--json"], root, {
        node: process.versions.node,
        bun: process.versions.bun
      });
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = prevExit ?? 0;
      (process.stdout as any).write = origWrite;
    }

    // GREEN: Agent removes node:fs import and injects a pure StoragePort interface
    writeRepoFile(
      root,
      "src/core/service.ts",
      `export interface StoragePort { read(path: string): string; }\n${bigBody}\nexport function readIt(port: StoragePort, p: string) { return port.read(p); }\n`
    );

    const checkpointGreen = readArchitectureDebt(root, { changedPaths: ["src/core/service.ts"] });
    expect(checkpointGreen.contractDrift?.verdict).toBe("clean");
    expect(checkpointGreen.contractDrift?.light).toBe("green");
    expect(checkpointGreen.contractDrift?.summary.blocking).toBe(0);
    expect(checkpointGreen.contractDrift?.items).toEqual([]);

    const checkGreen = await runCli("check", ["--changed", "src/core/service.ts", "--json"], root);
    expect(checkGreen.ok).toBe(true);
    expect((checkGreen.data as any).status).toBe("pass");
    expect((checkGreen.data as any).exitCode).toBe(0);
    expect((checkGreen.data as any).debt.contractDrift.light).toBe("green");
  }, 60_000);
});
