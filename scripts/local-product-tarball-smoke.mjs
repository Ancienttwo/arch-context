#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assert,
  createSmokeHarness,
  displayPath,
  localRuntimeManifest,
  parseArgs,
  releasePackageName,
  resolveArchctxBin,
  rootManifest,
  run,
  runArchctx,
  runOptional
} from "./local-product-tarball-helpers.mjs";
import { PILOT_NATIVE_PACKAGE_PATH, nativeKernelLibName } from "./native-kernel-stage.mjs";

const args = parseArgs(process.argv.slice(2));
const PROCESS_TIMEOUT_MS = Number(args["timeout-ms"] ?? 60_000);
const harness = createSmokeHarness(PROCESS_TIMEOUT_MS);
let stateRoot;

function findCodeFactsDb(rootStateDir) {
  const reposDir = join(rootStateDir, "repositories");
  assert(existsSync(reposDir), `missing repositories dir under state root: ${reposDir}`);
  for (const entry of readdirSync(reposDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(reposDir, entry.name, "code-facts.sqlite");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`[local-product-tarball-smoke] code-facts.sqlite not found under ${reposDir}`);
}

function dumpCodeFactsSqliteTables(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      blob_facts: db
        .prepare(
          "SELECT blob_sha256, language, extractor_version, byte_length, line_count, oversize, parse_errors FROM blob_facts ORDER BY blob_sha256, language, extractor_version"
        )
        .all(),
      blob_declarations: db
        .prepare(
          "SELECT blob_sha256, language, extractor_version, decl_ord, parent_decl_ord, name, qualified_name, kind, start_line, end_line, start_col, end_col, is_exported FROM blob_declarations ORDER BY blob_sha256, language, extractor_version, decl_ord"
        )
        .all(),
      blob_imports: db
        .prepare(
          "SELECT blob_sha256, language, extractor_version, imp_ord, specifier, imported_name, local_name, is_reexport, is_namespace, is_type_only, line FROM blob_imports ORDER BY blob_sha256, language, extractor_version, imp_ord"
        )
        .all(),
      blob_occurrences: db
        .prepare(
          "SELECT blob_sha256, language, extractor_version, occ_ord, enclosing_decl_ord, callee_name, receiver_name, kind, line, col FROM blob_occurrences ORDER BY blob_sha256, language, extractor_version, occ_ord"
        )
        .all(),
      blob_decl_fts: db
        .prepare(
          "SELECT blob_sha256, language, extractor_version, decl_ord, name_tokens, qualified_tokens FROM blob_decl_fts ORDER BY blob_sha256, language, extractor_version, CAST(decl_ord AS INTEGER)"
        )
        .all()
    };
  } finally {
    db.close();
  }
}

function normalizeL2Output(value, repoRoot) {
  const normalizedRoot = repoRoot.replaceAll("\\", "/");
  const walk = (v) => {
    if (v === null || v === undefined) return v;
    if (typeof v === "string") {
      return v.replaceAll("\\", "/").replaceAll(normalizedRoot, "<REPO>");
    }
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (k === "generatedAt" || k === "durationMs" || k === "checkedAt" || k === "timestamp" || k === "elapsedMs" || k === "commitSha") {
          continue;
        }
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}

async function runParitySuite(archctxBin, parityRepo, baseEnv, stateDir, engineOverride) {
  const runEnv = {
    ...baseEnv,
    ARCHCONTEXT_STATE_DIR: stateDir,
    ...(engineOverride ? { ARCHCONTEXT_EXTRACTOR_ENGINE: engineOverride } : {})
  };
  if (!engineOverride) delete runEnv.ARCHCONTEXT_EXTRACTOR_ENGINE;

  const doc = await runArchctx(archctxBin, ["doctor"], { cwd: parityRepo, env: runEnv }, PROCESS_TIMEOUT_MS);
  assert(doc.ok === true, `parity doctor failed (engine=${engineOverride ?? "auto"})`);
  const extractor = doc.data?.runtime?.codeFactsExtractor;
  assert(extractor && typeof extractor.engine === "string", "doctor must report runtime.codeFactsExtractor");

  const seed = await runArchctx(archctxBin, ["index", "seed", "--json"], { cwd: parityRepo, env: runEnv }, PROCESS_TIMEOUT_MS);
  assert(seed.ok === true && seed.data?.schemaVersion === "archcontext.index-seed/v1", "parity index seed failed");
  assert(
    typeof seed.data?.indexDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(seed.data.indexDigest),
    `parity indexDigest must be a non-empty sha256 digest, got: ${JSON.stringify(seed.data?.indexDigest)}`
  );

  const dbPath = findCodeFactsDb(stateDir);
  const sqliteTables = dumpCodeFactsSqliteTables(dbPath);
  assert(sqliteTables.blob_facts.length >= 12, `expected >= 12 extracted blob_facts rows, got ${sqliteTables.blob_facts.length}`);
  assert(sqliteTables.blob_declarations.length >= 15, `expected >= 15 blob_declarations rows, got ${sqliteTables.blob_declarations.length}`);
  assert(sqliteTables.blob_decl_fts.length === sqliteTables.blob_declarations.length, "blob_decl_fts row count must match blob_declarations");
  assert(sqliteTables.blob_facts.some((row) => Number(row.parse_errors) > 0), "malformed syntax fixture must record parse_errors > 0");

  const l2Commands = {
    flowsCheck: ["flows", "check", "--no-sync", "--json"],
    constraintsCheck: ["constraints", "check", "--json"],
    debt: ["debt", "--json"],
    docsAnchors: ["docs", "anchors", "--json"],
    deps: ["deps", "--json"]
  };
  const l2Outputs = {};
  for (const [label, cmdArgs] of Object.entries(l2Commands)) {
    const res = await runArchctx(archctxBin, cmdArgs, { cwd: parityRepo, env: runEnv }, PROCESS_TIMEOUT_MS);
    assert(res.ok === true, `parity L2 command ${label} failed (engine=${engineOverride ?? "auto"})`);
    l2Outputs[label] = normalizeL2Output(res.data, parityRepo);
  }

  return {
    extractor,
    indexDigest: seed.data.indexDigest,
    sqliteTables,
    l2Outputs
  };
}

try {
  const artifactDir = resolve(String(args["artifact-dir"] ?? harness.mkdtempTracked("archctx-local-product-artifact-")));
  mkdirSync(artifactDir, { recursive: true });
  let tarballPath;
  let stageDir = null;
  if (args.tarball) {
    tarballPath = resolve(String(args.tarball));
    assert(existsSync(tarballPath), `supplied --tarball not found: ${tarballPath}`);
  } else {
    const built = await harness.buildLocalProductTarball(artifactDir);
    tarballPath = built.tarballPath;
    stageDir = built.stageDir;
  }

  const installDir = await harness.installTarball(tarballPath);
  const binDir = join(installDir, "node_modules", ".bin");
  const archctxBin = resolveArchctxBin(binDir);
  assert(existsSync(archctxBin), `installed archctx bin missing: ${archctxBin}`);
  assert(!existsSync(join(binDir, "codegraph")), "retired CodeGraph bin must not exist in installed tarball");
  const installedEntryScript = join(installDir, "node_modules", releasePackageName, "bin", "archctx.mjs");
  assert(existsSync(installedEntryScript), `installed archctx entry missing: ${installedEntryScript}`);
  // On Windows, invoke the installed package entrypoint via node directly to avoid cmd.exe argument splitting;
  // on POSIX, invoke the installed .bin/archctx symlink directly.
  const archctxCmd = process.platform === "win32" ? [process.execPath, installedEntryScript] : archctxBin;

  const repo = harness.createGitFixture();
  stateRoot = harness.mkdtempTracked("archctx-local-product-state-");
  const env = harness.nodeOnlyRuntimeEnv(stateRoot, harness.mkdtempTracked("archctx-local-product-home-"));
  const bunProbe = await runOptional("bun", ["--version"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(bunProbe.code !== 0, "tarball smoke runtime PATH must not expose bun");
  const cargoProbe = await runOptional("cargo", ["--version"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(cargoProbe.code !== 0, "tarball smoke runtime PATH must not expose cargo");
  const codeGraphProbe = await runOptional("codegraph", ["--version"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(codeGraphProbe.code !== 0, "tarball smoke runtime PATH must not expose codegraph");

  const doctor = await runArchctx(archctxCmd, ["doctor"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(doctor.ok === true, "doctor must succeed from installed tarball");
  assert(doctor.data?.runtime?.mode === "singleton-daemon", "doctor must report singleton-daemon runtime mode");
  assert(doctor.data?.product?.product?.distribution === "one-package", "doctor must report one-package distribution");
  assert(doctor.data?.egress?.cloudContentUpload === "deny", "doctor must preserve local-only cloud content policy");

  const init = await runArchctx(archctxCmd, ["init", "--name", "Tarball Smoke"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(init.ok === true, "init must succeed from installed tarball");

  const docsPin = await runArchctx(archctxCmd, ["docs", "pin", "--library-id", "/facebook/react", "--version", "18.2.0", "--approved"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(docsPin.ok === true && docsPin.data?.approved === true, "installed Node-only runtime must execute descriptor-relative docs pin");
  const docsLockPath = join(repo, ".archcontext", "integrations", "context7.lock.yaml");
  assert(existsSync(docsLockPath), "descriptor-relative docs pin must create the Context7 lockfile");
  if (process.platform !== "win32") {
    assert((lstatSync(docsLockPath).mode & 0o777) === 0o600, "descriptor-relative docs pin must preserve the private mode contract");
  }

  const indexSeed = await runArchctx(archctxCmd, ["index", "seed", "--json"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(indexSeed.ok === true && indexSeed.data?.schemaVersion === "archcontext.index-seed/v1", "index seed must succeed from installed tarball");
  assert(
    typeof indexSeed.data?.indexDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(indexSeed.data.indexDigest),
    "index seed must return a non-empty sha256 indexDigest"
  );

  // Installed-package engine identity + multi-language edge-case DB & L2 parity proof.
  const installedPackageDir = join(installDir, "node_modules", releasePackageName);
  const installedHostNativeLib = join(
    installedPackageDir,
    "native",
    `${process.platform}-${process.arch}`,
    nativeKernelLibName()
  );
  const installedPilotNativeLib = join(installedPackageDir, PILOT_NATIVE_PACKAGE_PATH);
  const bundledNativeKernel = existsSync(installedHostNativeLib);
  const pilotArtifactPresentInArchive = existsSync(installedPilotNativeLib);

  const parityRepo = harness.createMultiLangParityFixture();
  const defaultParityState = harness.mkdtempTracked("archctx-parity-default-state-");
  const defaultParity = await runParitySuite(archctxCmd, parityRepo, env, defaultParityState, null);

  assert(
    defaultParity.extractor.source === "package",
    `installed package must resolve extractor strictly from package scope, got source=${defaultParity.extractor.source}`
  );
  if (bundledNativeKernel) {
    assert(defaultParity.extractor.engine === "native-rust", `expected default native-rust on bundled host, got ${defaultParity.extractor.engine}`);
    assert(defaultParity.extractor.status === "loaded", `expected loaded native status, got ${defaultParity.extractor.status}`);
    assert(defaultParity.extractor.abiVersion === "archctx-kernel-v1", `unexpected ABI version: ${defaultParity.extractor.abiVersion}`);

    // Explicit native mode in a fresh state root must match default native.
    const explicitNativeState = harness.mkdtempTracked("archctx-parity-native-state-");
    const explicitNative = await runParitySuite(archctxCmd, parityRepo, env, explicitNativeState, "native");
    assert(explicitNative.extractor.engine === "native-rust", "explicit native mode must select native-rust");
    assert(explicitNative.indexDigest === defaultParity.indexDigest, "explicit native indexDigest mismatch");
    assert(JSON.stringify(explicitNative.sqliteTables) === JSON.stringify(defaultParity.sqliteTables), "explicit native SQLite tables mismatch");
    assert(JSON.stringify(explicitNative.l2Outputs) === JSON.stringify(defaultParity.l2Outputs), "explicit native L2 outputs mismatch");

    // Forced WASM in a separate state root must match native byte-for-byte across all 5 SQLite tables and all L2 commands.
    const wasmState = harness.mkdtempTracked("archctx-parity-wasm-state-");
    const forcedWasm = await runParitySuite(archctxCmd, parityRepo, env, wasmState, "wasm");
    assert(forcedWasm.extractor.engine === "wasm" && forcedWasm.extractor.status === "forced-wasm", "forced wasm status mismatch");
    assert(forcedWasm.indexDigest === defaultParity.indexDigest, "native vs forced WASM indexDigest mismatch");
    assert(
      JSON.stringify(forcedWasm.sqliteTables) === JSON.stringify(defaultParity.sqliteTables),
      "native vs forced WASM SQLite tables (blob_facts/declarations/imports/occurrences/fts) mismatch"
    );
    assert(
      JSON.stringify(forcedWasm.l2Outputs) === JSON.stringify(defaultParity.l2Outputs),
      "native vs forced WASM L2 CLI outputs mismatch"
    );

    // Mixed-engine warm reuse: forced WASM reading/re-seeding native state, and native reading/re-seeding WASM state.
    const warmWasmOnNative = await runParitySuite(archctxCmd, parityRepo, env, defaultParityState, "wasm");
    assert(JSON.stringify(warmWasmOnNative.sqliteTables) === JSON.stringify(defaultParity.sqliteTables), "warm WASM on native DB tables mismatch");
    assert(JSON.stringify(warmWasmOnNative.l2Outputs) === JSON.stringify(defaultParity.l2Outputs), "warm WASM on native DB L2 outputs mismatch");
    const warmNativeOnWasm = await runParitySuite(archctxCmd, parityRepo, env, wasmState, "native");
    assert(JSON.stringify(warmNativeOnWasm.sqliteTables) === JSON.stringify(defaultParity.sqliteTables), "warm native on WASM DB tables mismatch");
    assert(JSON.stringify(warmNativeOnWasm.l2Outputs) === JSON.stringify(defaultParity.l2Outputs), "warm native on WASM DB L2 outputs mismatch");
  } else {
    assert(defaultParity.extractor.engine === "wasm", `expected verified WASM fallback on non-pilot host, got ${defaultParity.extractor.engine}`);
    assert(
      defaultParity.extractor.status === "unsupported-platform",
      `expected unsupported-platform status on installed non-pilot host, got ${defaultParity.extractor.status}`
    );
    assert(defaultParity.extractor.error === null, `unsupported-platform fallback must not report error: ${defaultParity.extractor.error}`);
  }

  const paritySnapshot = {
    schemaVersion: "archcontext.tarball-parity-snapshot/v1",
    indexDigest: defaultParity.indexDigest,
    sqliteTables: defaultParity.sqliteTables,
    l2Outputs: defaultParity.l2Outputs
  };
  if (args["write-parity-snapshot"]) {
    const snapPath = resolve(String(args["write-parity-snapshot"]));
    mkdirSync(dirname(snapPath), { recursive: true });
    writeFileSync(snapPath, `${JSON.stringify(paritySnapshot, null, 2)}\n`, "utf8");
  }
  if (args["expect-parity-snapshot"]) {
    const expectedPath = resolve(String(args["expect-parity-snapshot"]));
    const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
    assert(pilotArtifactPresentInArchive, `cross-platform fallback verification must install the darwin-arm64 A pilot archive containing ${PILOT_NATIVE_PACKAGE_PATH}`);
    assert(paritySnapshot.indexDigest === expected.indexDigest, "cross-platform indexDigest differs from darwin-arm64 native snapshot");
    assert(
      JSON.stringify(paritySnapshot.sqliteTables) === JSON.stringify(expected.sqliteTables),
      "cross-platform SQLite tables (all 5 tables) differ from darwin-arm64 native snapshot"
    );
    assert(
      JSON.stringify(paritySnapshot.l2Outputs) === JSON.stringify(expected.l2Outputs),
      "cross-platform L2 CLI outputs differ from darwin-arm64 native snapshot"
    );
  }

  const sync = await runArchctx(archctxCmd, ["sync", "--changed", "src/index.ts"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(sync.ok === true && sync.data?.schemaVersion === "archcontext.sync/v2", "sync must return archcontext.sync/v2");
  assert(/^sha256:/.test(String(sync.data?.modelDigest)), "sync must return a model digest");

  const practiceValidation = await runArchctx(archctxCmd, ["practices", "validate", "--strict"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(practiceValidation.ok === true, "practices validate must succeed from installed tarball");
  assert(practiceValidation.data?.valid === true, "installed practice catalog must validate");
  assert(Number(practiceValidation.data?.practiceCount ?? 0) >= 40, "installed practice catalog must include S6 built-in assets");
  assert(Number(practiceValidation.data?.sourceCount ?? 0) >= 19, "installed practice catalog must include source registry");

  const prepared = await runArchctx(archctxCmd, ["prepare", "--task", "inspect tarball smoke", "--max-items", "2"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(prepared.ok === true, "prepare must succeed via singleton daemon");

  const pathsBeforeUpgrade = await runArchctx(archctxCmd, ["paths"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(pathsBeforeUpgrade.ok === true, "paths must succeed before reinstall upgrade");
  assert(existsSync(pathsBeforeUpgrade.data?.localStorePath), "runtime state must exist before reinstall upgrade");

  await run("npm", ["install", "--no-audit", "--no-fund", tarballPath], { cwd: installDir, env: process.env }, PROCESS_TIMEOUT_MS);
  const upgradedBin = resolveArchctxBin(binDir);
  assert(existsSync(upgradedBin), "archctx bin must remain available after reinstall upgrade");
  const upgradedCmd = process.platform === "win32" ? [process.execPath, installedEntryScript] : upgradedBin;
  const upgradedValidation = await runArchctx(upgradedCmd, ["practices", "validate", "--strict"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(upgradedValidation.ok === true && upgradedValidation.data?.valid === true, "practice catalog must validate after reinstall upgrade");
  const pathsAfterUpgrade = await runArchctx(upgradedCmd, ["paths"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(pathsAfterUpgrade.data?.localStorePath === pathsBeforeUpgrade.data?.localStorePath, "reinstall upgrade must retain runtime store path");

  const stopped = await runArchctx(upgradedCmd, ["daemon", "stop"], { cwd: repo, env }, PROCESS_TIMEOUT_MS);
  assert(stopped.ok === true && stopped.data?.outcome === "stopped", "the daemon must stop cleanly before uninstall");
  await run("npm", ["uninstall", "--no-audit", "--no-fund", releasePackageName], { cwd: installDir, env: process.env }, PROCESS_TIMEOUT_MS);
  assert(!existsSync(upgradedBin), "archctx bin must be removed after uninstall");
  assert(existsSync(pathsBeforeUpgrade.data?.localStorePath), "uninstall must retain user runtime state outside package install dir");

  const evidence = {
    schemaVersion: "archcontext.local-product-tarball-smoke/v1",
    package: {
      name: releasePackageName,
      version: rootManifest.version,
      tarball: basename(tarballPath),
      stageDir: stageDir ? displayPath(stageDir) : "external-tarball"
    },
    install: { installer: "npm install <local-tarball>", installDir: displayPath(installDir), bin: displayPath(archctxBin) },
    runtime: {
      cli: true,
      mode: "singleton-daemon",
      descriptorRelativeWrite: true,
      codeFacts: {
        provider: "builtin",
        engineMode: bundledNativeKernel ? "native-rust-with-wasm-verified" : "wasm-fallback-verified",
        bundledNativeKernel,
        pilotArtifactPresentInArchive,
        extractorStatus: defaultParity.extractor,
        parityTablesVerified: ["blob_facts", "blob_declarations", "blob_imports", "blob_occurrences", "blob_decl_fts"],
        parityL2CommandsVerified: ["flowsCheck", "constraintsCheck", "debt", "docsAnchors", "deps"],
        parityBlobCount: defaultParity.sqliteTables.blob_facts.length,
        parityIndexDigest: defaultParity.indexDigest,
        treeSitterWasm: localRuntimeManifest.dependencies?.["@vscode/tree-sitter-wasm"],
        indexSeedMode: indexSeed.data?.mode,
        indexDigest: indexSeed.data?.indexDigest
      },
      practices: {
        validation: "strict",
        valid: practiceValidation.data?.valid,
        practiceCount: practiceValidation.data?.practiceCount,
        sourceCount: practiceValidation.data?.sourceCount,
        profileCount: practiceValidation.data?.profileCount,
        catalogDigest: practiceValidation.data?.catalogDigest
      }
    },
    product: {
      distribution: doctor.data?.product?.product?.distribution,
      version: doctor.data?.product?.product?.version,
      schemaSetVersion: doctor.data?.version?.schemaSetVersion
    },
    lifecycle: {
      install: "passed",
      upgrade: "reinstall-retained-state",
      uninstall: "package-removed-state-retained",
      retainedStore: displayPath(pathsBeforeUpgrade.data?.localStorePath),
      stateRoot: displayPath(stateRoot)
    }
  };
  if (args.out) {
    const outPath = resolve(String(args.out));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  try {
    if (stateRoot) {
      const connPath = join(stateRoot, "daemon", "archctxd.json");
      if (existsSync(connPath)) {
        const meta = JSON.parse(readFileSync(connPath, "utf8"));
        if (typeof meta?.pid === "number" && meta.pid > 0) {
          try { process.kill(meta.pid, "SIGTERM"); } catch {}
        }
      }
    }
  } catch {}
  if (!args["keep-temp"]) harness.cleanupAll();
}
