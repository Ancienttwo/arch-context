#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Keep the Node bundle under local-runtime/node_modules/.cache so Node resolves external runtime packages.
const cacheRoot = join(repoRoot, "packages", "local-runtime", "node_modules", ".cache");
mkdirSync(cacheRoot, { recursive: true });
const buildRoot = mkdtempSync(join(cacheRoot, "archctx-builtin-selector-node-"));
const fixtureRoot = mkdtempSync(join(tmpdir(), "archctx-builtin-selector-node-"));
const stateRoot = mkdtempSync(join(tmpdir(), "archctx-builtin-selector-state-"));
const previousStateDir = process.env.ARCHCONTEXT_STATE_DIR;
process.env.ARCHCONTEXT_STATE_DIR = stateRoot;

try {
  const initialized = spawnSync("git", ["init", "-q"], { cwd: fixtureRoot, encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  mkdirSync(join(fixtureRoot, "src"), { recursive: true });
  writeFileSync(join(fixtureRoot, "src", "render.ts"), [
    "export function renderBlock(): string {",
    "  return \"block\";",
    "}",
    ""
  ].join("\n"));
  writeFileSync(join(fixtureRoot, "src", "main.ts"), [
    "import { renderBlock } from \"./render\";",
    "",
    "export function renderMain(): string {",
    "  return renderBlock();",
    "}",
    ""
  ].join("\n"));
  // #300: a repository function that shares a Node built-in name, a file that calls the built-in,
  // a file that calls the repository function through an import, value wiring, and a duplicate.
  writeFileSync(join(fixtureRoot, "src", "util.ts"), [
    "export function resolve(value: string): string {",
    "  return value;",
    "}",
    "",
    "export function existsSync(path: string): boolean {",
    "  return path.length > 0;",
    "}",
    ""
  ].join("\n"));
  writeFileSync(join(fixtureRoot, "src", "builtin.ts"), [
    "import { resolve } from \"node:path\";",
    "import { existsSync } from \"node:fs\";",
    "",
    "export function usesBuiltins(): boolean {",
    "  return existsSync(resolve(\"a\"));",
    "}",
    ""
  ].join("\n"));
  writeFileSync(join(fixtureRoot, "src", "imported.ts"), [
    "import { existsSync } from \"./util\";",
    "",
    "export function usesUtil(): boolean {",
    "  return existsSync(\"a\");",
    "}",
    ""
  ].join("\n"));
  writeFileSync(join(fixtureRoot, "src", "wiring.ts"), [
    "import { renderBlock } from \"./render\";",
    "",
    "function run(step: () => string): string {",
    "  return step();",
    "}",
    "",
    "export function wireRender(): string {",
    "  return run(renderBlock);",
    "}",
    "",
    "export const helper = (): string => renderBlock();",
    "",
    "export function outer(): string {",
    "  function helper(): string {",
    "    return renderBlock();",
    "  }",
    "  return helper();",
    "}",
    ""
  ].join("\n"));

  const gitAdd = spawnSync("git", ["add", "-A"], { cwd: fixtureRoot, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const gitCommit = spawnSync("git", ["-c", "user.name=Node Integration", "-c", "user.email=node@example.test", "commit", "-qm", "fixture"], {
    cwd: fixtureRoot,
    encoding: "utf8"
  });
  assert.equal(gitCommit.status, 0, gitCommit.stderr);

  const bundle = async (entry, name) => {
    const bundlePath = join(buildRoot, name);
    const built = spawnSync("bun", [
      "build",
      entry,
      "--target=node",
      "--format=esm",
      "--external=@vscode/tree-sitter-wasm",
      "--external=@node-rs/jieba",
      "--external=@node-rs/jieba/dict.js",
      "--external=koffi",
      "--outfile",
      bundlePath
    ], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
    assert.equal(built.status, 0, built.stderr || built.stdout || `failed to bundle ${entry}`);
    assert.equal(readFileSync(bundlePath, "utf8").includes(repoRoot), false, "Node adapter bundle must not embed the build root");
    const imported = await import(pathToFileURL(bundlePath).href);
    return imported.default ?? imported;
  };

  const adapter = await bundle("packages/local-runtime/code-facts/builtin-code-facts/src/index.ts", "builtin-code-facts.mjs");
  const storeModule = await bundle("packages/local-runtime/code-facts/code-facts-store/src/index.ts", "code-facts-store.mjs");

  const seedResult = await adapter.runBuiltinIndexSeed(fixtureRoot);
  assert.equal(seedResult.schemaVersion, "archcontext.index-seed/v1");
  assert.equal(existsSync(join(fixtureRoot, ".codegraph")), false, "built-in engine must never create .codegraph in worktree");
  assert.equal(adapter.builtinCodeFactsStorePresent(fixtureRoot), true);

  const model = {
    nodes: [{
      id: "capability.real",
      kind: "capability",
      name: "Real",
      source: {
        entrypoints: [{
          id: "entrypoint.real.render",
          path: "src/main.ts",
          symbols: [{
            name: "renderMain",
            sinks: [{ id: "sink.real.render-block", path: "src/render.ts", symbol: "renderBlock" }]
          }]
        }]
      }
    }],
    relations: []
  };
  assert.deepEqual(adapter.loadBuiltinCapabilityProjectionInputs(fixtureRoot, model), {
    importGraphs: [],
    selectorEvidence: [{
      nodeId: "capability.real",
      entrypointId: "entrypoint.real.render",
      sourcePath: "src/main.ts",
      sourceSymbol: "renderMain",
      sinkId: "sink.real.render-block",
      sinkPath: "src/render.ts",
      sinkSymbol: "renderBlock",
      matched: true,
      ambiguous: false,
      truncated: false,
      callSites: [{ path: "src/main.ts", line: 4 }]
    }]
  });

  const selector = (sourcePath, sourceSymbol, sinkId, sinkPath, sinkSymbol) => ({
    id: `entrypoint.proof.${sinkId}`,
    path: sourcePath,
    symbols: [{ name: sourceSymbol, sinks: [{ id: `sink.proof.${sinkId}`, path: sinkPath, symbol: sinkSymbol }] }]
  });
  const proofModel = {
    nodes: [{
      id: "capability.proof",
      kind: "capability",
      name: "Proof",
      source: {
        entrypoints: [
          selector("src/builtin.ts", "usesBuiltins", "false-resolve", "src/util.ts", "resolve"),
          selector("src/builtin.ts", "usesBuiltins", "false-exists", "src/util.ts", "existsSync"),
          selector("src/imported.ts", "usesUtil", "imported-exists", "src/util.ts", "existsSync"),
          selector("src/wiring.ts", "wireRender", "by-value", "src/render.ts", "renderBlock"),
          selector("src/wiring.ts", "helper", "duplicate", "src/render.ts", "renderBlock")
        ]
      }
    }],
    relations: []
  };
  const proof = Object.fromEntries(adapter.loadBuiltinCapabilityProjectionInputs(fixtureRoot, proofModel).selectorEvidence
    .map((entry) => [entry.sinkId.slice("sink.proof.".length), entry]));
  for (const name of ["false-resolve", "false-exists"]) {
    assert.equal(proof[name].matched, false, name);
    assert.deepEqual(proof[name].callSites, [], name);
    assert.equal(proof[name].rejectedBuiltinCallSites, undefined, name);
  }
  assert.equal(proof["imported-exists"].matched, true);
  assert.deepEqual(proof["imported-exists"].callSites, [{ path: "src/imported.ts", line: 4 }]);
  assert.equal(proof["imported-exists"].rejectedBuiltinCallSites, undefined);
  assert.equal(proof["by-value"].matched, false);
  assert.deepEqual(proof["by-value"].referenceSites, [{ path: "src/wiring.ts", line: 8 }]);
  assert.equal(proof.duplicate.ambiguous, true);
  assert.equal(proof.duplicate.matched, false);

  const gitIndex = join(fixtureRoot, ".git", "index");
  const database = storeModule.defaultCodeFactsStorePath(fixtureRoot);
  const digestOf = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const beforeRead = { gitIndex: statSync(gitIndex).mtimeMs, database: digestOf(database) };
  const spy = process.platform === "win32" ? undefined : gitSpy();
  let gitCommands = [];
  let readyFacts;
  try {
    readyFacts = adapter.inspectBuiltinRepositoryCodeFacts(fixtureRoot);
    adapter.assertBuiltinRepositoryCodeFactsReady(fixtureRoot);
    gitCommands = spy?.commands() ?? [];
  } finally { spy?.restore(); }
  assert.equal(readyFacts.state, "ready", JSON.stringify(readyFacts));
  assert.deepEqual(readyFacts.pendingChanges, { added: 0, modified: 0, removed: 0 });
  if (spy) {
    assert.ok(gitCommands.some(command => command.includes("ls-files")), "the git spy must see ls-files enumeration");
    assert.deepEqual(gitCommands.filter(command => /\b(status|diff)\b/.test(command)), [], "a read runs no git status or diff");
  }
  assert.deepEqual({ gitIndex: statSync(gitIndex).mtimeMs, database: digestOf(database) }, beforeRead, "a read changes neither .git/index nor the database");

  const sources = { edited: join(fixtureRoot, "src", "util.ts"), removed: join(fixtureRoot, "src", "imported.ts"), added: join(fixtureRoot, "src", "added.ts") };
  const originals = { edited: readFileSync(sources.edited), removed: readFileSync(sources.removed) };
  try {
    writeFileSync(sources.edited, "export function resolve(value: string): string { return value + value; }\n");
    unlinkSync(sources.removed);
    writeFileSync(sources.added, "export const added = true;\n");
    const pending = adapter.inspectBuiltinRepositoryCodeFacts(fixtureRoot);
    assert.equal(pending.state, "not-ready");
    assert.deepEqual(pending.issues.map(issue => issue.code), ["pending-source-changes"]);
    // Compatibility tier passes when store schema is valid even if worktree has pending unindexed edits.
    adapter.assertBuiltinRepositoryCodeFactsReady(fixtureRoot, { tier: "compatibility" });
  } finally {
    writeFileSync(sources.edited, originals.edited);
    writeFileSync(sources.removed, originals.removed);
    rmSync(sources.added, { force: true });
  }
  assert.equal(adapter.inspectBuiltinRepositoryCodeFacts(fixtureRoot).state, "ready");

  const beforeStaleDigest = digestOf(database);
  writeFileSync(join(fixtureRoot, "src/render.ts"), 'export function renderBlock() { return "changed"; }\n');
  const staleReadiness = adapter.inspectBuiltinRepositoryCodeFactsReadiness(fixtureRoot, { tier: "freshness" });
  assert.equal(staleReadiness.facts.state, "not-ready");
  assert.equal(adapter.codeFactsReadFailure(staleReadiness).reasonCode, "code-facts-read-not-ready");
  assert.equal(digestOf(database), beforeStaleDigest, "a stale read refuses without mutating code-facts.sqlite");

  console.log(JSON.stringify({
    schemaVersion: "archcontext.codegraph-selector-node-integration/v1",
    status: "verified",
    nodeVersion: process.version,
    provider: "builtin",
    codeFactsVersion: adapter.BUILTIN_CODE_FACTS_VERSION,
    readyIndexReads: "node-sqlite-readonly-preserved; stale-refused",
    readSession: "zero-worktree-files; pending-counted; gate-compatibility-only; no-git-status",
    callSite: { path: "src/main.ts", line: 4 }
  }));
} finally {
  if (previousStateDir === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
  else process.env.ARCHCONTEXT_STATE_DIR = previousStateDir;
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
  rmSync(buildRoot, { recursive: true, force: true });
}

function gitSpy() {
  const dir = mkdtempSync(join(tmpdir(), "archctx-git-spy-"));
  const log = join(dir, "git.log");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(log, "");
  writeFileSync(join(dir, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previous ?? ""}`;
  return {
    commands: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => line.replace(/^-C \S+ /, "")),
    restore: () => {
      process.env.PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
