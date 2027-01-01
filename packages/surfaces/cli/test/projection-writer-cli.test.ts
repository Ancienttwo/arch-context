import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { jsonSchemaResolver, stableYaml, validateJsonSchema, type Json, type ProjectionPrVerificationV1, type ProjectionPublishRunV1, type ProjectionPublishStatusV1 } from "@archcontext/contracts";
import { ProviderCodeFactsAdapter } from "@archcontext/local-runtime/builtin-code-facts";
import { indexCodeFactsFixture } from "../../../local-runtime/code-facts/builtin-code-facts/test/real-index";
import { MockCodeFactsProvider, declareOptionalCodeFacts } from "@archcontext/local-runtime/test/builtin-code-facts-factories";
import { TestLocalStore } from "@archcontext/local-runtime/test/local-store-factories";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { createStartedDaemon, projectionWriterPaths, runProjectionCheckInvocation, runProjectionVerifyPrCommand } from "@archcontext/local-runtime/runtime-daemon";
import { runCli } from "../src/main";

const REPOSITORY_ROOT = resolve(import.meta.dir, "../../../..");
const schema = (name: string) => JSON.parse(readFileSync(join(REPOSITORY_ROOT, "schemas/runtime", name), "utf8"));
const RUN_SCHEMA = schema("projection-publish-run.schema.json");
const STATUS_SCHEMA = schema("projection-publish-status.schema.json");
const VERIFY_SCHEMA = schema("projection-pr-verification.schema.json");
const resolveSchema = jsonSchemaResolver([RUN_SCHEMA, STATUS_SCHEMA, VERIFY_SCHEMA]);
const CONTRACT_PREFACE = "# App agents\n\nHuman preface line.\n\n";
const TEST_TIMEOUT_MS = process.platform === "win32" ? 240_000 : 120_000;

const ENV = {
  GIT_AUTHOR_NAME: "ArchContext Writer Test",
  GIT_AUTHOR_EMAIL: "writer@example.test",
  GIT_COMMITTER_NAME: "ArchContext Writer Test",
  GIT_COMMITTER_EMAIL: "writer@example.test",
  DO_NOT_TRACK: "1"
};
const previousEnv: Record<string, string | undefined> = {};
let stateRoot = "";

beforeAll(() => {
  stateRoot = mkdtempSync(join(tmpdir(), "archctx-writer-cli-state-"));
  for (const [key, value] of Object.entries({ ...ENV, ARCHCONTEXT_STATE_DIR: stateRoot })) {
    previousEnv[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(stateRoot, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function expectSchema(value: unknown, documentSchema: unknown): void {
  expect(validateJsonSchema(documentSchema as any, value as Json, { resolveSchema }).issues).toEqual([]);
}

function dataOf<T>(envelope: { ok: boolean; requestId: string; data?: unknown }, requestId: string, documentSchema: unknown): T {
  expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
  expect(envelope.requestId).toBe(requestId);
  expectSchema(envelope.data, documentSchema);
  return envelope.data as unknown as T;
}

async function startDaemon() {
  return createStartedDaemon({
    codeFacts: new ProviderCodeFactsAdapter(new MockCodeFactsProvider()),
    codeFactsProviderFactory: () => new MockCodeFactsProvider(),
    localStore: new TestLocalStore()
  });
}

/**
 * A bare origin whose `main` carries one capability with a declared source footprint and its
 * committed repo-harness/v1 documentation, plus a clone the writer runs from.
 */
async function projectedOrigin(daemon: Awaited<ReturnType<typeof startDaemon>>) {
  const root = mkdtempSync(join(tmpdir(), "archctx-writer-cli-"));
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(join(dev, "app/src"), { recursive: true });
  writeFileSync(join(dev, "README.md"), "# writer CLI fixture\n", "utf8");
  writeFileSync(join(dev, "app/src/index.ts"), "export const app = 1;\n", "utf8");
  initializeArchContextModel(dev, "Writer CLI Fixture");
  const config = join(dev, ".archcontext/manifest.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("instructions: false", "instructions: true"));
  declareOptionalCodeFacts(dev);
  rmSync(join(dev, ".archcontext/model/nodes/capability.architecture.context.yaml"), { force: true });
  writeFileSync(join(dev, ".archcontext/model/nodes/capability.app.service.yaml"), stableYaml({
    schemaVersion: "archcontext.node/v2",
    id: "capability.app.service",
    kind: "capability",
    name: "App Service",
    status: "active",
    summary: "Serves the application.",
    source: { include: ["app/**"] },
    extensions: { contractFiles: { agents: "app/AGENTS.md", claude: "app/CLAUDE.md" } }
  }), "utf8");
  // A relation and a flow keep the capability's P1/P2 proofs resolvable, so a source change renders no differently.
  mkdirSync(join(dev, ".archcontext/model/relations"), { recursive: true });
  writeFileSync(join(dev, ".archcontext/model/relations/relation.app-journal.yaml"), stableYaml({
    schemaVersion: "archcontext.relation/v1",
    id: "relation.app-journal",
    kind: "writes",
    source: "capability.app.service",
    target: "capability.app.service",
    intent: "Persist app events"
  }), "utf8");
  mkdirSync(join(dev, ".archcontext/model/flows"), { recursive: true });
  writeFileSync(join(dev, ".archcontext/model/flows/flow.app.yaml"), stableYaml({
    schemaVersion: "archcontext.flow/v1",
    id: "flow.app",
    capabilityId: "capability.app.service",
    name: "app flow",
    applicability: "not-applicable",
    rationale: "The writer fixture only validates projection publishing."
  }), "utf8");
  // A topology node keeps one whole-file (`generated`) target in the repo-harness profile, which
  // otherwise publishes only mixed capability documents.
  writeFileSync(join(dev, ".archcontext/model/nodes/process.app.web.yaml"), stableYaml({
    schemaVersion: "archcontext.node/v2",
    id: "process.app.web",
    kind: "process",
    name: "Web",
    status: "active",
    summary: "Serves the application."
  }), "utf8");
  git(dev, "init", "-q", "-b", "main");
  git(dev, "config", "core.autocrlf", "false");
  git(dev, "add", "-A");
  git(dev, "commit", "-q", "-m", "fixture");
  const contracts = await runCli("agent-context", ["apply", "--approved"], dev, { runtimeClient: daemon });
  expect(contracts.ok, JSON.stringify(contracts)).toBe(true);
  // A human preface above the generated region, so a PR can move human text across the region.
  writeFileSync(join(dev, "app/AGENTS.md"), `${CONTRACT_PREFACE}${readFileSync(join(dev, "app/AGENTS.md"), "utf8")}`, "utf8");
  const baseline = await runCli("docs", ["apply", "--profile", "repo-harness/v1", "--approved"], dev, { runtimeClient: daemon });
  expect(baseline.ok, JSON.stringify(baseline)).toBe(true);
  git(dev, "add", "-A");
  git(dev, "commit", "-q", "-m", "project architecture documentation");
  git(dev, "remote", "add", "origin", origin);
  git(dev, "push", "-q", "origin", "main");
  // Byte-exact checkout regardless of a global core.autocrlf (Windows runners default to true).
  git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, clone);
  return { root, origin, dev, clone };
}

test("retirement keeps CLI check useful and still checks only retained generated agent regions", async () => {
  const daemon = await startDaemon();
  const fixture = await projectedOrigin(daemon);
  try {
    const base = git(fixture.dev, "rev-parse", "HEAD");
    const retirementPlan = await runCli("docs", ["retire"], fixture.dev, { runtimeClient: daemon });
    expect(retirementPlan.ok).toBe(true);
    const retired = await runCli("docs", ["retire", "--approved", "--expected-retirement-digest", (retirementPlan.data as any).retirementDigest], fixture.dev, { runtimeClient: daemon });
    expect(retired.ok, JSON.stringify(retired)).toBe(true);
    git(fixture.dev, "add", "-A");
    git(fixture.dev, "commit", "-qm", "retire static human docs");
    indexCodeFactsFixture(fixture.dev);
    const checked = await runCli("check", ["--base", base], fixture.dev);
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    const data = checked.data as any;
    expect(data.blockingChecks).not.toContain("projection");
    expect(data.verify.checks.projection.data).toMatchObject({ verdict: "touches-non-generated", renderEquivalent: null });
    expect(await runCli("sync", ["--check"], fixture.dev)).toMatchObject({ ok: false, error: { reasonCode: "human-docs-projection-retired" } });
    const retiredSha = git(fixture.dev, "rev-parse", "HEAD");
    const agentPath = join(fixture.dev, "app/AGENTS.md");
    const intact = readFileSync(agentPath, "utf8");
    const edited = intact.replace("Serves the application.", "False generated claim.");
    expect(edited).not.toBe(intact);
    writeFileSync(agentPath, edited);
    git(fixture.dev, "add", "app/AGENTS.md");
    git(fixture.dev, "commit", "-qm", "edit generated region");
    indexCodeFactsFixture(fixture.dev);
    const drifted = await runCli("check", ["--base", retiredSha], fixture.dev);
    expect(drifted.ok, JSON.stringify(drifted)).toBe(true);
    expect((drifted.data as any).blockingChecks).toContain("projection");
    expect((drifted.data as any).verify.checks.projection.data).toMatchObject({ verdict: "generated-only-not-render-equivalent", differingPaths: ["app/AGENTS.md"] });
    const editedSha = git(fixture.dev, "rev-parse", "HEAD");
    writeFileSync(agentPath, intact);
    git(fixture.dev, "add", "app/AGENTS.md");
    git(fixture.dev, "commit", "-qm", "restore canonical region");
    const restored = runProjectionVerifyPrCommand({ cwd: fixture.dev, base: editedSha });
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    expect(restored.data).toMatchObject({ verdict: "generated-only-render-equivalent", renderEquivalent: true });
  } finally {
    await daemon.stop();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("with a committed history row, check, docs drift and complete leave history.md alone in a shallow clone; naming the target there is refused", async () => {
  const daemon = await startDaemon();
  const fixture = await projectedOrigin(daemon);
  const shallow = join(fixture.root, "shallow");
  try {
    git(fixture.dev, "checkout", "-qb", "feature/model-change");
    const modelPath = join(fixture.dev, ".archcontext/model/nodes/capability.app.service.yaml");
    writeFileSync(modelPath, readFileSync(modelPath, "utf8").replace("Serves the application.", "Serves the revised application."));
    git(fixture.dev, "add", ".archcontext/model");
    git(fixture.dev, "commit", "-qm", "change model");
    git(fixture.dev, "push", "-q", "origin", "feature/model-change");
    git(fixture.root, "clone", "-q", "--depth", "1", "--branch", "feature/model-change", "-c", "core.autocrlf=false", `file://${fixture.origin}`, shallow);
    expect(git(shallow, "rev-parse", "--is-shallow-repository")).toBe("true");
    const historyBefore = readFileSync(join(shallow, "docs/architecture/history.md"), "utf8");
    const snapshot = await runCli("projection", ["snapshot", "--json"], shallow, { runtimeClient: daemon });
    expect(snapshot.ok).toBe(true);
    const request = (targets: string[]) => ({ schemaVersion: "archcontext.projection-request/v1", requestId: "projection_request.history_check", profile: "repo-harness/v1", mode: "check", targets, changedPaths: [], expected: (snapshot.data as any).expected });
    const checked = await runCli("projection", ["run", "--request-json", JSON.stringify(request(["agent-context", "architecture-docs"])), "--json"], shallow, { runtimeClient: daemon });
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    // The history row is carried forward: listed like every whole-model row, with nothing to write.
    expect(JSON.stringify((checked.data as any).files)).not.toContain("docs/architecture/history.md");
    expect((checked.data as any).changes.find((change: any) => change.path === "docs/architecture/history.md")).toMatchObject({ outputChanged: false, plannedAction: "none" });
    const drift = await runCli("docs", ["drift", "--profile", "repo-harness/v1"], shallow, { runtimeClient: daemon });
    expect(drift.ok, JSON.stringify(drift)).toBe(true);
    expect(JSON.stringify(drift)).not.toContain("docs/architecture/history.md");
    const completed = await runCli("complete", ["--task", "verify history does not drift"], shallow, { runtimeClient: daemon });
    expect(completed.ok, JSON.stringify(completed)).toBe(true);
    // The model edit stales its module document only; the carried history row adds no drift reason.
    const completedData = completed.data as any;
    expect(completedData.snapshot.projectionDigest).toMatch(/^sha256:/);
    expect(completedData.extensions.projectionDriftGate.reasonCodes).toEqual(["projection-generated-region-stale", "projection-manifest-stale"]);
    expect(readFileSync(join(shallow, "docs/architecture/history.md"), "utf8")).toBe(historyBefore);
    const named = await runCli("projection", ["run", "--request-json", JSON.stringify(request(["agent-context", "architecture-docs", "architecture-history"])), "--json"], shallow, { runtimeClient: daemon });
    expect(named).toMatchObject({ ok: false, error: { reasonCode: "history-shallow-repository" } });
    // A broken history.md cannot be carried forward, so the render reads history; a shallow clone
    // refuses and says why history was read.
    writeFileSync(join(shallow, "docs/architecture/history.md"), `${historyBefore}edited\n`);
    expect(await runCli("docs", ["drift", "--profile", "repo-harness/v1"], shallow, { runtimeClient: daemon }))
      .toMatchObject({ ok: false, error: { reasonCode: "history-shallow-repository", details: { historyReadReason: "history-file-mismatch" } } });
    rmSync(join(shallow, "docs/architecture/history.md"));
    expect(await runCli("projection", ["run", "--request-json", JSON.stringify(request(["agent-context", "architecture-docs"])), "--json"], shallow, { runtimeClient: daemon }))
      .toMatchObject({ ok: false, error: { reasonCode: "history-shallow-repository", details: { historyReadReason: "history-file-missing" } } });

    // In a full clone the same breakage is drift like any generated row's: check plans the write,
    // docs drift names the reason, and the file renders back to its row.
    const historyPath = join(fixture.dev, "docs/architecture/history.md");
    const devSnapshot = async () => ((await runCli("projection", ["snapshot", "--json"], fixture.dev, { runtimeClient: daemon })).data as any).expected;
    for (const [label, breakHistory, action, reasonCode] of [
      ["edited", () => writeFileSync(historyPath, `${historyBefore}edited\n`), "update", "projection-generated-file-manually-edited"],
      ["missing", () => rmSync(historyPath), "create", "projection-file-missing"]
    ] as const) {
      breakHistory();
      const brokenCheck = await runCli("projection", ["run", "--request-json", JSON.stringify({ ...request(["agent-context", "architecture-docs"]), requestId: `projection_request.history_${label}`, expected: await devSnapshot() }), "--json"], fixture.dev, { runtimeClient: daemon });
      expect(brokenCheck.ok, JSON.stringify(brokenCheck)).toBe(true);
      expect((brokenCheck.data as any).files).toContainEqual(expect.objectContaining({ path: "docs/architecture/history.md", action }));
      expect((brokenCheck.data as any).changes.find((change: any) => change.path === "docs/architecture/history.md")).toMatchObject({ plannedAction: action, outputChanged: true, reasonCodes: expect.arrayContaining(["file-bytes-changed"]) });
      const brokenDrift = await runCli("docs", ["drift", "--profile", "repo-harness/v1"], fixture.dev, { runtimeClient: daemon });
      expect((brokenDrift.data as any).drift.diffs).toContainEqual(expect.objectContaining({ path: "docs/architecture/history.md", reasonCode }));
      git(fixture.dev, "checkout", "--", "docs/architecture/history.md");
    }
  } finally {
    await daemon.stop();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("projection publish ends up-to-date for a source-only change and pushes a generated-only commit when the base drifts from its projection; publish-status reports it", async () => {
  const daemon = await startDaemon();
  const fixture = await projectedOrigin(daemon);
  try {
    // A source change inside the declared footprint renders no document differently.
    writeFileSync(join(fixture.dev, "app/src/index.ts"), "export const app = 2;\n", "utf8");
    git(fixture.dev, "commit", "-q", "-am", "change app source");
    git(fixture.dev, "push", "-q", "origin", "main");
    const sourceSha = git(fixture.dev, "rev-parse", "HEAD");

    const history = await runCli("history", ["--format", "mermaid", "--limit", "1", "--json"], fixture.dev);
    expect(history).toMatchObject({ ok: true, data: { schemaVersion: "archcontext.architecture-history-mermaid/v1", head: sourceSha, limit: 1 } });
    expect(await runCli("history", ["--limit", "1001", "--json"], fixture.dev)).toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID" } });
    expect(await runCli("history", ["--offset", "1.5", "--json"], fixture.dev)).toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID" } });
    expect(await runCli("history", ["--ref", "", "--json"], fixture.dev)).toMatchObject({ ok: false, error: { reasonCode: "native-context-ref-unsafe" } });

    const upToDate = dataOf<ProjectionPublishRunV1>(
      await runCli("projection", ["publish", "--publisher", "none", "--json"], fixture.clone, { runtimeClient: daemon }),
      "projection.publish",
      RUN_SCHEMA
    );
    expect(upToDate).toMatchObject({ result: "up-to-date", baseSha: sourceSha, pushed: false, publishedCommit: null, projectionStatus: "noop", files: [] });
    expect(git(fixture.origin, "for-each-ref", "refs/heads/archctx/")).toBe("");
    // The writer worked in its own worktree; the clone the operator runs from is untouched.
    expect(git(fixture.clone, "status", "--porcelain")).toBe("");

    const noop = dataOf<ProjectionPublishRunV1>(
      await runCli("projection", ["publish", "--publisher", "none"], fixture.clone, { runtimeClient: daemon }),
      "projection.publish",
      RUN_SCHEMA
    );
    expect(noop).toMatchObject({ result: "already-processed", baseSha: sourceSha, pushed: false, publishedCommit: null });

    const status = dataOf<ProjectionPublishStatusV1>(
      await runCli("projection", ["publish-status", "--json"], fixture.clone, { runtimeClient: daemon }),
      "projection.publish-status",
      STATUS_SCHEMA
    );
    expect(status).toMatchObject({
      remote: "origin",
      base: "main",
      branch: "archctx/projection",
      worktreePath: projectionWriterPaths(fixture.clone, "origin", "main").worktree,
      running: null,
      lastProcessedSha: sourceSha,
      lastSuccessfulSha: sourceSha,
      lastRun: { result: "already-processed" }
    });

    // A base whose committed output no longer matches its render is published as one generated-only commit.
    const committedManifest = JSON.parse(readFileSync(join(fixture.dev, "docs/architecture/.projection-manifest.json"), "utf8"));
    const generatedRow = Object.values(committedManifest.targets as Record<string, { path: string; ownership: string }>).find((row) => row.ownership === "generated");
    if (!generatedRow) throw new Error("the fixture manifest has no whole-file generated target");
    git(fixture.dev, "rm", "-q", generatedRow.path);
    git(fixture.dev, "commit", "-q", "-m", "delete a generated document");
    git(fixture.dev, "push", "-q", "origin", "main");
    const baseSha = git(fixture.dev, "rev-parse", "HEAD");
    git(fixture.clone, "fetch", "-q", "origin");
    git(fixture.clone, "checkout", "-q", "--detach", "origin/main");

    const published = dataOf<ProjectionPublishRunV1>(
      await runCli("projection", ["publish", "--publisher", "none", "--json"], fixture.clone, { runtimeClient: daemon }),
      "projection.publish",
      RUN_SCHEMA
    );
    expect(published).toMatchObject({ result: "published", baseSha, pushed: true, publisher: "none", pullRequest: null, branch: "archctx/projection", projectionStatus: "applied", iterations: 1 });
    const tip = git(fixture.origin, "rev-parse", "refs/heads/archctx/projection");
    expect(published.publishedCommit).toBe(tip);
    expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, baseSha]);
    const touched = git(fixture.origin, "diff-tree", "--no-commit-id", "--name-only", "-r", tip).split("\n").filter(Boolean).sort();
    expect(touched.length).toBeGreaterThan(0);
    expect(touched).toEqual(published.files);
    expect(touched.every((path) => path.startsWith("docs/architecture/"))).toBe(true);
    expect(git(fixture.origin, "rev-parse", "refs/heads/main")).toBe(baseSha);

    const again = dataOf<ProjectionPublishRunV1>(
      await runCli("projection", ["publish", "--publisher", "none"], fixture.clone, { runtimeClient: daemon }),
      "projection.publish",
      RUN_SCHEMA
    );
    expect(again).toMatchObject({ result: "already-processed", baseSha, pushed: false, publishedCommit: tip });
    expect(git(fixture.origin, "rev-parse", "refs/heads/archctx/projection")).toBe(tip);

    // verify-pr on the writer's own branch: generated-only and render-equivalent.
    git(fixture.clone, "fetch", "-q", "origin", "+refs/heads/archctx/projection:refs/remotes/origin/archctx/projection");
    git(fixture.clone, "checkout", "-q", "--detach", "origin/archctx/projection");
    const verified = dataOf<ProjectionPrVerificationV1>(
      await runCli("projection", ["verify-pr", "--base", "origin/main", "--json"], fixture.clone),
      "projection.verify-pr",
      VERIFY_SCHEMA
    );
    expect(verified).toMatchObject({
      verdict: "generated-only-render-equivalent",
      baseSha,
      headSha: tip,
      mergeBase: baseSha,
      changedPaths: touched,
      nonGeneratedPaths: [],
      generatedOnly: true,
      renderEquivalent: true,
      differingPaths: [],
      humanEditedPaths: [],
      projectionStatus: "noop"
    });

    // Each case below is one commit on top of the writer branch, verified, then dropped.
    const verifyCase = async (edit: () => void): Promise<{ verification: ProjectionPrVerificationV1; checks: number }> => {
      git(fixture.clone, "checkout", "-q", "--detach", "origin/archctx/projection");
      edit();
      git(fixture.clone, "add", "-A");
      git(fixture.clone, "commit", "-q", "-m", "pull request edit");
      const verification = dataOf<ProjectionPrVerificationV1>(
        await runCli("projection", ["verify-pr", "--base", "origin/main"], fixture.clone),
        "projection.verify-pr",
        VERIFY_SCHEMA
      );
      let checks = 0;
      const injected = runProjectionVerifyPrCommand({ cwd: fixture.clone, base: "origin/main", check: (request, root) => { checks += 1; return runProjectionCheckInvocation(request, root); } });
      expect(injected.data, JSON.stringify(injected)).toEqual(verification as unknown as Json);
      return { verification, checks };
    };
    const contractPath = "app/AGENTS.md";
    const contractBody = readFileSync(join(fixture.clone, contractPath), "utf8");
    expect(contractBody).toContain("<!-- BEGIN ARCHCONTEXT AGENT CONTEXT");

    // Text outside an agent-context region is human text: never rendered, never generated-only.
    const contractOutside = await verifyCase(() => writeFileSync(join(fixture.clone, contractPath), `${contractBody}\nHuman note for agents.\n`, "utf8"));
    expect(contractOutside.verification).toMatchObject({ verdict: "touches-non-generated", humanEditedPaths: [contractPath], renderEquivalent: null, generatedOnly: false });
    expect(contractOutside.verification.nonGeneratedPaths).toContain(contractPath);
    expect(contractOutside.checks).toBe(0);

    // Moving a human line from above the region to below it is a human edit, not a no-op.
    expect(contractBody.startsWith(CONTRACT_PREFACE)).toBe(true);
    const contractMoved = await verifyCase(() => writeFileSync(join(fixture.clone, contractPath), `${contractBody.slice(CONTRACT_PREFACE.length)}${CONTRACT_PREFACE}`, "utf8"));
    expect(contractMoved.verification).toMatchObject({ verdict: "touches-non-generated", humanEditedPaths: [contractPath] });
    expect(contractMoved.checks).toBe(0);

    // A whole-file target whose manifest row HEAD drops is generated only if HEAD deletes it; a
    // rewrite is never rendered at HEAD, so it is non-generated.
    const manifestPath = "docs/architecture/.projection-manifest.json";
    const manifest = JSON.parse(readFileSync(join(fixture.clone, manifestPath), "utf8"));
    const wholeRow = Object.entries(manifest.targets as Record<string, { path: string; ownership: string }>).find(([, row]) => row.ownership === "generated");
    if (!wholeRow) throw new Error("the fixture manifest has no whole-file generated target");
    const [wholeId, { path: wholePath }] = wholeRow;
    const orphanRewrite = await verifyCase(() => {
      delete manifest.targets[wholeId];
      writeFileSync(join(fixture.clone, manifestPath), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      writeFileSync(join(fixture.clone, wholePath), `${readFileSync(join(fixture.clone, wholePath), "utf8")}\n%% rewritten by hand\n`, "utf8");
    });
    expect(orphanRewrite.verification).toMatchObject({ verdict: "touches-non-generated", nonGeneratedPaths: [wholePath], humanEditedPaths: [], renderEquivalent: null });
    expect(orphanRewrite.checks).toBe(0);

    // A change inside the agent-context region is checked against its manifest row by `projection check`.
    const regionStart = contractBody.indexOf("\n", contractBody.indexOf("<!-- BEGIN ARCHCONTEXT AGENT CONTEXT")) + 1;
    const contractInside = await verifyCase(() => writeFileSync(join(fixture.clone, contractPath), `${contractBody.slice(0, regionStart)}Injected claim.\n${contractBody.slice(regionStart)}`, "utf8"));
    expect(contractInside.verification).toMatchObject({ verdict: "generated-only-not-render-equivalent", humanEditedPaths: [], nonGeneratedPaths: [], renderEquivalent: false });
    expect(contractInside.verification.differingPaths).toContain(contractPath);

    // A hand-written document under docs/architecture/ that no target renders is not generated.
    const policy = await verifyCase(() => writeFileSync(join(fixture.clone, "docs/architecture/script-surface-policy.md"), "# Script surface policy\n\nHand-written.\n", "utf8"));
    expect(policy.verification).toMatchObject({ verdict: "touches-non-generated", nonGeneratedPaths: ["docs/architecture/script-surface-policy.md"], humanEditedPaths: [], renderEquivalent: null });
    expect(policy.checks).toBe(0);

    // Human text outside the generated regions of a mixed document is a human edit.
    const mixedPath = git(fixture.clone, "ls-files", "docs/architecture").split("\n")
      .find((path) => path.endsWith(".md") && readFileSync(join(fixture.clone, path), "utf8").includes("<!-- BEGIN ARCHCONTEXT:generated"));
    if (!mixedPath) throw new Error("the fixture projection has no document with a generated region");
    const mixedHuman = await verifyCase(() => writeFileSync(join(fixture.clone, mixedPath), `${readFileSync(join(fixture.clone, mixedPath), "utf8")}\nHuman appendix.\n`, "utf8"));
    expect(mixedHuman.verification).toMatchObject({ verdict: "touches-non-generated", humanEditedPaths: [mixedPath], renderEquivalent: null });
    expect(mixedHuman.checks).toBe(0);

    // Deleting a mixed document is conservative: a human edit, never rendered.
    const mixedDeleted = await verifyCase(() => rmSync(join(fixture.clone, mixedPath)));
    expect(mixedDeleted.verification).toMatchObject({ verdict: "touches-non-generated", humanEditedPaths: [mixedPath] });
    expect(mixedDeleted.checks).toBe(0);
    git(fixture.clone, "checkout", "-q", "--detach", "origin/archctx/projection");

    // A hand edit inside a generated region is generated-only but not what the projection renders.
    const edited = git(fixture.clone, "ls-files", "docs/architecture").split("\n")
      .find((path) => path.endsWith(".md") && readFileSync(join(fixture.clone, path), "utf8").includes("<!-- BEGIN ARCHCONTEXT:generated"));
    if (!edited) throw new Error("the fixture projection has no document with a generated region");
    const body = readFileSync(join(fixture.clone, edited), "utf8");
    const marker = body.indexOf("\n", body.indexOf("<!-- BEGIN ARCHCONTEXT:generated"));
    writeFileSync(join(fixture.clone, edited), `${body.slice(0, marker + 1)}Hand-written claim.\n${body.slice(marker + 1)}`, "utf8");
    git(fixture.clone, "commit", "-q", "-am", "hand edit a generated region");
    const handEdited = dataOf<ProjectionPrVerificationV1>(
      await runCli("projection", ["verify-pr", "--base", "origin/main"], fixture.clone),
      "projection.verify-pr",
      VERIFY_SCHEMA
    );
    expect(handEdited).toMatchObject({ verdict: "generated-only-not-render-equivalent", generatedOnly: true, renderEquivalent: false, nonGeneratedPaths: [], humanEditedPaths: [] });
    expect(handEdited.differingPaths).toContain(edited);

    // A source path in the diff is answered from the diff alone; the check is never invoked.
    writeFileSync(join(fixture.clone, "app/src/index.ts"), "export const app = 3;\n", "utf8");
    git(fixture.clone, "commit", "-q", "-am", "smuggle a source change");
    const smuggled = dataOf<ProjectionPrVerificationV1>(
      await runCli("projection", ["verify-pr", "--base", "origin/main"], fixture.clone),
      "projection.verify-pr",
      VERIFY_SCHEMA
    );
    expect(smuggled).toMatchObject({ verdict: "touches-non-generated", nonGeneratedPaths: ["app/src/index.ts"], generatedOnly: false, renderEquivalent: null, projectionStatus: null });
    let checks = 0;
    const injected = runProjectionVerifyPrCommand({ cwd: fixture.clone, base: "origin/main", check: () => { checks += 1; throw new Error("verify-pr rendered a diff that touches source"); } });
    expect((injected.data as any)?.verdict, JSON.stringify(injected)).toBe("touches-non-generated");
    expect(checks).toBe(0);

    // A dirty tracked worktree is refused; an empty diff is no-changes.
    writeFileSync(join(fixture.clone, "README.md"), "# dirty\n", "utf8");
    const dirty = await runCli("projection", ["verify-pr", "--base", "origin/main"], fixture.clone);
    expect(dirty).toMatchObject({ ok: false, requestId: "projection.verify-pr", error: { code: "AC_PRECONDITION_FAILED", reasonCode: "projection-verify-pr-worktree-dirty" } });
    git(fixture.clone, "checkout", "-q", "--", "README.md");
    git(fixture.clone, "checkout", "-q", "--detach", "origin/main");
    const empty = dataOf<ProjectionPrVerificationV1>(
      await runCli("projection", ["verify-pr", "--base", "origin/main"], fixture.clone),
      "projection.verify-pr",
      VERIFY_SCHEMA
    );
    expect(empty).toMatchObject({ verdict: "no-changes", changedPaths: [], generatedOnly: false, renderEquivalent: null, headSha: baseSha });
  } finally {
    await daemon.stop();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("projection publish --base-sha pins a one-shot publish and refuses stale, malformed or follow inputs", async () => {
  const daemon = await startDaemon();
  const fixture = await projectedOrigin(daemon);
  const unreachable = new Proxy({}, { get: () => () => { throw new Error("refused pin reached the runtime"); } }) as any;
  try {
    // The base lacks its history.md, so the pinned publish has a generated output to restore.
    git(fixture.dev, "rm", "-q", "docs/architecture/history.md");
    git(fixture.dev, "commit", "-qm", "remove history for pinned publish");
    git(fixture.dev, "push", "-q", "origin", "main");
    const baseSha = git(fixture.dev, "rev-parse", "HEAD");
    const expectedBaseSha = "0".repeat(40);
    const refused = await runCli("projection", ["publish", "--base-sha", expectedBaseSha, "--publisher", "none"], fixture.clone, { runtimeClient: unreachable });
    expect(refused).toMatchObject({ ok: false, error: { code: "AC_PRECONDITION_FAILED", reasonCode: "projection-writer-base-moved", retryable: true, details: { expectedBaseSha, actualBaseSha: baseSha } }, data: { result: "failed", pushed: false, iterations: 1 } });
    expectSchema(refused.data, RUN_SCHEMA);
    expect(git(fixture.origin, "for-each-ref", "refs/heads/archctx/")).toBe("");

    const failedStatus = dataOf<ProjectionPublishStatusV1>(await runCli("projection", ["publish-status"], fixture.clone), "projection.publish-status", STATUS_SCHEMA);
    expect(failedStatus.lastRun).toEqual(refused.data);

    const run = dataOf<ProjectionPublishRunV1>(
      await runCli("projection", ["publish", "--base-sha", baseSha, "--publisher", "none", "--json"], fixture.clone, { runtimeClient: daemon }),
      "projection.publish", RUN_SCHEMA
    );
    // The apply names the history target and writes history.md through its ChangeSet.
    expect(run).toMatchObject({ result: "published", baseSha, pushed: true, iterations: 1, files: ["docs/architecture/history.md"] });
    const tip = git(fixture.origin, "rev-parse", "refs/heads/archctx/projection");
    expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, baseSha]);
    const status = dataOf<ProjectionPublishStatusV1>(await runCli("projection", ["publish-status"], fixture.clone), "projection.publish-status", STATUS_SCHEMA);
    expect(status.lastRun?.baseSha).toBe(baseSha);

    for (const value of ["abc", "A".repeat(40), "a".repeat(41), "a".repeat(64)]) {
      expect(await runCli("projection", ["publish", "--base-sha", value, "--publisher", "none"], fixture.clone, { runtimeClient: unreachable }))
        .toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID", reasonCode: "projection-writer-input-invalid" } });
    }
    expect(await runCli("projection", ["publish", "--base-sha", baseSha, "--follow"], fixture.clone, { runtimeClient: unreachable }))
      .toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID", reasonCode: "cli-input-invalid", message: "projection publish --base-sha cannot be used with --follow" } });
    for (const subcommand of ["publish-status", "verify-pr"]) {
      expect(await runCli("projection", [subcommand, "--base-sha", baseSha], fixture.clone, { runtimeClient: unreachable }))
        .toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID", message: `projection ${subcommand} does not recognize the flag --base-sha` } });
    }
    const help = await runCli("projection", ["publish", "--help"], fixture.clone, { runtimeClient: unreachable });
    expect((help.data as any).usage).toContain("[--base-sha <sha>]");
    expect((help.data as any).options["--base-sha <sha>"]).toContain("projection-writer-base-moved");
    expect(git(fixture.origin, "rev-parse", "refs/heads/archctx/projection")).toBe(tip);
  } finally {
    await daemon.stop();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("projection publish, publish-status and verify-pr refuse bad arguments before any Git or network work", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "archctx-writer-cli-args-"));
  const unreachable = new Proxy({}, { get: () => () => { throw new Error("argument errors reached the runtime"); } }) as any;
  try {
    for (const [args, requestId] of [
      [["publish", "--publisher", "carrier-pigeon"], "projection.publish"],
      [["publish", "--publisher", "command"], "projection.publish"],
      [["publish", "--publisher-command", "/bin/true"], "projection.publish"],
      [["publish", "--interval", "300"], "projection.publish"],
      [["publish", "--follow", "--interval", "5"], "projection.publish"],
      [["publish", "--follow"], "projection.publish"],
      [["publish", "stray"], "projection.publish"],
      [["publish-status", "stray"], "projection.publish-status"],
      [["verify-pr"], "projection.verify-pr"]
    ] as const) {
      const refused = await runCli("projection", [...args], cwd, { runtimeClient: unreachable });
      expect(refused, args.join(" ")).toMatchObject({ ok: false, requestId, error: { code: "AC_SCHEMA_INVALID" } });
    }
    // Flags of one writer subcommand are not accepted by another.
    expect(await runCli("projection", ["verify-pr", "--base", "main", "--branch", "archctx/x"], cwd)).toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID" } });
    expect(await runCli("projection", ["publish-status", "--publisher", "none"], cwd)).toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID" } });
    for (const subcommand of ["publish", "publish-status", "verify-pr"]) {
      const help = await runCli("projection", [subcommand, "--help"], cwd, { runtimeClient: unreachable });
      expect(help.ok, subcommand).toBe(true);
      expect((help.data as any).usage, subcommand).toContain(`archctx projection ${subcommand}`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
