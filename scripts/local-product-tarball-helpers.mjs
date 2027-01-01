import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageNativeKernelArtifact } from "./native-kernel-stage.mjs";

export const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
export const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
export const localRuntimeManifest = JSON.parse(readFileSync(join(root, "packages/local-runtime/package.json"), "utf8"));
export const releasePackageName = "archctx";
export const releaseHomeUrl = "https://github.com/Ancienttwo/arch-context";
export const releaseAssetFiles = [
  "assets/catalog.yaml",
  "assets/practices/s6-expanded.yaml",
  "assets/profiles/s6.yaml",
  "assets/sources/core.yaml",
  "assets/sources/s6.yaml"
];
export const releaseSchemaFiles = [
  "schemas/repo/practices/practice.schema.json",
  "schemas/repo/practices/practice-source.schema.json",
  "schemas/repo/practices/practice-profile.schema.json",
  "schemas/runtime/practice-catalog-manifest.schema.json",
  "schemas/runtime/practice-match.schema.json",
  "schemas/runtime/practice-guidance.schema.json",
  "schemas/runtime/practice-checkpoint.schema.json"
];

export function createSmokeHarness(timeoutMs) {
  const cleanupRoots = [];
  const mkdtempTracked = (prefix) => {
    const path = mkdtempSync(join(tmpdir(), prefix));
    cleanupRoots.push(path);
    return path;
  };
  const cleanupAll = () => {
    for (const path of cleanupRoots.reverse()) rmSync(path, { recursive: true, force: true });
  };
  const nodeOnlyRuntimeEnv = (stateRoot, home) => {
    const runtimeBinDir = mkdtempTracked("archctx-node-only-bin-");
    const runtimeNode = join(runtimeBinDir, process.platform === "win32" ? "node.cmd" : "node");
    writeFileSync(runtimeNode, process.platform === "win32"
      ? `@echo off\r\n${JSON.stringify(process.execPath)} %*\r\n`
      : `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, "utf8");
    if (process.platform !== "win32") chmodSync(runtimeNode, 0o755);

    const gitExeName = process.platform === "win32" ? "git.exe" : "git";
    const gitHostDir = String(process.env.PATH ?? "")
      .split(delimiter)
      .find((entry) => entry && existsSync(join(entry, gitExeName)));
    if (gitHostDir) {
      const runtimeGit = join(runtimeBinDir, process.platform === "win32" ? "git.cmd" : "git");
      const gitFullPath = join(gitHostDir, gitExeName);
      writeFileSync(runtimeGit, process.platform === "win32"
        ? `@echo off\r\n${JSON.stringify(gitFullPath)} %*\r\n`
        : `#!/bin/sh\nexec ${JSON.stringify(gitFullPath)} "$@"\n`, "utf8");
      if (process.platform !== "win32") chmodSync(runtimeGit, 0o755);
    }

    const basePathEntries = process.platform === "win32"
      ? [runtimeBinDir, join(process.env.SystemRoot ?? "C:\\Windows", "System32")]
      : [runtimeBinDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    return {
      ...process.env,
      DO_NOT_TRACK: "1",
      HOME: home,
      USERPROFILE: home,
      ARCHCONTEXT_STATE_DIR: stateRoot,
      PATH: basePathEntries.join(delimiter)
    };
  };
  const createGitFixture = () => {
    const workspace = mkdtempTracked("archctx-local-product-repo-");
    const repo = join(workspace, "fixture");
    cpSync(join(root, "packages/surfaces/cli/test/fixtures/single-repo-basic"), repo, { recursive: true });
    runSync("git", ["init"], { cwd: repo, env: process.env });
    runSync("git", ["config", "core.autocrlf", "false"], { cwd: repo, env: process.env });
    runSync("git", ["config", "core.quotepath", "false"], { cwd: repo, env: process.env });
    runSync("git", ["add", "."], { cwd: repo, env: process.env });
    runSync("git", [
      "-c", "user.name=ArchContext Test",
      "-c", "user.email=archcontext@example.test",
      "commit", "-m", "fixture"
    ], { cwd: repo, env: process.env });
    return repo;
  };
  const createMultiLangParityFixture = () => {
    const workspace = mkdtempTracked("archctx-parity-fixture-");
    const repo = join(workspace, "repo");
    mkdirSync(repo, { recursive: true });
    const write = (relPath, body) => {
      const abs = join(repo, relPath);
      mkdirSync(dirname(abs), { recursive: true });
      if (Buffer.isBuffer(body)) writeFileSync(abs, body);
      else writeFileSync(abs, body, "utf8");
    };
    const sharedBody = "export function sharedRun() { return 42; }\n";
    write("package.json", JSON.stringify({ name: "parity-fixture", version: "1.0.0", type: "module" }, null, 2) + "\n");
    write(".archcontext/manifest.yaml", JSON.stringify({
      schemaVersion: "archcontext.manifest/v1",
      product: { id: "product.parity-fixture", name: "Parity Fixture", governanceLevel: "auto" },
      model: { layout: "split", root: ".archcontext/model" },
      codeFacts: { provider: "builtin", mode: "embedded", required: true },
      privacy: { cloudContentUpload: "deny" }
    }, null, 2) + "\n");
    write(".archcontext/product.yaml", JSON.stringify({
      schemaVersion: "archcontext.product/v1",
      id: "product.parity-fixture",
      name: "Parity Fixture",
      purpose: "Multi-language native and WASM parity fixture",
      capabilities: ["parity"],
      users: [{ id: "developer", description: "Developer" }],
      successCriteria: ["Native and WASM outputs match byte-for-byte"],
      nonGoals: [],
      riskDomains: []
    }, null, 2) + "\n");
    write(".archcontext/model/nodes/capability.parity.yaml", JSON.stringify({
      schemaVersion: "archcontext.node/v2",
      id: "capability.parity",
      kind: "capability",
      name: "Parity",
      status: "active",
      summary: "Multi-language edge-case parity capability",
      responsibilities: ["Verify native and WASM parity across all 6 languages and edge cases"],
      source: {
        include: ["src/**", "pkg/**"],
        entrypoints: [
          {
            id: "ep.hash",
            path: "src/c#app/index.ts",
            symbols: [
              {
                name: "hashEntry",
                sinks: [{ id: "sink.dep", path: "src/c#app/dep.ts", symbol: "depTarget" }]
              }
            ]
          }
        ]
      }
    }, null, 2) + "\n");
    write(".archcontext/model/flows/flow.parity.yaml", JSON.stringify({
      schemaVersion: "archcontext.flow/v1",
      id: "flow.parity",
      name: "Parity Flow",
      capabilityId: "capability.parity",
      applicability: "required",
      participants: [
        { id: "entry", nodeId: "capability.parity" },
        { id: "dep", nodeId: "capability.parity" }
      ],
      steps: [
        {
          id: "step.hash-call",
          from: "entry",
          to: "dep",
          label: "Call depTarget across # filename",
          evidence: {
            entrypointId: "ep.hash",
            sinkId: "sink.dep",
            sourceSymbol: "hashEntry"
          }
        }
      ],
      outcomes: [
        {
          id: "ok",
          kind: "success",
          label: "Flow step verified",
          steps: [
            {
              id: "step.hash-call-done",
              from: "entry",
              to: "dep",
              label: "Verify hashEntry -> depTarget",
              evidence: {
                entrypointId: "ep.hash",
                sinkId: "sink.dep",
                sourceSymbol: "hashEntry"
              }
            }
          ],
          terminal: { label: "Done", participant: "entry" }
        },
        {
          id: "failed",
          kind: "error",
          label: "Flow call missing",
          steps: [
            {
              id: "step.hash-call-error",
              from: "entry",
              to: "dep",
              label: "Fail closed if hashEntry -> depTarget breaks",
              evidence: {
                entrypointId: "ep.hash",
                sinkId: "sink.dep",
                sourceSymbol: "hashEntry"
              }
            }
          ],
          terminal: { label: "Failed", participant: "entry" }
        }
      ]
    }, null, 2) + "\n");
    // 1. Shared Git OID across .ts and .js
    write("src/shared.ts", sharedBody);
    write("src/shared.js", sharedBody);
    // 2. UTF-8 BOM file (raw bytes)
    write("src/bom.ts", Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('import { sharedRun } from "./shared";\n// 中文 🚀\nexport function bomEntry() { return sharedRun(); }\n', "utf8")
    ]));
    // 3. TSX component
    write("src/View.tsx", 'import { bomEntry } from "./bom";\nexport function CardView() { return <div>{bomEntry()}</div>; }\n');
    // 4. Unicode titlecase + non-Western combining marks
    write("src/unicode.ts", [
      "export function foo\u01C5bar() { return 1; }",
      "export function HTML\u01C5Parser() { return foo\u01C5bar(); }",
      "export function caf\u00E9\u0303Value() { return 2; }",
      "export function \u0915\u093E\u092E\u093EValue() { return 3; }",
      ""
    ].join("\n"));
    // 5. Legal Git filename containing `#`
    write("src/c#app/dep.ts", "export function depTarget() { return 7; }\n");
    write("src/c#app/index.ts", [
      'import { depTarget } from "./dep";',
      "function localHelper() { return depTarget(); }",
      "export function hashEntry() { return localHelper() + depTarget(); }",
      ""
    ].join("\n"));
    // 6. Non-BMP (U+1F9ED) vs BMP (U+E000) UTF-16 ordering
    write("src/order_\u{1F9ED}.ts", [
      "export function alpha\u{1F9ED}() { return alpha\uE000(); }",
      "export function alpha\uE000() { return 1; }",
      ""
    ].join("\n"));
    write("src/order_\uE000.ts", [
      'import { alpha\u{1F9ED} } from "./order_\u{1F9ED}";',
      "export function callOrder() { return alpha\u{1F9ED}(); }",
      ""
    ].join("\n"));
    // 7. Python, Go, Rust
    write("pkg/core.py", "def run_core():\n    return 1\n");
    write("pkg/main.py", "__all__ = ['serve']\nfrom .core import run_core\ndef serve():\n    return run_core()\n");
    write("pkg/go.mod", "module example.com/parity\n\ngo 1.22\n");
    write("pkg/svc.go", 'package svc\n\nimport "fmt"\n\ntype Svc struct{}\nfunc (s *Svc) Run() { fmt.Println("ok") }\n');
    write("src/lib.rs", "pub mod child;\npub struct App;\nimpl App { pub fn start(&self) { child::work(); } }\n");
    write("src/child.rs", "pub fn work() {}\n");
    // 8. Malformed syntax file (verifies parse_errors parity)
    write("src/malformed.ts", "export function broken( { return ;\n");

    const fixedGitEnv = {
      ...process.env,
      GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2027-01-01T00:00:00Z"
    };
    runSync("git", ["init"], { cwd: repo, env: fixedGitEnv });
    runSync("git", ["config", "core.autocrlf", "false"], { cwd: repo, env: fixedGitEnv });
    runSync("git", ["config", "core.quotepath", "false"], { cwd: repo, env: fixedGitEnv });
    runSync("git", ["add", "."], { cwd: repo, env: fixedGitEnv });
    runSync("git", [
      "-c", "user.name=ArchContext Parity",
      "-c", "user.email=parity@example.test",
      "commit", "-m", "multi-language parity fixture"
    ], { cwd: repo, env: fixedGitEnv });
    return repo;
  };
  const buildLocalProductTarball = async (artifactDir) => {
    const stageDir = mkdtempTracked("archctx-local-product-stage-");
    const binDir = join(stageDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, "archctx.mjs");
    await run("bun", [
      "build", "packages/surfaces/cli/src/main.ts",
      "--target=node", "--format=esm", "--outdir", binDir,
      "--entry-naming", "archctx.mjs",
      "--external=@vscode/tree-sitter-wasm",
      "--external=@node-rs/jieba",
      "--external=@node-rs/jieba/dict.js",
      "--external=koffi"
    ], { cwd: root, env: process.env }, timeoutMs);
    rewriteShebang(binPath, "#!/usr/bin/env node");
    chmodSync(binPath, 0o755);
    const skipNativeBuild = process.env.ARCHCONTEXT_TARBALL_SKIP_NATIVE_BUILD === "1";
    const nativeStage = stageNativeKernelArtifact(root, stageDir, {
      skip: skipNativeBuild,
      requireOnPilotHost: !skipNativeBuild
    });
    const hasNativeKernel = nativeStage.staged;
    copyReleaseSupportFiles(stageDir);

    writeFileSync(join(stageDir, "README.md"), [
      "# archctx", "",
      "ArchContext local runtime and CLI for agentic coding workflows.", "",
      `Product home: ${releaseHomeUrl}`, "",
      "This package contains the one-package Local Core distribution.",
      "It does not require a GitHub App, Cloud account, subscription, or LLM provider for Local Core."
    ].join("\n"), "utf8");
    writeFileSync(join(stageDir, "package.json"), JSON.stringify({
      name: releasePackageName,
      version: rootManifest.version,
      description: "Local architecture context CLI for agentic coding workflows.",
      private: false,
      type: "module",
      bin: { archctx: "./bin/archctx.mjs" },
      homepage: releaseHomeUrl,
      license: "Apache-2.0",
      publishConfig: { registry: "https://registry.npmjs.org/" },
      engines: rootManifest.engines,
      files: hasNativeKernel ? ["bin", "native", "assets", "schemas", "NOTICE.md", "README.md"] : ["bin", "assets", "schemas", "NOTICE.md", "README.md"],
      dependencies: {
        "@vscode/tree-sitter-wasm": localRuntimeManifest.dependencies?.["@vscode/tree-sitter-wasm"],
        "@node-rs/jieba": localRuntimeManifest.dependencies?.["@node-rs/jieba"],
        koffi: localRuntimeManifest.dependencies?.koffi
      }
    }, null, 2), "utf8");
    assertNodeOnlyReleaseRuntime(stageDir, binPath);
    assertReleaseSupportFiles(stageDir);

    const output = await run("npm", ["pack", "--silent", "--pack-destination", artifactDir], { cwd: stageDir, env: process.env }, timeoutMs);
    const tarballName = output.stdout.trim().split("\n").at(-1);
    assert(tarballName, "npm pack did not return a tarball name");
    return { tarballPath: join(artifactDir, tarballName), stageDir };
  };
  const installTarball = async (tarballPath) => {
    const installDir = mkdtempTracked("archctx-local-product-install-");
    await run("npm", ["init", "-y"], { cwd: installDir, env: process.env }, timeoutMs);
    await run("npm", ["install", "--no-audit", "--no-fund", tarballPath], { cwd: installDir, env: process.env }, timeoutMs);
    return installDir;
  };
  return { mkdtempTracked, cleanupAll, nodeOnlyRuntimeEnv, createGitFixture, createMultiLangParityFixture, buildLocalProductTarball, installTarball };
}

function copyReleaseSupportFiles(stageDir) {
  cpSync(join(root, "packages/core/analysis/practice-catalog/assets"), join(stageDir, "assets"), { recursive: true });
  cpSync(join(root, "schemas"), join(stageDir, "schemas"), { recursive: true });
  writeFileSync(join(stageDir, "NOTICE.md"), renderNotice(stageDir), "utf8");
}

function renderNotice(stageDir) {
  const sources = readSourceRecords(join(stageDir, "assets", "sources"));
  return [
    "# archctx Notices", "",
    "This package includes curated architecture practice assets. The source registry bundled in `assets/sources/` is the authoritative provenance record.", "",
    ...sources.map((source) => `- ${String(source.name ?? source.id)} (${String(source.id ?? "unknown")}): ${String(source.licenseSpdx ?? "unknown license")}; ${String(source.attribution ?? "missing attribution")}; revision ${String(source.revision ?? "unknown")}.`),
    ""
  ].join("\n");
}

export function runArchctx(bin, commandArgs, options, timeoutMs) {
  return run(bin, commandArgs, options, timeoutMs).then(({ stdout }) => JSON.parse(stdout));
}

function runSync(command, commandArgs, options) {
  execFileSync(command, commandArgs, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
}

export function run(command, commandArgs, options, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const useShell = process.platform === "win32" && (command === "npm" || /\.(cmd|bat)$/i.test(command));
    const child = spawn(command, commandArgs, { cwd: options.cwd, env: options.env, shell: useShell, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      rejectPromise(new Error(`${command} ${commandArgs.join(" ")} timed out: ${stderr || stdout}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (error) => { clearTimeout(timeout); rejectPromise(error); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code !== 0) { rejectPromise(new Error(`${command} ${commandArgs.join(" ")} failed (${code}): ${stderr || stdout}`)); return; }
      resolvePromise({ stdout, stderr });
    });
    if (options.stdin) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

export function runOptional(command, commandArgs, options, timeoutMs) {
  return new Promise((resolvePromise) => {
    const useShell = process.platform === "win32" && (command === "npm" || /\.(cmd|bat)$/i.test(command));
    const child = spawn(command, commandArgs, { cwd: options.cwd, env: options.env, shell: useShell, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => { child.kill("SIGTERM"); resolvePromise({ code: 124, stdout, stderr }); }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (error) => { clearTimeout(timeout); resolvePromise({ code: 127, stdout, stderr: error instanceof Error ? error.message : String(error) }); });
    child.once("exit", (code) => { clearTimeout(timeout); resolvePromise({ code: code ?? 1, stdout, stderr }); });
  });
}

export function resolveArchctxBin(binDir) {
  const candidates = process.platform === "win32"
    ? [join(binDir, "archctx.cmd"), join(binDir, "archctx.exe"), join(binDir, "archctx")]
    : [join(binDir, "archctx")];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export function resolveCodeGraphBin(binDir) {
  const candidates = process.platform === "win32"
    ? [join(binDir, "codegraph.cmd"), join(binDir, "codegraph.exe"), join(binDir, "codegraph")]
    : [join(binDir, "codegraph")];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function rewriteShebang(path, shebang) {
  const source = readFileSync(path, "utf8");
  writeFileSync(path, `${shebang}\n${source.replace(/^#!.*\n/, "")}`, "utf8");
}

function assertNodeOnlyReleaseRuntime(stageDir, binPath) {
  const bin = readFileSync(binPath, "utf8");
  assert(!bin.includes(root), "release bin must not embed the build root");
  assert(bin.startsWith("#!/usr/bin/env node\n"), "release bin must use a node shebang");
  assert(!bin.startsWith("#!/usr/bin/env bun"), "release bin must not require bun");
  const manifest = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8"));
  assert(!("packageManager" in manifest), "release package must not declare a packageManager runtime contract");
  assert(manifest.license === "Apache-2.0", "release package must declare Apache-2.0 license");
  assert(manifest.engines?.node === rootManifest.engines?.node, "release package must declare the root node engine");
  assert(!("bun" in (manifest.engines ?? {})), "release package must not declare a bun engine");
  assert(Object.keys(manifest.bin ?? {}).length === 1 && manifest.bin?.archctx === "./bin/archctx.mjs", "release package bin must expose only archctx");
  assert(!existsSync(join(stageDir, "bin", "codegraph.mjs")), "release package must not ship an ArchContext-owned CodeGraph shim");
  assert(manifest.dependencies?.["@vscode/tree-sitter-wasm"] === localRuntimeManifest.dependencies?.["@vscode/tree-sitter-wasm"], "release package must preserve the exact @vscode/tree-sitter-wasm dependency");
  assert(!("@colbymchenry/codegraph" in (manifest.dependencies ?? {})), "release package must not depend on retired CodeGraph");
  assert(manifest.dependencies?.["@node-rs/jieba"] === localRuntimeManifest.dependencies?.["@node-rs/jieba"], "release package must declare native tokenizer dependency");
  assert(manifest.dependencies?.koffi === localRuntimeManifest.dependencies?.koffi, "release package must declare descriptor-relative filesystem dependency");
}

function assertReleaseSupportFiles(packageDir) {
  for (const file of [...releaseAssetFiles, ...releaseSchemaFiles, "NOTICE.md"]) {
    assert(existsSync(join(packageDir, file)), `release package missing ${file}`);
  }
  const sources = readSourceRecords(join(packageDir, "assets", "sources"));
  assert(sources.length >= 19, "release package source registry must include S6 sources");
  const notice = readFileSync(join(packageDir, "NOTICE.md"), "utf8");
  for (const source of sources) {
    assert(String(source.contentDigest ?? "").startsWith("sha256:"), `source ${source.id} missing digest`);
    assert(Boolean(source.licenseSpdx), `source ${source.id} missing license`);
    assert(Boolean(source.attribution), `source ${source.id} missing attribution`);
    assert(notice.includes(String(source.attribution)), `NOTICE.md missing attribution for ${source.id}`);
  }
}

function readSourceRecords(dir) {
  return listFiles(dir)
    .filter((path) => path.endsWith(".yaml") || path.endsWith(".json"))
    .flatMap((path) => {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      return Array.isArray(parsed) ? parsed : [parsed];
    });
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

export function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) parsed[key] = true;
    else { parsed[key] = next; index += 1; }
  }
  return parsed;
}

export function displayPath(path) {
  return path.startsWith(tmpdir()) ? join("$TMPDIR", path.slice(tmpdir().length + 1)) : path;
}

export function assert(condition, message) {
  if (!condition) throw new Error(`[local-product-tarball-smoke] ${message}`);
}
