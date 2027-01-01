import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stableYaml, type Json } from "@archcontext/contracts";
import { indexCodeFactsFixture } from "../../../code-facts/builtin-code-facts/test/real-index";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { runConstraintCheckCommand, runGeneratedModuleBuildCommand } from "../src/constraints-check";

const contract = "component.runtime.contract";
const internal = "component.runtime.internal";
const contractPath = "runtime/contract/index.ts";
const internalPath = "runtime/internal/index.ts";
const unownedPath = "shared/index.ts";
const constraintId = "constraint.consumer-runtime";
const CLI = resolve(import.meta.dir, "../../../../surfaces/cli/bin/archctx");

async function withFixture(
  options: { targetPath: string; contested?: boolean; allowedTarget?: string },
  run: (root: string) => void | Promise<void>
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "archctx-allowed-targets-"));
  try {
    function write(path: string, body: string) {
      const absolute = join(root, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, body);
    }
    initializeArchContextModel(root, "Public contract fixture");
    const nodes = [
      { id: "module.consumer", kind: "module", source: { include: ["consumer/**"] } },
      { id: "capability.runtime", kind: "capability", source: { include: ["runtime/index.ts"] } },
      { id: contract, kind: "component", parent: "capability.runtime", source: { include: [contractPath] } },
      { id: internal, kind: "component", parent: "capability.runtime", source: { include: options.contested ? [internalPath, contractPath] : [internalPath] } }
    ];
    for (const node of nodes) {
      write(`.archcontext/model/nodes/${node.id}.yaml`, stableYaml({
        id: node.id, kind: node.kind, source: node.source, ...(node.parent === undefined ? {} : { parent: node.parent }),
        schemaVersion: "archcontext.node/v2", name: node.id, status: "active", summary: "Fixture ownership."
      }));
    }
    write(`.archcontext/model/constraints/${constraintId}.yaml`, stableYaml({
      schemaVersion: "archcontext.constraint/v1", id: constraintId, name: "Public contract boundary", severity: "error",
      rationale: "The consumer may use the public contract.", scope: { nodes: ["module.consumer"] },
      rule: { type: "forbid-dependency", targets: ["capability.runtime"], allowedTargets: [options.allowedTarget ?? contract] }
    }));
    write("consumer/index.ts", `import { target } from "../${options.targetPath}";\nexport const consumer = target;\n`);
    write(options.targetPath, "export const target = 1;\n");
    write(".gitignore", ".codegraph/\n.state/\n");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: root });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "fixture");
    if (options.allowedTarget === undefined) {
      indexCodeFactsFixture(root);
    }
    await run(root);
  } finally {
    // Windows refuses to remove a state root while its auto-spawned daemon holds the lock database and log open.
    spawnSync("bun", [CLI, "daemon", "stop"], { cwd: root, env: { ...process.env, ARCHCONTEXT_STATE_DIR: join(root, ".state") }, timeout: 60_000 });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("constraints check allows imports owned by the public contract", () => {
  return withFixture({ targetPath: contractPath }, root => {
    expect(runConstraintCheckCommand(root)).toMatchObject({ ok: true, data: {
      status: "pass", coverage: "complete", importEdgeCount: 1, reasonCodes: [], violations: []
    } });
  });
}, 60_000);

test.each([
  ["sibling internal ownership", internalPath, false],
  ["contract and internal co-ownership", contractPath, true]
] as const)("constraints check reports %s as a violation", (_label, targetPath, contested) => {
  return withFixture({ targetPath, contested }, root => {
    expect(runConstraintCheckCommand(root)).toMatchObject({ ok: true, data: {
      status: "violated", coverage: "complete", reasonCodes: [],
      violations: [{ constraintId, fromPath: "consumer/index.ts", toPath: targetPath, toNode: internal }]
    } });
  });
}, 60_000);

test("constraints check marks a resolved unowned target as undetermined", () => {
  return withFixture({ targetPath: unownedPath }, root => {
    expect(runConstraintCheckCommand(root)).toMatchObject({ ok: true, data: {
      status: "undetermined", coverage: "complete", reasonCodes: ["forbid-target-unowned"],
      importEdgeCount: 1, unresolvedImports: [], violations: []
    } });
  });
}, 60_000);

test("constraints check and archctx validate reject an allowed target outside the forbidden subtree", () => {
  return withFixture({ targetPath: contractPath, allowedTarget: "module.consumer" }, async root => {
    const failure = { ok: false, error: { code: "AC_SCHEMA_INVALID", reasonCode: "constraint-model-invalid", details: { issueCount: 1 } } };
    expect(runConstraintCheckCommand(root)).toMatchObject(failure);

    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: join(root, ".state") };
    const result = spawnSync("bun", [CLI, "validate", "--json"], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject(failure);
  });
}, 60_000);

// Actual build fixture: generated bytes are absent from Git-visible index, and the ordinary
// constraint evaluator must still distinguish runtime contract ownership from internal ownership.
async function withGeneratedFixture(run: (root: string, output: string) => void, options: { internal?: boolean; duplicate?: boolean; wrongProducer?: boolean; untrackedProducer?: boolean; excludedProducer?: boolean; omitDeclaration?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "archctx-generated-module-"));
  const output = "dist/runtime.js";
  try {
    initializeArchContextModel(root, "Generated module fixture");
    const write = (path: string, body: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), body); };
    const definition = { output, producer: options.excludedProducer ? "artifacts/build.mjs" : options.wrongProducer || options.untrackedProducer ? "scripts/missing.mjs" : "scripts/build.mjs" };
    const owner = options.internal ? internal : contract;
    const nodes = [
      { id: "module.consumer", kind: "module", source: { include: ["consumer/**"] } },
      { id: "capability.runtime", kind: "capability", source: { include: ["runtime/**"] } },
      { id: contract, kind: "component", parent: "capability.runtime", source: { include: owner === contract ? [output] : [contractPath], ...(owner === contract && !options.omitDeclaration ? { generatedModules: [definition] } : {}) } },
      { id: internal, kind: "component", parent: "capability.runtime", source: { include: owner === internal ? [output] : [internalPath], ...(owner === internal || options.duplicate ? { generatedModules: [definition] } : {}) } },
      { id: "component.build", kind: "component", source: { include: ["scripts/build.mjs", "scripts/missing.mjs", "artifacts/build.mjs"] } }
    ];
    for (const node of nodes) write(`.archcontext/model/nodes/${node.id}.yaml`, stableYaml({ ...node, schemaVersion: "archcontext.node/v2", name: node.id, status: "active", summary: "Fixture ownership." } as unknown as Json));
    write(`.archcontext/model/constraints/${constraintId}.yaml`, stableYaml({ schemaVersion: "archcontext.constraint/v1", id: constraintId, name: "Generated runtime boundary", severity: "error", rationale: "Only contract owner allowed.", scope: { nodes: ["module.consumer"] }, rule: { type: "forbid-dependency", targets: ["capability.runtime"], allowedTargets: [contract] } }));
    write("consumer/index.ts", `import { target } from "../${output}";\nexport const consumer = target;\n`);
    write("scripts/build.mjs", `import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist", {recursive:true}); writeFileSync("${output}", "export const target = 1;\\n");`);
    if (options.excludedProducer) write("artifacts/build.mjs", readFileSync(join(root, "scripts/build.mjs"), "utf8"));
    write(".gitignore", "dist/\n.codegraph/\n.state/\n");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "fixture");
    if (options.untrackedProducer) write("scripts/missing.mjs", "export {};\n");
    indexCodeFactsFixture(root);
    run(root, output);
    expect(git("ls-files", "--cached", "--others", "--exclude-standard", "--", "dist")).toBe("");
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

function buildWithReceipt(root: string, output: string) {
  const before = runGeneratedModuleBuildCommand(root);
  expect(before.ok).toBe(true);
  const { sourceDigest } = before.data as { sourceDigest: string };
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root });
  const observed = runGeneratedModuleBuildCommand(root, output, sourceDigest);
  if (observed.ok) writeFileSync(join(root, `${output}.archctx-build.json`), JSON.stringify(observed.data));
  return observed;
}

function expectGeneratedUnresolved(root: string, output: string) {
  expect(runConstraintCheckCommand(root)).toMatchObject({ ok: true, data: { status: "undetermined", unresolvedImports: [{ from: "consumer/index.ts", specifier: `../${output}` }] } });
}

test("generated module receipt preserves allowed and forbidden actual output ownership", async () => {
  await withGeneratedFixture((root, output) => {
    expectGeneratedUnresolved(root, output);
    expect(buildWithReceipt(root, output).ok).toBe(true);
    expect(runConstraintCheckCommand(root)).toMatchObject({ok:true, data:{status:"pass", coverage:"complete", importEdgeCount:2, reasonCodes:[], generatedModuleObservations:[{output,producer:"scripts/build.mjs"}]}});
    writeFileSync(join(root, output), "export const target = 2;");
    expectGeneratedUnresolved(root, output);
    expect(buildWithReceipt(root, output).ok).toBe(true);
    rmSync(join(root, `${output}.archctx-build.json`));
    expectGeneratedUnresolved(root, output);
    expect(buildWithReceipt(root, output).ok).toBe(true);
    const receipt = JSON.parse(readFileSync(join(root, `${output}.archctx-build.json`), "utf8"));
    writeFileSync(join(root, `${output}.archctx-build.json`), JSON.stringify({ ...receipt, producer: "other.mjs" }));
    expectGeneratedUnresolved(root, output);
    expect(buildWithReceipt(root, output).ok).toBe(true);
    rmSync(join(root, output));
    expectGeneratedUnresolved(root, output);
    expect(buildWithReceipt(root, output).ok).toBe(true);
    if (process.platform !== "win32") {
      rmSync(join(root, output));
      symlinkSync(join(root, "scripts/build.mjs"), join(root, output));
      expectGeneratedUnresolved(root, output);
      rmSync(join(root, output));
      expect(buildWithReceipt(root, output).ok).toBe(true);
      const receiptPath = `${output}.archctx-build.json`;
      const receiptBody = readFileSync(join(root, receiptPath), "utf8");
      writeFileSync(join(root, "dist/receipt-copy.json"), receiptBody);
      rmSync(join(root, receiptPath));
      symlinkSync(join(root, "dist/receipt-copy.json"), join(root, receiptPath));
      expectGeneratedUnresolved(root, output);
      rmSync(join(root, receiptPath));
      expect(buildWithReceipt(root, output).ok).toBe(true);
    }
    const producer = join(root, "scripts/build.mjs");
    writeFileSync(producer, `${readFileSync(producer, "utf8")}\n// Producer changed; old artifact still present.\n`);
    indexCodeFactsFixture(root);
    expectGeneratedUnresolved(root, output);
    expect(buildWithReceipt(root, output).ok).toBe(true);
    writeFileSync(join(root,"consumer/index.ts"), `import { target } from "../${output}";\nexport const changedConsumer = target;\n`);
    indexCodeFactsFixture(root);
    expectGeneratedUnresolved(root, output);
  });
  await withGeneratedFixture((root, output) => {
    expect(buildWithReceipt(root, output).ok).toBe(true);
    expect(runConstraintCheckCommand(root)).toMatchObject({ ok:true, data:{ status:"violated", violations:[{ constraintId, fromPath:"consumer/index.ts", toPath:output, toNode:internal }] }});
  }, { internal: true });
}, 60_000);

test.each([{duplicate:true}, {wrongProducer:true}, {untrackedProducer:true}, {omitDeclaration:true}])("invalid or absent generated declaration cannot resolve %j", options => withGeneratedFixture((root, output) => {
  expect(buildWithReceipt(root, output).ok).toBe(false);
  expectGeneratedUnresolved(root, output);
}, options), 60_000);

// Exercise the actual public CLI argument and envelope boundary, not a fabricated receipt.
test("constraints generated-build CLI captures before building and observes output without running the builder", () => withGeneratedFixture((root, output) => {
  const run = (...args: string[]) => spawnSync("bun", [CLI, "constraints", "generated-build", ...args, "--json"], { cwd: root, encoding: "utf8", timeout: 60_000 });
  const capture = run();
  expect(capture.status, capture.stderr).toBe(0);
  const { sourceDigest } = JSON.parse(capture.stdout).data;
  expect(existsSync(join(root, output))).toBe(false);
  expect(run("--output", output, "--source-digest", sourceDigest).status).toBe(1);
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root });
  const observation = run("--output", output, "--source-digest", sourceDigest);
  expect(observation.status, observation.stdout + observation.stderr).toBe(0);
  const receipt = JSON.parse(observation.stdout).data;
  expect(receipt).toMatchObject({output, producer:"scripts/build.mjs", sourceDigest});
  expect(existsSync(join(root, `${output}.archctx-build.json`))).toBe(false);
  writeFileSync(join(root, `${output}.archctx-build.json`), JSON.stringify(receipt));
  expect(runConstraintCheckCommand(root)).toMatchObject({ok:true,data:{status:"pass"}});
}), 60_000);

// A tracked, unambiguously owned producer in an intentionally digest-excluded directory must
// never acquire generated resolution even if a receipt carries the current digest and real bytes.
test("generated module rejects a producer absent from the authoritative source digest", () => withGeneratedFixture((root, output) => {
  const before = runGeneratedModuleBuildCommand(root);
  expect(before.ok).toBe(true);
  const { sourceDigest } = before.data as { sourceDigest: string };
  const producer = "artifacts/build.mjs";
  execFileSync(process.execPath, [producer], { cwd: root });
  expect(runGeneratedModuleBuildCommand(root, output, sourceDigest).ok).toBe(false);
  const outputDigest = `sha256:${createHash("sha256").update(readFileSync(join(root, output))).digest("hex")}`;
  writeFileSync(join(root, `${output}.archctx-build.json`), JSON.stringify({ schemaVersion: "archcontext.generated-module-build/v1", output, producer, sourceDigest, outputDigest }));
  expectGeneratedUnresolved(root, output);
  writeFileSync(join(root, producer), `${readFileSync(join(root, producer), "utf8")}\n// Changed excluded producer.\n`);
  expect(runGeneratedModuleBuildCommand(root)).toMatchObject({ ok: true, data: { sourceDigest } });
  indexCodeFactsFixture(root);
  expectGeneratedUnresolved(root, output);
}, { excludedProducer: true }), 60_000);
