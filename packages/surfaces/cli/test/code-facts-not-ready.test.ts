import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARCHCONTEXT_CODE_FACTS_VERSION, digestJson, failureIssues } from "@archcontext/contracts";
import { canonicalRepositoryRoot, repositoryFingerprint } from "@archcontext/core/architecture-domain";
import { architectureDocumentationProjectionWorktreeDigest, loadNativeModelFromArchContext } from "@archcontext/core/projection-engine";
import {
  BuiltinCodeFactsAdapter,
  EXTRACTION_VERSION,
  inspectBuiltinRepositoryCodeFacts,
  prepareBuiltinArchitectureDocumentationProjectionSnapshot
} from "@archcontext/local-runtime/builtin-code-facts";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { ArchctxDaemon } from "@archcontext/local-runtime/runtime-daemon";
import { runArchitectureDebtCommand } from "@archcontext/local-runtime/architecture-debt";
import { TestLocalStore } from "@archcontext/local-runtime/test/local-store-factories";
import { incompleteCodeFactsFixture, indexCodeFactsFixture } from "../../../local-runtime/code-facts/builtin-code-facts/test/real-index";
import { runCli } from "../src/main";

interface StoreFactsOverride {
  builtWithVersion?: string;
  builtWithExtractionVersion?: number;
  state?: "complete" | "indexing";
  pendingRefs?: number;
}

function fixture() {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-code-facts-not-ready-")));
  const root = join(parent, "repo");
  const stateDir = join(parent, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const prevState = process.env.ARCHCONTEXT_STATE_DIR;
  process.env.ARCHCONTEXT_STATE_DIR = stateDir;

  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/index.ts"), "export const ready = 1;\n", "utf8");
  initializeArchContextModel(root, "Code facts readiness");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["-c", `core.hooksPath=${join(root, ".git/no-hooks")}`, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"], { cwd: root });

  indexCodeFactsFixture(root);
  const dbPath = defaultCodeFactsStorePath(root);

  const setFacts = (next: StoreFactsOverride) => {
    const store = CodeFactsBlobStore.openWritable(dbPath);
    try {
      store.writeEngineMeta("built_with_version", next.builtWithVersion ?? "1.6.1");
      store.writeEngineMeta("extractor_version", String(next.builtWithExtractionVersion ?? EXTRACTION_VERSION));
      store.writeEngineMeta("index_state", next.state ?? "complete");
      store.writeEngineMeta("pending_refs", String(next.pendingRefs ?? 0));
    } finally {
      store.close();
    }
  };
  setFacts({ builtWithVersion: "1.6.1" });

  return {
    root,
    stateDir,
    dbPath,
    setFacts,
    cleanup: () => {
      if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevState;
      rmSync(parent, { recursive: true, force: true });
    }
  };
}

test.each(["complete", "prepare", "prepare-empty-budget", "complete-subdirectory", "prepare-subdirectory", "checkpoint"])("%s refuses a version-mismatched index with the doctor issues", async command => {
  const input = fixture();
  const store = new TestLocalStore();
  const daemon = new ArchctxDaemon({ localStore: store, codeFacts: new BuiltinCodeFactsAdapter() });
  try {
    const doctor = inspectBuiltinRepositoryCodeFacts(input.root);
    await daemon.start();
    const cwd = command.endsWith("subdirectory") ? join(input.root, "nested") : input.root;
    mkdirSync(cwd, { recursive: true });
    const result = command === "checkpoint"
      ? runArchitectureDebtCommand(input.root)
      : await runCli(command.startsWith("prepare") ? "prepare" : "complete",
        command === "prepare-empty-budget" ? ["--task", "Inspect readiness", "--max-items", "0"] : command.startsWith("prepare") ? ["--task", "Inspect readiness"] : [], cwd, { runtimeClient: daemon });
    expect(result).toMatchObject({ ok: false, error: {
      code: "AC_CODE_FACTS_NOT_READY", reasonCode: "code-facts-not-ready", retryable: false, action: "rebuild-code-facts",
      details: { issues: "issues" in doctor ? doctor.issues : [] }
    } });
    expect(failureIssues("error" in result ? result.error : undefined)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(input.root);
    expect(await store.listRepositorySessions()).toEqual([]);
  } finally { await daemon.stop(); input.cleanup(); }
});

test("CLI checkpoint refuses an unreadable non-file code-facts store and succeeds when absent, without a runtime", async () => {
  const input = fixture();
  try {
    rmSync(input.dbPath, { force: true });
    mkdirSync(input.dbPath, { recursive: true });
    const result = await runCli("checkpoint", [], input.root);
    expect(inspectBuiltinRepositoryCodeFacts(input.root)).toMatchObject({ state: "unavailable", reasonCode: "index-open-failed" });
    expect(result).toMatchObject({ ok: false, error: { code: "AC_CODE_FACTS_UNAVAILABLE", reasonCode: "index-open-failed" } });
    rmSync(input.dbPath, { recursive: true, force: true });
    expect(inspectBuiltinRepositoryCodeFacts(input.root)).toMatchObject({ state: "index-missing", indexPresent: false });
    expect(await runCli("checkpoint", [], input.root)).toMatchObject({ ok: true });
  } finally { input.cleanup(); }
});

test("checkpoint accepts pending edits without sync but still refuses an incompatible index", () => {
  const input = fixture();
  try {
    input.setFacts({ builtWithVersion: ARCHCONTEXT_CODE_FACTS_VERSION });
    writeFileSync(join(input.root, "src/index.ts"), "export const ready = 2;\n", "utf8");
    const doctor = inspectBuiltinRepositoryCodeFacts(input.root);
    expect(doctor).toMatchObject({ state: "not-ready", reindexRecommended: false });
    expect(runArchitectureDebtCommand(input.root)).toMatchObject({ ok: true });

    input.setFacts({ builtWithVersion: "1.6.1" });
    const mixedDoctor = inspectBuiltinRepositoryCodeFacts(input.root);
    expect("issues" in mixedDoctor && mixedDoctor.issues.map(issue => issue.code)).toEqual(["version-mismatch", "pending-source-changes"]);
    expect(runArchitectureDebtCommand(input.root)).toMatchObject({ ok: false, error: {
      code: "AC_CODE_FACTS_NOT_READY", action: "rebuild-code-facts",
      details: { issues: [{ code: "version-mismatch", message: "Code facts store engine version mismatch" }] }
    } });
  } finally { input.cleanup(); }
});

test("a cached code-facts snapshot cannot hide a later index version mismatch", async () => {
  const input = fixture();
  try {
    const adapter = new BuiltinCodeFactsAdapter();
    const workspace = { root: input.root, repositoryId: "repo.fixture", headSha: "a".repeat(40) };
    input.setFacts({ builtWithVersion: ARCHCONTEXT_CODE_FACTS_VERSION });
    await adapter.ensureReady(workspace);
    input.setFacts({ builtWithVersion: "1.6.1" });
    await expect(adapter.ensureReady(workspace)).rejects.toMatchObject({ code: "AC_CODE_FACTS_NOT_READY" });
  } finally { input.cleanup(); }
});

test("pending edits keep cold sync working", async () => {
  const input = fixture();
  try {
    const adapter = new BuiltinCodeFactsAdapter();
    const workspace = { root: input.root, repositoryId: "repo.fixture", headSha: "a".repeat(40) };
    input.setFacts({ builtWithVersion: ARCHCONTEXT_CODE_FACTS_VERSION });
    writeFileSync(join(input.root, "src/added.ts"), "export const added = true;\n", "utf8");
    await expect(adapter.ensureReady(workspace, { syncOnMiss: true })).resolves.toMatchObject({ provider: "builtin" });
  } finally { input.cleanup(); }
});

test("pending edits after a cached read ask for a sync instead of reusing the cached snapshot", async () => {
  const input = fixture();
  try {
    const adapter = new BuiltinCodeFactsAdapter();
    const workspace = { root: input.root, repositoryId: "repo.fixture", headSha: "a".repeat(40) };
    input.setFacts({ builtWithVersion: ARCHCONTEXT_CODE_FACTS_VERSION });
    const before = await adapter.ensureReady(workspace);
    writeFileSync(join(input.root, "src/added.ts"), "export const added = true;\n", "utf8");
    await expect(adapter.ensureReady(workspace)).rejects.toMatchObject({ code: "AC_CODE_FACTS_NOT_READY" });
    const synced = await adapter.sync({ workspace });
    expect(synced.workspaceDigest).not.toBe(before.workspaceDigest);
    await expect(adapter.ensureReady(workspace)).resolves.toMatchObject({ workspaceDigest: synced.workspaceDigest });
  } finally { input.cleanup(); }
});

function trimProjectionFixtureModel(root: string): void {
  rmSync(join(root, ".archcontext/model/nodes/capability.architecture.context.yaml"), { force: true });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "trim model"], { cwd: root });
}

function projectionCheckRequest(root: string, requestId: string) {
  return {
    schemaVersion: "archcontext.projection-request/v1",
    requestId,
    profile: "repo-harness/v1",
    mode: "check",
    targets: ["agent-context", "architecture-docs"],
    changedPaths: [],
    expected: {
      repositoryId: repositoryFingerprint(root),
      workspaceId: `workspace.${digestJson({ root: canonicalRepositoryRoot(root) } as any).replace(/^sha256:/, "").slice(0, 16)}`,
      headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      worktreeDigest: architectureDocumentationProjectionWorktreeDigest(root, loadNativeModelFromArchContext(root), listGitVisibleFiles(root))
    }
  };
}

test("projection snapshot preparation refuses an indexing version-mismatched index with the doctor issues", () => {
  const input = fixture();
  try {
    input.setFacts({ builtWithVersion: "1.6.1", state: "indexing", pendingRefs: 128 });
    const doctor = inspectBuiltinRepositoryCodeFacts(input.root);
    expect("issues" in doctor && doctor.issues.map(issue => issue.code)).toEqual(["version-mismatch", "index-incomplete"]);
    let failure: unknown;
    try { prepareBuiltinArchitectureDocumentationProjectionSnapshot(input.root, loadNativeModelFromArchContext(input.root)); }
    catch (error) { failure = error; }
    expect(failure).toMatchObject({
      code: "AC_CODE_FACTS_NOT_READY", reasonCode: "code-facts-not-ready", retryable: false, action: "rebuild-code-facts",
      details: { issues: "issues" in doctor ? doctor.issues : [] }
    });
    expect(failureIssues((failure as { failure?: any })?.failure)).toEqual([]);
    expect(JSON.stringify(failure)).not.toContain(input.root);
  } finally { input.cleanup(); }
});

test("CLI projection run check classifies an incomplete index instead of failing unclassified", async () => {
  const input = fixture();
  try {
    rmSync(input.dbPath, { force: true });
    trimProjectionFixtureModel(input.root);
    incompleteCodeFactsFixture(input.root);
    const doctor = inspectBuiltinRepositoryCodeFacts(input.root);
    const issueCodes = "issues" in doctor ? doctor.issues.map(issue => issue.code) : [];
    expect(doctor.state).toBe("not-ready");
    expect(issueCodes).toContain("version-mismatch");
    expect(issueCodes).toContain("index-incomplete");
    const result = await runCli("projection", ["run", "--request-json", JSON.stringify(projectionCheckRequest(input.root, "projection_request.code_facts_not_ready"))], input.root);
    expect(result).toMatchObject({ ok: false, error: {
      code: "AC_CODE_FACTS_NOT_READY", reasonCode: "code-facts-not-ready", retryable: false, action: "rebuild-code-facts",
      details: { issues: "issues" in doctor ? doctor.issues.filter(issue => issue.code !== "pending-source-changes") : [] }
    } });
    expect((result as { error?: { code?: string } }).error?.code).not.toBe("AC_UNCLASSIFIED_FAILURE");
    expect(JSON.stringify(result)).not.toContain(input.root);
  } finally { input.cleanup(); }
}, 60_000);

test("CLI projection run check keeps the missing-index unavailable contract", async () => {
  const input = fixture();
  try {
    rmSync(input.dbPath, { force: true });
    trimProjectionFixtureModel(input.root);
    const result = await runCli("projection", ["run", "--request-json", JSON.stringify(projectionCheckRequest(input.root, "projection_request.code_facts_missing"))], input.root);
    expect(result).toMatchObject({ ok: false, error: {
      code: "AC_CODE_FACTS_UNAVAILABLE", reasonCode: "index-missing", retryable: true, action: "rebuild-code-facts"
    } });
    expect((result as { error?: { code?: string } }).error?.code).not.toBe("AC_CODE_FACTS_NOT_READY");
    expect(JSON.stringify(result)).not.toContain(input.root);
  } finally { input.cleanup(); }
}, 60_000);
