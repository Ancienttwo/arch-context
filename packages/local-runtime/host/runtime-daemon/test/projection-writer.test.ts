import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { jsonSchemaResolver, okEnvelope, validateJsonSchema, type Json, type JsonEnvelope, type ProjectionPublishRunV1, type ProjectionPublishStatusV1, type ProjectionRequestV1 } from "@archcontext/contracts";
import { publicOperationErrorEnvelope } from "../src/public-operation-failure";

function createPrivateControlFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { encoding: "utf8", mode: 0o600 });
}
import { failureEnvelope, knownFailure } from "@archcontext/contracts";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { indexCodeFactsFixture } from "../../../code-facts/builtin-code-facts/test/real-index";
import { declareOptionalCodeFacts } from "@archcontext/local-runtime/test/builtin-code-facts-factories";
import {
  PROJECTION_PR_BODY_MARKER,
  createCommandProjectionPublisher,
  createGhProjectionPublisher,
  createNoneProjectionPublisher,
  projectionWriterPaths,
  runProjectionPublishCommand,
  runProjectionPublishFollow,
  runProjectionPublishStatusCommand,
  runProjectionVerifyPrCommand,
  type ProjectionPublisherExec,
  type ProjectionPublisherInput,
  type ProjectionPublisherPort,
  type ProjectionWriterApplyPort
} from "../src/projection-writer";

const SCHEMAS = join(import.meta.dir, "../../../../../schemas/runtime");
const RUN_SCHEMA = JSON.parse(readFileSync(join(SCHEMAS, "projection-publish-run.schema.json"), "utf8"));
const STATUS_SCHEMA = JSON.parse(readFileSync(join(SCHEMAS, "projection-publish-status.schema.json"), "utf8"));
const resolveSchema = jsonSchemaResolver([RUN_SCHEMA, STATUS_SCHEMA]);

function expectSchema(schema: unknown, value: unknown): void {
  expect(validateJsonSchema(schema as any, value as Json, { resolveSchema }).issues).toEqual([]);
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "ArchContext Writer Test",
  GIT_AUTHOR_EMAIL: "writer@example.test",
  GIT_COMMITTER_NAME: "ArchContext Writer Test",
  GIT_COMMITTER_EMAIL: "writer@example.test"
};
const previousEnv: Record<string, string | undefined> = {};
const roots: string[] = [];

/**
 * Every test in this file builds real Git fixtures (a bare origin, a dev checkout, a clone and an
 * owned worktree) and drives full publish runs through them. One publish run makes about 50 git
 * spawns, and a Windows spawn costs about 85 ms against about 11 ms on macOS, so the file costs
 * about 70 s on macOS and about 180 s on Windows. A test's budget is a failure deadline, not a
 * performance assertion, so give it several times the real cost: it only has to fire for a hang.
 *
 * Keep it generous. When a budget fires, Bun reports a timeout and lets the abandoned test body keep
 * running. That body then races the next test for the fixture's Git remotes and the writer's OS
 * lock, and the damage surfaces as a confusing assertion failure somewhere else. That is exactly how
 * #489 was reported: a 30 s per-test budget against ~26 s of real Windows work.
 *
 * 17 of these tests used to inherit Bun's 5 s default here: only the two tests below carried an
 * explicit 30 s budget, and CI hid the gap with `bun test --timeout 60000`. On Windows that default
 * made those 17 fail outright, so this file now sets one budget for every test in it and no longer
 * depends on how it happens to be invoked.
 */
setDefaultTimeout(process.platform === "win32" ? 180_000 : 60_000);

beforeAll(() => {
  for (const [key, value] of Object.entries({ ...IDENTITY, DO_NOT_TRACK: "1" })) {
    previousEnv[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface WriterFixture {
  root: string;
  origin: string;
  /** The developer checkout that pushes base commits. */
  dev: string;
  /** The checkout the writer is started from. */
  clone: string;
  env: Record<string, string>;
}

/** A bare origin with `main`, a developer checkout and a separate clone the writer runs from. */
function writerFixture(): WriterFixture {
  const root = mkdtempSync(join(tmpdir(), "archctx-projection-writer-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(join(dev, "app/src"), { recursive: true });
  writeFileSync(join(dev, "README.md"), "# writer fixture\n", "utf8");
  writeFileSync(join(dev, "app/src/index.ts"), "export const app = 1;\n", "utf8");
  initializeArchContextModel(dev, "Writer Fixture");
  declareOptionalCodeFacts(dev);
  git(dev, "init", "-q", "-b", "main");
  git(dev, "config", "core.autocrlf", "false");
  git(dev, "add", "-A");
  git(dev, "commit", "-q", "-m", "fixture");
  git(dev, "remote", "add", "origin", origin);
  git(dev, "push", "-q", "origin", "main");
  // Byte-exact checkout regardless of a global core.autocrlf (Windows runners default to true).
  git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, clone);
  return { root, origin, dev, clone, env: { ARCHCONTEXT_STATE_DIR: join(root, "state") } };
}

function pushBaseCommit(fixture: WriterFixture, body: string): string {
  writeFileSync(join(fixture.dev, "app/src/index.ts"), body, "utf8");
  git(fixture.dev, "commit", "-q", "-am", "base change");
  git(fixture.dev, "push", "-q", "origin", "main");
  return git(fixture.dev, "rev-parse", "HEAD");
}

function originRef(fixture: WriterFixture, ref: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--verify", "-q", ref], { cwd: fixture.origin, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** A fake apply: writes owned outputs into the worktree and reports them like ProjectionResultV3. */
function fakeApply(write: (worktree: string, request: ProjectionRequestV1, call: number) => { status?: string; files?: Record<string, string | null>; reported?: string[]; humanActions?: unknown[] } | JsonEnvelope) {
  const calls: { worktree: string; request: ProjectionRequestV1 }[] = [];
  const apply: ProjectionWriterApplyPort = async (worktree, request) => {
    calls.push({ worktree, request });
    const outcome = write(worktree, request, calls.length);
    if ("schemaVersion" in outcome && (outcome as JsonEnvelope).schemaVersion === "archcontext.envelope/v1") return outcome as JsonEnvelope;
    const plan = outcome as { status?: string; files?: Record<string, string | null>; reported?: string[]; humanActions?: unknown[] };
    for (const [path, body] of Object.entries(plan.files ?? {})) {
      const absolute = join(worktree, path);
      if (body === null) rmSync(absolute, { force: true });
      else {
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, body, "utf8");
      }
    }
    const reported = plan.reported ?? Object.keys(plan.files ?? {});
    return okEnvelope("projection.run", {
      schemaVersion: "archcontext.projection-result/v4",
      requestId: request.requestId,
      status: plan.status ?? (reported.length > 0 ? "applied" : "noop"),
      files: reported.map((path) => ({ path, action: "update" })),
      humanActions: plan.humanActions ?? []
    } as unknown as Json);
  };
  return { apply, calls };
}

function recordingPublisher(kind: "gh" | "command" = "gh", fail: () => boolean = () => false) {
  const calls: (ProjectionPublisherInput & { body: string })[] = [];
  const publisher: ProjectionPublisherPort = {
    kind,
    async ensurePullRequest(input) {
      calls.push({ ...input, body: readFileSync(input.bodyFile, "utf8") });
      if (fail()) throw new Error("publisher unavailable");
      return { url: "https://example.test/pull/7", number: 7 };
    }
  };
  return { publisher, calls };
}

function runOf(envelope: JsonEnvelope): ProjectionPublishRunV1 {
  expect(envelope.requestId).toBe("projection.publish");
  expectSchema(RUN_SCHEMA, envelope.data);
  const run = envelope.data as unknown as ProjectionPublishRunV1;
  // Every result except failed is an ok envelope; failed carries the run's own error code.
  expect(envelope.ok).toBe(run.result !== "failed");
  if (run.result === "failed") expect(envelope.error?.code).toBe(run.error!.code as any);
  return run;
}

function statusOf(envelope: JsonEnvelope): ProjectionPublishStatusV1 {
  expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
  expect(envelope.requestId).toBe("projection.publish-status");
  expectSchema(STATUS_SCHEMA, envelope.data);
  return envelope.data as unknown as ProjectionPublishStatusV1;
}

function changedFiles(fixture: WriterFixture, commit: string): string[] {
  return git(fixture.origin, "diff-tree", "--no-commit-id", "--name-only", "-r", commit).split("\n").filter(Boolean).sort();
}

test("the writer publishes the history.md its apply wrote, and verify-pr classifies it from its manifest row", async () => {
  const fixture = writerFixture();
  const manifest = `${JSON.stringify({ targets: { "projection_target.architecture.history": { path: "docs/architecture/history.md", ownership: "generated" } } })}\n`;
  const { apply } = fakeApply(() => ({ files: { "docs/architecture/.projection-manifest.json": manifest, "docs/architecture/history.md": "# history\n" } }));
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: recordingPublisher().publisher, apply, env: fixture.env }));
  expect(run.files).toEqual(["docs/architecture/.projection-manifest.json", "docs/architecture/history.md"]);
  git(fixture.clone, "fetch", "-q", "origin");
  git(fixture.clone, "checkout", "-q", "-b", "test-history", "origin/archctx/projection");
  const checkedTargets: string[][] = [];
  const check = (files: { path: string; action: string }[]) => (request: ProjectionRequestV1) => {
    checkedTargets.push([...request.targets]);
    return okEnvelope("projection.run", { status: files.length === 0 ? "noop" : "planned", files } as unknown as Json);
  };
  expect(runProjectionVerifyPrCommand({ cwd: fixture.clone, base: "origin/main", check: check([]) }).data).toMatchObject({ verdict: "generated-only-render-equivalent", differingPaths: [] });
  expect(checkedTargets).toEqual([["agent-context", "architecture-docs", "architecture-history"]]);
  expect(runProjectionVerifyPrCommand({ cwd: fixture.clone, base: "origin/main", check: check([{ path: "docs/architecture/history.md", action: "update" }]) }).data)
    .toMatchObject({ generatedOnly: true, renderEquivalent: false, differingPaths: ["docs/architecture/history.md"] });
});

test("first run publishes one generated-only commit on the base tip; the same SHA is then already processed", async () => {
  const fixture = writerFixture();
  const baseSha = git(fixture.dev, "rev-parse", "HEAD");
  const { apply, calls } = fakeApply((_worktree, request) => ({ files: { "docs/architecture/overview.md": `# overview for ${request.expected.headSha}\n` } }));
  const { publisher, calls: published } = recordingPublisher();

  const first = await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env });
  expect(first.ok, JSON.stringify(first)).toBe(true);
  const run = runOf(first);
  expect(run).toMatchObject({ result: "published", remote: "origin", base: "main", branch: "archctx/projection", baseSha, pushed: true, publisher: "gh", files: ["docs/architecture/overview.md"], projectionStatus: "applied", error: null, iterations: 1, pullRequest: { url: "https://example.test/pull/7", number: 7 } });

  const tip = originRef(fixture, "refs/heads/archctx/projection");
  expect(tip).toBe(run.publishedCommit);
  expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip!).split(" ")).toEqual([tip!, baseSha]);
  expect(changedFiles(fixture, tip!)).toEqual(["docs/architecture/overview.md"]);
  expect(git(fixture.origin, "log", "-1", "--format=%B", tip!)).toContain(`Archctx-Projection-Source: ${baseSha}`);
  // main never moves.
  expect(originRef(fixture, "refs/heads/main")).toBe(baseSha);

  // The apply ran in the owned worktree with a protocol apply request bound to the base tip.
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.worktree).toBe(paths.worktree);
  expect(calls[0]!.request).toMatchObject({ mode: "apply", profile: "repo-harness/v1", targets: ["agent-context", "architecture-docs", "architecture-history"], changedPaths: [], expected: { headSha: baseSha } });
  expect(calls[0]!.request.acceptObservedMajorChange).toBeUndefined();

  // The publisher got the run's inputs and a paths-only body.
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({ worktree: paths.worktree, remote: "origin", base: "main", branch: "archctx/projection", baseSha, commitSha: tip });
  expect(published[0]!.title).toBe(`chore(projection): refresh generated architecture outputs for main@${baseSha.slice(0, 12)}`);
  expect(published[0]!.body).toContain(PROJECTION_PR_BODY_MARKER);
  expect(published[0]!.body).toContain("`docs/architecture/overview.md`");
  expect(published[0]!.body).toContain("archctx projection verify-pr --base main");
  expect(published[0]!.body).not.toContain("# overview");
  expect(existsSync(published[0]!.bodyFile)).toBe(false);

  const again = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(again).toMatchObject({ result: "already-processed", baseSha, pushed: false, publishedCommit: tip });
  expect(calls).toHaveLength(1);
  expect(published).toHaveLength(1);
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBe(tip);

  // A third run is still a no-op: an already-processed run does not reopen the SHA.
  expect(runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env })).result).toBe("already-processed");
  expect(calls).toHaveLength(1);

  expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env }))).toMatchObject({
    schemaVersion: "archcontext.projection-publish-status/v1",
    remote: "origin",
    base: "main",
    branch: "archctx/projection",
    worktreePath: paths.worktree,
    running: null,
    lastProcessedSha: baseSha,
    lastSuccessfulSha: baseSha,
    lastRun: { result: "already-processed", baseSha }
  });
  // State and lock are private and the lock is released.
  expect(readFileSync(paths.state, "utf8")).toContain("archcontext.projection-writer-state/v1");
  expect(existsSync(paths.lock)).toBe(false);
});

test("a pinned base publishes exactly that commit and reuses success only for the matching SHA", async () => {
  const fixture = writerFixture();
  const baseSha = git(fixture.dev, "rev-parse", "HEAD");
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# pinned overview\n" } }));
  const publisher = recordingPublisher();
  const options = { cwd: fixture.clone, baseSha, publisher: publisher.publisher, apply, env: fixture.env };
  const run = runOf(await runProjectionPublishCommand(options));
  expect(run).toMatchObject({ result: "published", baseSha, pushed: true, iterations: 1 });
  const tip = originRef(fixture, "refs/heads/archctx/projection")!;
  expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, baseSha]);
  expect(calls[0]!.request.expected.headSha).toBe(baseSha);
  expect(runOf(await runProjectionPublishCommand(options))).toMatchObject({ result: "already-processed", baseSha, pushed: false, publishedCommit: tip });
  expect(calls).toHaveLength(1);
  expect(publisher.calls).toHaveLength(1);
});

for (const prior of ["fresh", "cached", "pending"] as const) {
  test(`a mismatched pinned base stops before apply, commit or ${prior} reuse`, async () => {
    const fixture = writerFixture();
    const actualBaseSha = git(fixture.dev, "rev-parse", "HEAD");
    const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
    let publisherFails = prior === "pending";
    const publisher = recordingPublisher("gh", () => publisherFails);
    const options = { cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env };
    const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
    if (prior !== "fresh") {
      expect(runOf(await runProjectionPublishCommand(options)).result).toBe(prior === "cached" ? "published" : "failed");
    }
    publisherFails = false;
    const previousHead = existsSync(paths.worktree) ? git(paths.worktree, "rev-parse", "HEAD") : null;
    const previousTip = originRef(fixture, "refs/heads/archctx/projection");
    const applyCount = calls.length;
    const publisherCount = publisher.calls.length;
    const expectedBaseSha = "0".repeat(40);
    const result = await runProjectionPublishCommand({ ...options, baseSha: expectedBaseSha });
    const error = { code: "AC_PRECONDITION_FAILED", reasonCode: "projection-writer-base-moved", retryable: true, details: { expectedBaseSha, actualBaseSha } };
    expect(result.error).toMatchObject(error);
    const run = runOf(result);
    expect(run).toMatchObject({ result: "failed", baseSha: actualBaseSha, iterations: 1, pushed: false, publishedCommit: null, projectionStatus: null, error });
    expect(calls).toHaveLength(applyCount);
    expect(publisher.calls).toHaveLength(publisherCount);
    expect(originRef(fixture, "refs/heads/archctx/projection")).toBe(previousTip);
    expect(existsSync(paths.worktree) ? git(paths.worktree, "rev-parse", "HEAD") : null).toBe(previousHead);
    expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).lastRun).toEqual(run);
    expect(runOf(await runProjectionPublishCommand({ ...options, baseSha: actualBaseSha })).result).toBe(prior === "cached" ? "already-processed" : "published");
  });
}

for (const projectionStatus of ["applied", "noop"] as const) {
  for (const movement of ["advance", "delete"] as const) {
    test(`a pinned ${projectionStatus} run stops at its fence when the base ${movement}s`, async () => {
      const fixture = writerFixture();
      const expectedBaseSha = git(fixture.dev, "rev-parse", "HEAD");
      let actualBaseSha: string | null = null;
      const { apply, calls } = fakeApply(() => {
        if (movement === "advance") actualBaseSha = pushBaseCommit(fixture, "export const app = 2;\n");
        else git(fixture.origin, "update-ref", "-d", "refs/heads/main");
        return projectionStatus === "noop" ? { status: "noop" } : { files: { "docs/architecture/overview.md": "# stale overview\n" } };
      });
      const publisher = recordingPublisher();
      const result = await runProjectionPublishCommand({ cwd: fixture.clone, baseSha: expectedBaseSha, publisher: publisher.publisher, apply, env: fixture.env });
      const run = runOf(result);
      expect(run).toMatchObject({ result: "failed", baseSha: expectedBaseSha, iterations: 1, pushed: false, publishedCommit: null, projectionStatus });
      if (movement === "advance") {
        const error = { code: "AC_PRECONDITION_FAILED", reasonCode: "projection-writer-base-moved", retryable: true, details: { expectedBaseSha, actualBaseSha } };
        expect(result.error).toMatchObject(error);
        expect(run.error).toMatchObject(error);
      } else {
        expect(run.error).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "projection-writer-base-missing" });
      }
      expect(calls).toHaveLength(1);
      expect(publisher.calls).toHaveLength(0);
      expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
      expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).lastSuccessfulSha).toBeNull();
    });
  }
}

test("invalid pinned base SHAs are rejected before any writer state or apply", async () => {
  const fixture = writerFixture();
  const { apply, calls } = fakeApply(() => ({ status: "noop" }));
  for (const baseSha of ["", "abc", "A".repeat(40), "a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(64), "a".repeat(65), `${"a".repeat(40)}\n`]) {
    const result = await runProjectionPublishCommand({ cwd: fixture.clone, baseSha, publisher: createNoneProjectionPublisher(), apply, env: fixture.env });
    expect(result, JSON.stringify(baseSha)).toMatchObject({ ok: false, error: { code: "AC_SCHEMA_INVALID", reasonCode: "projection-writer-input-invalid" } });
  }
  expect(calls).toHaveLength(0);
  expect(existsSync(projectionWriterPaths(fixture.clone, "origin", "main", fixture.env).dir)).toBe(false);
  expect(git(fixture.clone, "for-each-ref", "refs/archctx/projection-writer/")).toBe("");
});

test("a new base commit force-updates the rolling branch to that base plus exactly one commit", async () => {
  const fixture = writerFixture();
  const { apply } = fakeApply((_worktree, request) => ({ files: { "docs/architecture/overview.md": `# overview for ${request.expected.headSha}\n` } }));
  const { publisher } = recordingPublisher();
  const first = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(first.result).toBe("published");

  const nextBase = pushBaseCommit(fixture, "export const app = 2;\n");
  const second = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(second).toMatchObject({ result: "published", baseSha: nextBase, pushed: true });
  const tip = originRef(fixture, "refs/heads/archctx/projection")!;
  expect(second.publishedCommit).toBe(tip);
  expect(tip).not.toBe(first.publishedCommit!);
  expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, nextBase]);
  expect(git(fixture.origin, "rev-list", "--count", `${nextBase}..${tip}`)).toBe("1");
  expect(changedFiles(fixture, tip)).toEqual(["docs/architecture/overview.md"]);
});

test("a CodeGraph index initialized in the writer worktree survives publishes and is never published; any other untracked non-owned file is refused", async () => {
  // The fixture's .gitignore does not list .codegraph/, so codegraph init leaves .codegraph/.gitignore untracked.
  const fixture = writerFixture();
  expect(existsSync(join(fixture.dev, ".gitignore"))).toBe(false);
  const publisher = recordingPublisher().publisher;
  const overview = fakeApply((_worktree, request) => ({ files: { "docs/architecture/overview.md": `# overview for ${request.expected.headSha}\n` } }));
  expect(runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply: fakeApply(() => ({ status: "noop" })).apply, env: fixture.env })).result).toBe("up-to-date");
  const worktree = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env).worktree;
  indexCodeFactsFixture(worktree, fixture.env);
  const index = defaultCodeFactsStorePath(worktree, fixture.env);
  expect(existsSync(index)).toBe(true);
  expect(existsSync(join(worktree, ".codegraph"))).toBe(false);
  for (const [label, source] of [["first", "export const app = 2;\n"], ["second", "export const app = 3;\n"]] as const) {
    pushBaseCommit(fixture, source);
    const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply: overview.apply, env: fixture.env }));
    expect(run, label).toMatchObject({ result: "published", pushed: true, files: ["docs/architecture/overview.md"] });
    expect(changedFiles(fixture, run.publishedCommit!), label).toEqual(["docs/architecture/overview.md"]);
    expect(existsSync(index), label).toBe(true);
  }

  const other = writerFixture();
  const lookalike = fakeApply(() => ({ files: { ".codegraph-cache/index": "x\n", "docs/architecture/overview.md": "# overview\n" }, reported: ["docs/architecture/overview.md"] }));
  const refused = await runProjectionPublishCommand({ cwd: other.clone, publisher, apply: lookalike.apply, env: other.env });
  expect(refused.error).toMatchObject({ code: "AC_POLICY_VIOLATION", reasonCode: "projection-writer-non-owned-change" });
  expect(refused.error!.message).toContain(".codegraph-cache/index");
  expect(originRef(other, "refs/heads/archctx/projection")).toBeNull();
});

test("render-equal is up to date and pushes nothing; an apply that touches a non-owned path fails and pushes nothing", async () => {
  const fixture = writerFixture();
  const { publisher, calls: published } = recordingPublisher();
  const noop = fakeApply(() => ({ status: "noop" }));
  const upToDate = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply: noop.apply, env: fixture.env }));
  expect(upToDate).toMatchObject({ result: "up-to-date", pushed: false, publishedCommit: null, projectionStatus: "noop", files: [] });
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  expect(published).toHaveLength(0);

  const other = writerFixture();
  const hostile = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# ok\n", "app/src/index.ts": "export const app = 666;\n" } }));
  const refused = await runProjectionPublishCommand({ cwd: other.clone, publisher, apply: hostile.apply, env: other.env });
  expect(refused.ok).toBe(false);
  expect(refused.error).toMatchObject({ code: "AC_POLICY_VIOLATION", reasonCode: "projection-writer-non-owned-change" });
  expect(refused.error!.message).toContain("app/src/index.ts");
  expect(runOf(refused)).toMatchObject({ result: "failed", pushed: false, publishedCommit: null });
  expect(originRef(other, "refs/heads/archctx/projection")).toBeNull();

  // An owned path the apply did not report writing is refused as well.
  const third = writerFixture();
  const unreported = fakeApply(() => ({ files: { "docs/architecture/a.md": "a\n", "docs/architecture/b.md": "b\n" }, reported: ["docs/architecture/a.md"] }));
  const unreportedRun = await runProjectionPublishCommand({ cwd: third.clone, publisher, apply: unreported.apply, env: third.env });
  expect(unreportedRun.error).toMatchObject({ code: "AC_POLICY_VIOLATION" });
  expect(unreportedRun.error!.message).toContain("docs/architecture/b.md");
  expect(originRef(third, "refs/heads/archctx/projection")).toBeNull();
  expect(published).toHaveLength(0);
});

test("a no-op apply retries when the remote base advances before accepting up-to-date", async () => {
  const fixture = writerFixture();
  let nextBase = "";
  const { apply, calls } = fakeApply((_worktree, request, call) => {
    if (call === 1) {
      nextBase = pushBaseCommit(fixture, "export const app = 2;\n");
      return { status: "noop" };
    }
    return { files: { "docs/architecture/overview.md": `# overview for ${request.expected.headSha}\n` } };
  });
  const { publisher, calls: published } = recordingPublisher();
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(run).toMatchObject({ result: "published", baseSha: nextBase, iterations: 2, pushed: true });
  expect(calls).toHaveLength(2);
  expect(calls[1]!.request.expected.headSha).toBe(nextBase);
  expect(published).toHaveLength(1);
  const tip = originRef(fixture, "refs/heads/archctx/projection")!;
  expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, nextBase]);
});

test("no-op applies on a continuously advancing base exhaust the latest-wins budget", async () => {
  const fixture = writerFixture();
  const { apply, calls } = fakeApply((_worktree, _request, call) => {
    pushBaseCommit(fixture, `export const app = ${call + 1};\n`);
    return { status: "noop" };
  });
  const { publisher, calls: published } = recordingPublisher();
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(run).toMatchObject({ result: "failed", iterations: 3, pushed: false, error: { reasonCode: "projection-writer-base-unstable" } });
  expect(calls).toHaveLength(3);
  expect(published).toHaveLength(0);
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).lastSuccessfulSha).toBeNull();
});

test("a live lock is busy, a dead owner's lock is recovered", async () => {
  const fixture = writerFixture();
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  mkdirSync(paths.dir, { recursive: true });
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
  const { publisher } = recordingPublisher();

  createPrivateControlFile(paths.lock, JSON.stringify({ pid: process.pid, startedAt: "2026-10-20T00:00:00.000Z" }));
  const busy = await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env });
  expect(busy.ok).toBe(true);
  expect(runOf(busy)).toMatchObject({ result: "busy", holderPid: process.pid, baseSha: null, pushed: false });
  expect(calls).toHaveLength(0);
  expect(existsSync(paths.lock)).toBe(true);
  expect(existsSync(paths.state)).toBe(false);
  expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).running).toEqual({ pid: process.pid, startedAt: "2026-10-20T00:00:00.000Z" });

  rmSync(paths.lock);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  createPrivateControlFile(paths.lock, JSON.stringify({ pid: dead, startedAt: "2026-10-20T00:00:00.000Z" }));
  const recovered = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(recovered.result, JSON.stringify(recovered)).toBe("published");
  expect(existsSync(paths.lock)).toBe(false);
  expect(readdirSync(paths.dir).filter((name) => name.endsWith(".aside"))).toEqual([]);
});

test("loss of the owner record stops publication and preserves the foreign record", async () => {
  const fixture = writerFixture();
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  const foreign = JSON.stringify({ pid: process.pid, startedAt: "2026-10-20T01:02:03.000Z", token: "another-holder" });
  const { apply } = fakeApply(() => {
    // Another writer took the lock over (for example after judging this run stale).
    expect(readFileSync(paths.lock, "utf8")).toContain(`"pid": ${process.pid}`);
    rmSync(paths.lock);
    createPrivateControlFile(paths.lock, foreign);
    return { files: { "docs/architecture/overview.md": "# overview\n" } };
  });
  const { publisher } = recordingPublisher();
  expect(runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env })).result).toBe("failed");
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  expect(readFileSync(paths.lock, "utf8")).toBe(foreign);
  expect(readdirSync(paths.dir).filter((name) => name.endsWith(".aside"))).toEqual([]);
  rmSync(paths.lock);
});

test("a branch outside archctx/, equal to the base, or an unknown remote is rejected before any fetch, lock or state", async () => {
  const fixture = writerFixture();
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
  const { publisher } = recordingPublisher();
  const before = git(fixture.clone, "rev-parse", "refs/remotes/origin/main");
  pushBaseCommit(fixture, "export const app = 3;\n");
  for (const [branch, base, remote] of [["main", "main", "origin"], ["feature/x", "main", "origin"], ["archctx/x", "archctx/x", "origin"], ["--force", "main", "origin"], ["archctx/x", "main", "upstream"], ["archctx/x", "main", "--upload-pack=x"]] as const) {
    const refused = await runProjectionPublishCommand({ cwd: fixture.clone, branch, base, remote, publisher, apply, env: fixture.env });
    expect(refused.ok, `${branch} ${base} ${remote}`).toBe(false);
    expect(refused.error?.code, `${branch} ${base} ${remote}`).toBe("AC_SCHEMA_INVALID");
    expect(refused.data).toBeUndefined();
  }
  expect(calls).toHaveLength(0);
  expect(git(fixture.clone, "rev-parse", "refs/remotes/origin/main")).toBe(before);
  expect(existsSync(join(fixture.env.ARCHCONTEXT_STATE_DIR, "repositories"))).toBe(false);
});

test("human-action-required pushes nothing and records the reason codes", async () => {
  const fixture = writerFixture();
  const { apply } = fakeApply(() => ({ status: "human-action-required", humanActions: [{ reasonCode: "unresolved-major-change", affectedNodeIds: [], requestPayloadDigest: "sha256:x" }, { reasonCode: "orphaned-document-review", affectedNodeIds: [], path: "docs/architecture/modules/gone.md", requestPayloadDigest: "sha256:x" }] }));
  const { publisher, calls } = recordingPublisher();
  const envelope = await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env, acceptObservedMajorChange: undefined });
  expect(envelope.ok).toBe(true);
  expect(runOf(envelope)).toMatchObject({
    result: "human-action-required",
    pushed: false,
    projectionStatus: "human-action-required",
    humanActions: [{ reasonCode: "unresolved-major-change" }, { reasonCode: "orphaned-document-review", path: "docs/architecture/modules/gone.md" }]
  });
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  expect(calls).toHaveLength(0);

  // --accept-observed-major-change is forwarded to the apply request, and only then.
  const accepted = fakeApply(() => ({ status: "noop" }));
  await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply: accepted.apply, env: fixture.env, acceptObservedMajorChange: true });
  expect(accepted.calls[0]!.request.acceptObservedMajorChange).toBe(true);
});

test("a publisher failure records the pushed commit; the rerun retries the publisher only", async () => {
  const fixture = writerFixture();
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
  let failing = true;
  const { publisher, calls: published } = recordingPublisher("gh", () => failing);
  const failed = await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env });
  expect(failed.ok).toBe(false);
  expect(failed.error).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "projection-publisher-failed" });
  const failedRun = runOf(failed);
  expect(failedRun).toMatchObject({ result: "failed", pushed: true, files: ["docs/architecture/overview.md"] });
  const tip = originRef(fixture, "refs/heads/archctx/projection");
  expect(failedRun.publishedCommit).toBe(tip);

  failing = false;
  const retried = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(retried).toMatchObject({ result: "published", pushed: false, publishedCommit: tip, files: ["docs/architecture/overview.md"], pullRequest: { number: 7 } });
  expect(calls).toHaveLength(1);
  expect(published).toHaveLength(2);
  expect(published[1]!.commitSha).toBe(tip!);
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBe(tip);
  expect(runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env })).result).toBe("already-processed");
});

test("ARCHCONTEXT_EGRESS_MODE=local-only fails with AC_POLICY_VIOLATION before any fetch", async () => {
  const fixture = writerFixture();
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
  const { publisher } = recordingPublisher();
  const before = git(fixture.clone, "rev-parse", "refs/remotes/origin/main");
  pushBaseCommit(fixture, "export const app = 4;\n");
  const denied = await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: { ...fixture.env, ARCHCONTEXT_EGRESS_MODE: "local-only" } });
  expect(denied.ok).toBe(false);
  expect(denied.error).toMatchObject({ code: "AC_POLICY_VIOLATION", reasonCode: "egress-policy-denied" });
  expect(denied.error!.message).toContain("projection-publishing");
  expect(git(fixture.clone, "rev-parse", "refs/remotes/origin/main")).toBe(before);
  expect(calls).toHaveLength(0);
});

test("latest wins: a base tip that moves during the run is re-evaluated and the stale commit is never pushed", async () => {
  const fixture = writerFixture();
  let movedTo = "";
  const { apply, calls } = fakeApply((_worktree, request, call) => {
    if (call === 1) movedTo = pushBaseCommit(fixture, "export const app = 5;\n");
    return { files: { "docs/architecture/overview.md": `# overview for ${request.expected.headSha}\n` } };
  });
  const { publisher, calls: published } = recordingPublisher();
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env }));
  expect(run).toMatchObject({ result: "published", baseSha: movedTo, iterations: 2, pushed: true });
  expect(calls.map((call) => call.request.expected.headSha)[1]).toBe(movedTo);
  const tip = originRef(fixture, "refs/heads/archctx/projection")!;
  expect(git(fixture.origin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, movedTo]);
  expect(published).toHaveLength(1);
  expect(published[0]!.baseSha).toBe(movedTo);
});

test("an apply failure is recorded as failed with its code, and code facts name the one-time codegraph init", async () => {
  const fixture = writerFixture();
  const { publisher } = recordingPublisher();
  const { apply } = fakeApply(() => ({ schemaVersion: "archcontext.envelope/v1", ok: false, requestId: "projection.run", error: { code: "AC_CODE_FACTS_UNAVAILABLE", reasonCode: "index-missing", message: "no code facts index", severity: "error", retryable: true, action: "rebuild-code-facts" } }) as JsonEnvelope);
  const failed = await runProjectionPublishCommand({ cwd: fixture.clone, publisher, apply, env: fixture.env });
  expect(failed.error).toMatchObject({ code: "AC_CODE_FACTS_UNAVAILABLE", reasonCode: "index-missing", retryable: true, action: "rebuild-code-facts" });
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  expect(failed.error!.message).toContain(`archctx index seed\` in \`${paths.worktree}\``);
  expect(runOf(failed)).toMatchObject({ result: "failed", pushed: false });
  const status = statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env }));
  expect(status.lastRun?.result).toBe("failed");
  expect(status.lastSuccessfulSha).toBeNull();
});

test("a real filesystem failure retains safe diagnostics through publish, state and status", async () => {
  const fixture = writerFixture();
  let upstream: JsonEnvelope | undefined;
  const result = await runProjectionPublishCommand({ cwd: fixture.clone, env: fixture.env, publisher: createNoneProjectionPublisher(), apply: async () => {
    try { readFileSync(join(fixture.root, "missing-private-source"), "utf8"); throw new Error("unexpected success"); }
    catch (error) { upstream = publicOperationErrorEnvelope("projection.run", error); return upstream; }
  } });
  expect(upstream?.error?.details).toMatchObject({ stage: "public-operation" });
  expect(result.error?.details).toMatchObject({ stage: "public-operation", errorClass: "Error" });
  const run = runOf(result);
  expect(run.error).toMatchObject({ details: result.error?.details });
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  const stored = JSON.parse(readFileSync(paths.state, "utf8"));
  expect(stored.lastRun.error.details).toEqual(result.error?.details);
  const status = statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env }));
  expect(status.lastRun?.error).toEqual(run.error);
  expect(JSON.stringify([result, stored, status])).not.toContain("missing-private-source");
});

test("known structured failure facts survive the writer and tampered state fails closed", async () => {
  const fixture = writerFixture();
  const details = { issueCount: 1, diagnostics: [{ path: "docs/adr/ADR-0001-x.md", code: "schema-version-missing" }], omittedIssueCount: 0 };
  const result = await runProjectionPublishCommand({ cwd: fixture.clone, env: fixture.env, publisher: createNoneProjectionPublisher(), apply: async () => failureEnvelope("projection.run", knownFailure("AC_PRECONDITION_FAILED", "apply-model-invalid", details)) });
  expect(result.error).toMatchObject({ reasonCode: "apply-model-invalid", retryable: false, action: "repair-model" });
  expect(result.error?.details).toEqual(details);
  const run = runOf(result);
  expect(run.error).toEqual(result.error!);
  expectSchema(RUN_SCHEMA, run);
  expect(run.error?.details).toEqual(details);
  expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).lastRun?.error?.details).toEqual(details);
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  const stored = JSON.parse(readFileSync(paths.state, "utf8"));
  expect(stored.lastRun.error).toEqual(result.error);
  const status = statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env }));
  expect(status.lastRun?.error).toEqual(result.error);
  expectSchema(STATUS_SCHEMA, status);
  stored.lastRun.error.details.privateBody = "private-provider-body";
  writeFileSync(paths.state, JSON.stringify(stored));
  const rejected = runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env });
  expect(rejected).toMatchObject({ ok: false, error: { reasonCode: "projection-writer-state-invalid" } });
  expect(JSON.stringify(rejected)).not.toContain("private-provider-body");
});

test("writer recovery metadata is validated while legacy state remains readable", async () => {
  const fixture = writerFixture();
  const result = await runProjectionPublishCommand({ cwd: fixture.clone, env: fixture.env, publisher: createNoneProjectionPublisher(), apply: async () => failureEnvelope("projection.run", knownFailure("AC_PRECONDITION_FAILED", "apply-model-invalid")) });
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  const stored = JSON.parse(readFileSync(paths.state, "utf8"));
  for (const patch of [{ retryable: "yes" }, { action: "not-a-registered-action" }, { severity: "info" }]) {
    writeFileSync(paths.state, JSON.stringify({ ...stored, lastRun: { ...stored.lastRun, error: { ...stored.lastRun.error, ...patch } } }));
    expect(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).toMatchObject({ ok: false, error: { reasonCode: "projection-writer-state-invalid" } });
  }
  delete stored.lastRun.error.severity;
  delete stored.lastRun.error.retryable;
  delete stored.lastRun.error.action;
  writeFileSync(paths.state, JSON.stringify(stored));
  expect(statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env })).lastRun?.error).toEqual(stored.lastRun.error);
  // Writer-owned failures predate the strict producer registry and have no recovery fields.
  stored.lastRun.error = { code: "AC_PRECONDITION_FAILED", reasonCode: "projection-writer-git-failed", message: "git fetch failed" };
  writeFileSync(paths.state, JSON.stringify(stored));
  const legacy = statusOf(runProjectionPublishStatusCommand({ cwd: fixture.clone, env: fixture.env }));
  expect(legacy.lastRun?.error).toEqual(stored.lastRun.error);
  expectSchema(STATUS_SCHEMA, legacy);
  expect(result.ok).toBe(false);
});

test("the command publisher runs with only PATH, HOME and the ARCHCTX_PUBLISH_* inputs and parses its JSON stdout", async () => {
  const fixture = writerFixture();
  const record = join(fixture.root, "publisher-env.txt");
  const script = join(fixture.root, "publish.sh");
  writeFileSync(script, `#!/bin/sh\nenv > "${record}"\npwd >> "${record}"\nprintf '%s' '{"url":"https://example.test/pull/9","number":9}'\n`, "utf8");
  chmodSync(script, 0o755);
  process.env.ARCHCTX_WRITER_TEST_SENTINEL = "must-not-leak";
  try {
    const { apply } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
    const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: createCommandProjectionPublisher({ command: script, env: fixture.env }), apply, env: fixture.env }));
    expect(run).toMatchObject({ result: "published", publisher: "command", pullRequest: { url: "https://example.test/pull/9", number: 9 } });
    const recorded = readFileSync(record, "utf8");
    const baseSha = git(fixture.dev, "rev-parse", "HEAD");
    expect(recorded).toContain("ARCHCTX_PUBLISH_REMOTE=origin");
    expect(recorded).toContain("ARCHCTX_PUBLISH_BASE=main");
    expect(recorded).toContain("ARCHCTX_PUBLISH_BRANCH=archctx/projection");
    expect(recorded).toContain(`ARCHCTX_PUBLISH_BASE_SHA=${baseSha}`);
    expect(recorded).toContain(`ARCHCTX_PUBLISH_COMMIT=${run.publishedCommit}`);
    expect(recorded).toContain(`ARCHCTX_PUBLISH_TITLE=chore(projection): refresh generated architecture outputs for main@${baseSha.slice(0, 12)}`);
    expect(recorded).toContain("ARCHCTX_PUBLISH_BODY_FILE=");
    expect(recorded).not.toContain("ARCHCTX_WRITER_TEST_SENTINEL");
    expect(recorded).not.toContain("GIT_AUTHOR_NAME");
    expect(recorded).toContain(basename(projectionWriterPaths(fixture.clone, "origin", "main", fixture.env).worktree));

    // Output that is not a JSON object is ignored; a non-zero exit is a failure.
    const failing = join(fixture.root, "fail.sh");
    writeFileSync(failing, "#!/bin/sh\necho nope >&2\nexit 3\n", "utf8");
    chmodSync(failing, 0o755);
    const input: ProjectionPublisherInput = { worktree: fixture.clone, remote: "origin", base: "main", branch: "archctx/projection", baseSha, commitSha: baseSha, title: "t", bodyFile: record };
    await expect(createCommandProjectionPublisher({ command: failing, env: fixture.env }).ensurePullRequest(input)).rejects.toThrow("nope");
    const plain = join(fixture.root, "plain.sh");
    writeFileSync(plain, "#!/bin/sh\necho opened a pull request\n", "utf8");
    chmodSync(plain, 0o755);
    expect(await createCommandProjectionPublisher({ command: plain, env: fixture.env }).ensurePullRequest(input)).toEqual({});
  } finally {
    delete process.env.ARCHCTX_WRITER_TEST_SENTINEL;
  }
});

test("on Windows the command publisher runs #! scripts through their interpreter, rejects .cmd/.bat and forwards only the OS-required environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "archctx-projection-win32-publisher-"));
  roots.push(root);
  const script = (name: string, body: string): string => {
    const path = join(root, name);
    writeFileSync(path, body, "utf8");
    return path;
  };
  const shScript = script("publish.sh", "#!/bin/sh\r\necho '{}'\r\n");
  const envScript = script("publish.mjs", "#!/usr/bin/env node\nconsole.log('{}');\n");
  const binary = script("publish.exe", "MZ not a script");
  const cmdScript = script("publish.cmd", "@echo off\r\n");
  const batScript = script("publish.BAT", "@echo off\r\n");
  const sourceEnv = {
    Path: "C:\\Windows\\system32",
    PATH: "C:\\shadowed",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\writer",
    ARCHCTX_WRITER_TEST_SENTINEL: "must-not-leak",
    GH_TOKEN: "must-not-leak"
  };
  const calls: { file: string; args: string[]; env: Record<string, string> }[] = [];
  const exec: ProjectionPublisherExec = async (file, args, options) => {
    calls.push({ file, args, env: options.env });
    return { stdout: "{}" };
  };
  const input: ProjectionPublisherInput = { worktree: root, remote: "origin", base: "main", branch: "archctx/projection", baseSha: "a".repeat(40), commitSha: "b".repeat(40), title: "t", bodyFile: join(root, "body.md") };
  const publisher = (command: string) => createCommandProjectionPublisher({ command, exec, env: {}, sourceEnv, platform: "win32" });

  expect(await publisher(shScript).ensurePullRequest(input)).toEqual({});
  expect(await publisher(envScript).ensurePullRequest(input)).toEqual({});
  expect(await publisher(binary).ensurePullRequest(input)).toEqual({});
  expect(calls.map(({ file, args }) => ({ file, args }))).toEqual([
    { file: "sh", args: [shScript] },
    { file: "node", args: [envScript] },
    { file: binary, args: [] }
  ]);
  await expect(publisher(cmdScript).ensurePullRequest(input)).rejects.toThrow(".cmd script");
  await expect(publisher(batScript).ensurePullRequest(input)).rejects.toThrow(".bat script");
  expect(calls).toHaveLength(3);

  const env = calls[0]!.env;
  expect(env).toMatchObject({
    Path: "C:\\Windows\\system32",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\writer",
    ARCHCTX_PUBLISH_BRANCH: "archctx/projection"
  });
  expect(env.PATH).toBeUndefined();
  expect(env.ARCHCTX_WRITER_TEST_SENTINEL).toBeUndefined();
  expect(env.GH_TOKEN).toBeUndefined();

  // A missing interpreter fails closed, naming it.
  const missing = createCommandProjectionPublisher({
    command: shScript,
    env: {},
    sourceEnv,
    platform: "win32",
    exec: async () => { throw Object.assign(new Error("spawn sh ENOENT"), { code: "ENOENT" }); }
  });
  await expect(missing.ensurePullRequest(input)).rejects.toThrow('interpreter "sh"');
});

test("the gh publisher lists, then creates or edits, with no shell and prompts disabled", async () => {
  const fixture = writerFixture();
  git(fixture.clone, "remote", "set-url", "origin", "https://github.com/other/default.git");
  git(fixture.clone, "remote", "add", "selected", "git@github.com:example/repo.git");
  const input: ProjectionPublisherInput = { worktree: fixture.clone, remote: "selected", base: "main", branch: "archctx/projection", baseSha: "a".repeat(40), commitSha: "b".repeat(40), title: "chore(projection): refresh", bodyFile: "/tmp/body.md" };
  const fakeGh = (listed: string) => {
    const calls: { file: string; args: string[]; cwd: string; env: Record<string, string> }[] = [];
    const exec: ProjectionPublisherExec = async (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd, env: options.env });
      if (args[1] === "list") return { stdout: listed };
      if (args[1] === "create") return { stdout: "https://github.com/example/repo/pull/12\n" };
      return { stdout: "" };
    };
    return { exec, calls };
  };

  const priorGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "wrong/repository";
  afterAll(() => { if (priorGhRepo === undefined) delete process.env.GH_REPO; else process.env.GH_REPO = priorGhRepo; });
  const created = fakeGh("[]");
  expect(await createGhProjectionPublisher({ exec: created.exec, env: {} }).ensurePullRequest(input)).toEqual({ url: "https://github.com/example/repo/pull/12", number: 12 });
  expect(created.calls.map((call) => [call.file, ...call.args])).toEqual([
    ["gh", "pr", "list", "--head", "archctx/projection", "--base", "main", "--state", "open", "--json", "number,url,isCrossRepository,headRefName,baseRefName", "--limit", "100", "--repo", "github.com/example/repo"],
    ["gh", "pr", "create", "--base", "main", "--head", "archctx/projection", "--title", "chore(projection): refresh", "--body-file", "/tmp/body.md", "--repo", "github.com/example/repo"]
  ]);
  for (const call of created.calls) {
    expect(call.cwd).toBe(fixture.clone);
    expect(call.env.GH_PROMPT_DISABLED).toBe("1");
  }

  const edited = fakeGh('[{"number":5,"url":"https://github.com/example/repo/pull/5","isCrossRepository":false,"headRefName":"archctx/projection","baseRefName":"main"}]');
  expect(await createGhProjectionPublisher({ exec: edited.exec, env: {} }).ensurePullRequest(input)).toEqual({ url: "https://github.com/example/repo/pull/5", number: 5 });
  expect(edited.calls.map((call) => call.args)).toEqual([
    ["pr", "list", "--head", "archctx/projection", "--base", "main", "--state", "open", "--json", "number,url,isCrossRepository,headRefName,baseRefName", "--limit", "100", "--repo", "github.com/example/repo"],
    ["pr", "edit", "5", "--title", "chore(projection): refresh", "--body-file", "/tmp/body.md", "--repo", "github.com/example/repo"]
  ]);

  const denied = fakeGh("[]");
  await expect(createGhProjectionPublisher({ exec: denied.exec, env: { ARCHCONTEXT_EGRESS_MODE: "local-only" } }).ensurePullRequest(input)).rejects.toThrow("egress-denied: projection-publishing");
  expect(denied.calls).toHaveLength(0);
  expect(createNoneProjectionPublisher().kind).toBe("none");
});

test("the follow loop runs one publish per interval until stopped", async () => {
  const slept: number[] = [];
  let runs = 0;
  const results: JsonEnvelope[] = [];
  const count = await runProjectionPublishFollow({
    runOnce: async () => {
      runs += 1;
      if (runs === 2) throw new Error("transient");
      return okEnvelope("projection.publish", { run: runs });
    },
    intervalMs: 300_000,
    sleep: async (ms) => { slept.push(ms); },
    shouldStop: () => runs >= 3,
    onResult: (envelope) => results.push(envelope)
  });
  expect(count).toBe(3);
  expect(slept).toEqual([300_000, 300_000]);
  expect(results.map((envelope) => envelope.ok)).toEqual([true, false, true]);
  expect(results[1]!.requestId).toBe("projection.publish");
});


/**
 * One fixture publishes, fails on `archctx/other`, then retries there. The two failure points are
 * separate tests so neither inherits the other's elapsed time, and the retry's own error is
 * serialized so a red build carries its diagnosis instead of costing a workflow re-run.
 */
for (const failurePoint of ["apply", "publisher"] as const) {
  test(`a failed branch switch cannot reuse the prior branch success (failure point: ${failurePoint})`, async () => {
    const fixture = writerFixture();
    const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
    const firstPublisher = recordingPublisher();
    const first = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: firstPublisher.publisher, apply, env: fixture.env }));
    expect(first.result).toBe("published");
    const failedPublisher = recordingPublisher("gh", () => true);
    const failedApply: ProjectionWriterApplyPort = async () => { throw new Error("apply unavailable"); };
    const failed = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, branch: "archctx/other", publisher: failedPublisher.publisher, apply: failurePoint === "apply" ? failedApply : apply, env: fixture.env }));
    expect(failed.result).toBe("failed");
    const beforeRetry = calls.length;
    const retryPublisher = recordingPublisher();
    const retryEnvelope = await runProjectionPublishCommand({ cwd: fixture.clone, branch: "archctx/other", publisher: retryPublisher.publisher, apply, env: fixture.env });
    // The run's own error names why a retry failed, so a red build does not need a re-run to diagnose.
    const retry = runOf(retryEnvelope);
    expect(retry.result, JSON.stringify(retry.error)).toBe("published");
    expect(retryPublisher.calls).toHaveLength(1);
    expect(retry.publishedCommit).toBe(originRef(fixture, "refs/heads/archctx/other"));
    expect(calls.length).toBe(beforeRetry + (failurePoint === "apply" ? 1 : 0));
  });
}

test("enabling a publisher after push-only publishes the existing commit", async () => {
  const fixture = writerFixture();
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# overview\n" } }));
  const first = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: createNoneProjectionPublisher(), apply, env: fixture.env }));
  const recorder = recordingPublisher();
  const next = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: recorder.publisher, apply, env: fixture.env }));
  expect(next).toMatchObject({ result: "published", pushed: false, publishedCommit: first.publishedCommit });
  expect(recorder.calls).toHaveLength(1);
  expect(calls).toHaveLength(1);
});

test("an OS lock excludes two processes even when the owner record disappears, and crash releases it", async () => {
  const fixture = writerFixture();
  const paths = projectionWriterPaths(fixture.clone, "origin", "main", fixture.env);
  const ready = join(fixture.root, "ready");
  const attempted = join(fixture.root, "contender-applied");
  const release = join(fixture.root, "release-owner");
  const script = join(fixture.root, "lock-worker.ts");
  const writerModule = join(import.meta.dir, "../src/projection-writer.ts");
  writeFileSync(script, `import { runProjectionPublishCommand, createNoneProjectionPublisher } from ${JSON.stringify(writerModule)};
import {writeFileSync,existsSync} from "node:fs";
const holding = process.argv[2] === "hold";
const result = await runProjectionPublishCommand({cwd:${JSON.stringify(fixture.clone)},env:${JSON.stringify(fixture.env)},publisher:createNoneProjectionPublisher(),apply:async()=>{
writeFileSync(holding ? ${JSON.stringify(ready)} : ${JSON.stringify(attempted)}, "entered");
// The timer must retain the resolver. An unresolvable Promise can be garbage-collected
// with its suspended writer and SQLite connection, even while an empty timer stays alive.
if(holding) await new Promise<void>((resolve)=>{
const timer=setInterval(()=>{
Bun.gc(true);
if(existsSync(${JSON.stringify(release)})){clearInterval(timer);resolve();}
},20);
});
return {schemaVersion:"archcontext.envelope/v1",ok:true,requestId:"projection.run",data:{status:"noop",files:[],humanActions:[]}};
}});
console.log(JSON.stringify(result));`);
  const owner = spawn(process.execPath, [script, "hold"], { stdio: "ignore", env: process.env });
  const ownerExit = new Promise<void>((resolve) => owner.once("exit", () => resolve()));
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(ready) && Date.now() < deadline && owner.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(ready)).toBe(true);
    // Reproduces the absent-record window of stale-lock takeover. It must not remove authority.
    rmSync(paths.lock);
    const contender = () => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [script, "contend"], { stdio: "ignore", env: process.env });
      child.once("error", reject); child.once("exit", resolve);
    });
    expect(await Promise.all([contender(), contender()])).toEqual([0, 0]);
    expect(existsSync(attempted)).toBe(false);
  } finally { owner.kill("SIGKILL"); await ownerExit; }
  const { apply } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# recovered\n" } }));
  const recovered = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: createNoneProjectionPublisher(), apply, env: fixture.env }));
  expect(recovered.result, JSON.stringify(recovered)).toBe("published");
});

test("the base is the push repository's tip when the fetch remote has advanced", async () => {
  const fixture = writerFixture();
  const pushOrigin = join(fixture.root, "push.git");
  git(fixture.root, "clone", "--bare", "-q", fixture.origin, pushOrigin);
  git(fixture.clone, "config", "remote.origin.pushurl", pushOrigin);
  const pushBase = git(pushOrigin, "rev-parse", "main");
  pushBaseCommit(fixture, "export const app = 2;\n");
  git(fixture.clone, "fetch", "origin");
  const fetchBase = git(fixture.clone, "rev-parse", "refs/remotes/origin/main");
  const fetchHead = readFileSync(join(fixture.clone, ".git/FETCH_HEAD"), "utf8");
  expect(fetchBase).not.toBe(pushBase);
  const { apply, calls } = fakeApply((_worktree, _request, call) => {
    if (call === 1) pushBaseCommit(fixture, "export const app = 3;\n");
    return { files: { "docs/architecture/overview.md": "# publication base\n" } };
  });
  const publisher = recordingPublisher();
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env }));
  expect(run).toMatchObject({ result: "published", baseSha: pushBase, iterations: 1, pushed: true });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.request.expected.headSha).toBe(pushBase);
  expect(publisher.calls).toHaveLength(1);
  expect(publisher.calls[0]!.baseSha).toBe(pushBase);
  const tip = git(pushOrigin, "rev-parse", "refs/heads/archctx/projection");
  expect(run.publishedCommit).toBe(tip);
  expect(git(pushOrigin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, pushBase]);
  expect(git(pushOrigin, "rev-list", "--count", `${pushBase}..${tip}`)).toBe("1");
  expect(git(pushOrigin, "diff", "--name-only", pushBase, tip)).toBe("docs/architecture/overview.md");
  expect(git(pushOrigin, "show", `${tip}:app/src/index.ts`)).toBe("export const app = 1;");
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  expect(git(fixture.clone, "rev-parse", "refs/remotes/origin/main")).toBe(fetchBase);
  expect(readFileSync(join(fixture.clone, ".git/FETCH_HEAD"), "utf8")).toBe(fetchHead);
});

test("a no-op on the push base ignores fetch-only base movement", async () => {
  const fixture = writerFixture();
  const pushOrigin = join(fixture.root, "push.git");
  git(fixture.root, "clone", "--bare", "-q", fixture.origin, pushOrigin);
  git(fixture.clone, "config", "remote.origin.pushurl", pushOrigin);
  const pushBase = git(pushOrigin, "rev-parse", "main");
  pushBaseCommit(fixture, "export const app = 2;\n");
  const { apply, calls } = fakeApply((_worktree, _request, call) => {
    if (call === 1) pushBaseCommit(fixture, "export const app = 3;\n");
    return { status: "noop" };
  });
  const publisher = recordingPublisher();
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env }));
  expect(run).toMatchObject({ result: "up-to-date", baseSha: pushBase, iterations: 1, pushed: false });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.request.expected.headSha).toBe(pushBase);
  expect(publisher.calls).toHaveLength(0);
  expect(git(pushOrigin, "for-each-ref", "--format=%(refname)", "refs/heads/archctx/")).toBe("");
});

for (const firstStatus of ["applied", "noop"] as const) {
  test(`${firstStatus} apply retries when only the push repository's base advances`, async () => {
    const fixture = writerFixture();
    const pushOrigin = join(fixture.root, "push.git");
    git(fixture.root, "clone", "--bare", "-q", fixture.origin, pushOrigin);
    git(fixture.clone, "config", "remote.origin.pushurl", pushOrigin);
    git(fixture.dev, "config", "remote.origin.pushurl", pushOrigin);
    const fetchBase = git(fixture.origin, "rev-parse", "main");
    let nextBase = "";
    const { apply, calls } = fakeApply((_worktree, request, call) => {
      if (call === 1) {
        nextBase = pushBaseCommit(fixture, "export const app = 2;\n");
        if (firstStatus === "noop") return { status: "noop" };
      }
      return { files: { "docs/architecture/overview.md": `# overview for ${request.expected.headSha}\n` } };
    });
    const publisher = recordingPublisher();
    const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env }));
    expect(run).toMatchObject({ result: "published", baseSha: nextBase, iterations: 2, pushed: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.request.expected.headSha).toBe(fetchBase);
    expect(calls[1]!.request.expected.headSha).toBe(nextBase);
    expect(publisher.calls).toHaveLength(1);
    expect(publisher.calls[0]!.baseSha).toBe(nextBase);
    const tip = git(pushOrigin, "rev-parse", "refs/heads/archctx/projection");
    expect(git(pushOrigin, "rev-list", "--parents", "-n", "1", tip).split(" ")).toEqual([tip, nextBase]);
    expect(git(pushOrigin, "diff", "--name-only", nextBase, tip)).toBe("docs/architecture/overview.md");
    expect(git(fixture.origin, "rev-parse", "main")).toBe(fetchBase);
    expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  });
}

test("a missing publication base fails instead of reusing the fetch base or cached private ref", async () => {
  const fixture = writerFixture();
  const pushOrigin = join(fixture.root, "push.git");
  git(fixture.root, "clone", "--bare", "-q", fixture.origin, pushOrigin);
  git(fixture.clone, "config", "remote.origin.pushurl", pushOrigin);
  const { apply, calls } = fakeApply(() => ({ status: "noop" }));
  const publisher = recordingPublisher();
  expect(runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env })).result).toBe("up-to-date");
  git(pushOrigin, "update-ref", "-d", "refs/heads/main");
  const run = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env }));
  expect(run).toMatchObject({ result: "failed", pushed: false, error: { reasonCode: "projection-writer-git-failed" } });
  expect(calls).toHaveLength(1);
  expect(publisher.calls).toHaveLength(0);
  expect(originRef(fixture, "refs/heads/main")).not.toBeNull();
});

test("publisher recovery and lease use the push URL when fetch points elsewhere", async () => {
  const fixture = writerFixture();
  const pushOrigin = join(fixture.root, "push.git");
  git(fixture.root, "clone", "--bare", "-q", fixture.origin, pushOrigin);
  git(fixture.clone, "config", "remote.origin.pushurl", pushOrigin);
  const { apply, calls } = fakeApply(() => ({ files: { "docs/architecture/overview.md": "# push destination\n" } }));
  const failedPublisher = recordingPublisher("gh", () => true);
  const first = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: failedPublisher.publisher, apply, env: fixture.env }));
  expect(first).toMatchObject({ result: "failed", pushed: true });
  expect(originRef(fixture, "refs/heads/archctx/projection")).toBeNull();
  const pushed = git(pushOrigin, "rev-parse", "refs/heads/archctx/projection");
  const publisher = recordingPublisher();
  const retry = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env }));
  expect(retry).toMatchObject({ result: "published", pushed: false, publishedCommit: pushed });
  expect(calls).toHaveLength(1);
  expect(publisher.calls).toHaveLength(1);
  expect(runOf(await runProjectionPublishCommand({ cwd: fixture.clone, publisher: publisher.publisher, apply, env: fixture.env })).result).toBe("already-processed");
  git(fixture.clone, "config", "--add", "remote.origin.pushurl", fixture.origin);
  const refused = runOf(await runProjectionPublishCommand({ cwd: fixture.clone, branch: "archctx/multiple", publisher: publisher.publisher, apply, env: fixture.env }));
  expect(refused.result).toBe("failed");
  expect(originRef(fixture, "refs/heads/archctx/multiple")).toBeNull();
  expect(spawnSync("git", ["rev-parse", "--verify", "refs/heads/archctx/multiple"], { cwd: pushOrigin }).status).not.toBe(0);
});


test("gh publisher selects the same-repository PR behind a newer fork PR", async () => {
  const fixture = writerFixture();
  git(fixture.clone, "remote", "set-url", "origin", "https://github.com/example/repo.git");
  const calls: string[][] = [];
  const exec: ProjectionPublisherExec = async (_file, args) => {
    calls.push(args);
    return { stdout: args[1] === "list" ? JSON.stringify([
      { number: 9, isCrossRepository: true, headRefName: "archctx/projection", baseRefName: "main" },
      { number: 5, isCrossRepository: false, headRefName: "archctx/projection", baseRefName: "main" }
    ]) : "" };
  };
  const result = await createGhProjectionPublisher({ exec, env: {} }).ensurePullRequest({ worktree: fixture.clone, remote: "origin", base: "main", branch: "archctx/projection", baseSha: "a".repeat(40), commitSha: "b".repeat(40), title: "t", bodyFile: "/tmp/body.md" });
  expect(result.number).toBe(5);
  expect(calls[1]?.slice(0, 3)).toEqual(["pr", "edit", "5"]);
});


test("gh publisher creates for foreign-only results and refuses incomplete or ambiguous identity", async () => {
  const fixture = writerFixture();
  git(fixture.clone, "remote", "set-url", "origin", "https://github.com/example/repo.git");
  const input: ProjectionPublisherInput = { worktree: fixture.clone, remote: "origin", base: "main", branch: "archctx/projection", baseSha: "a".repeat(40), commitSha: "b".repeat(40), title: "t", bodyFile: "/tmp/body.md" };
  const foreign = { number: 9, isCrossRepository: true, headRefName: input.branch, baseRefName: input.base };
  const own = { ...foreign, number: 5, isCrossRepository: false };
  const cases = [
    [foreign],
    [{ ...own, isCrossRepository: undefined }],
    [{ ...own, isCrossRepository: null }],
    [{ ...own, isCrossRepository: "false" }],
    [{ ...own, headRefName: "other" }],
    [own, { ...own, number: 6 }],
    Array.from({ length: 100 }, (_, index) => ({ ...foreign, number: index + 1 }))
  ];
  for (const [index, rows] of cases.entries()) {
    const calls: string[][] = [];
    const exec: ProjectionPublisherExec = async (_file, args) => {
      calls.push(args);
      return { stdout: args[1] === "list" ? JSON.stringify(rows) : "https://github.com/example/repo/pull/12" };
    };
    const result = createGhProjectionPublisher({ exec, env: {} }).ensurePullRequest(input);
    if (index === 0) {
      expect((await result).number).toBe(12);
      expect(calls[1]?.slice(0, 2)).toEqual(["pr", "create"]);
    } else {
      await expect(result).rejects.toThrow();
      expect(calls).toHaveLength(1);
    }
  }
});
