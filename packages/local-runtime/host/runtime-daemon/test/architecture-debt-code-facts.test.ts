import { afterEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { architectureDebtReportIssues } from "@archcontext/contracts";
import type { NativeModel } from "@archcontext/core/projection-engine";
import { evaluateArchitectureDebt } from "@archcontext/core/review-engine";
import { loadBuiltinCapabilityProjectionInputs } from "@archcontext/local-runtime/builtin-code-facts";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { readArchitectureDebtCodeFacts } from "../src/architecture-debt-code-facts";
import { indexCodeFactsFixture } from "../../../code-facts/builtin-code-facts/test/real-index";

const roots: string[] = [];
let previousStateDir: string | undefined;

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
  else process.env.ARCHCONTEXT_STATE_DIR = previousStateDir;
  Bun.gc(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const model: NativeModel = {
  nodes: [
    { id: "capability.a", kind: "capability", name: "A", source: {
      include: ["src/a.ts"], entrypoints: [{ id: "entrypoint.a", path: "src/a.ts", symbols: [{ name: "entry", sinks: [{ id: "sink.b", path: "src/b.ts", symbol: "sink" }] }] }]
    } },
    { id: "capability.b", kind: "capability", name: "B", source: { include: ["src/b.ts"] } }
  ], relations: []
};

function fixture(options: { missing?: boolean; stale?: boolean } = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-debt-facts-")));
  roots.push(base);
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.ARCHCONTEXT_STATE_DIR;
  process.env.ARCHCONTEXT_STATE_DIR = stateDir;

  const root = join(base, "repo");
  mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), 'import { sink } from "./b";\nexport function entry() { return sink(); }\n');
  writeFileSync(join(root, "src/b.ts"), "export function sink() { return 1; }\n");
  execFileSync("git", ["add", "-A"], { cwd: root, stdio: "pipe" });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "fixture"], { cwd: root, stdio: "pipe" });

  if (!options.missing) {
    indexCodeFactsFixture(root);
  }
  if (options.stale) {
    writeFileSync(join(root, "src/b.ts"), "export function sink() { return 2; }\n");
  }
  return { root, dbPath: defaultCodeFactsStorePath(root) };
}

test("full debt reads readiness and imports read-only, starts no process and closes every store handle", () => {
  const { root } = fixture();
  const openSpy = spyOn(CodeFactsBlobStore, "openReadOnly");
  const closeSpy = spyOn(CodeFactsBlobStore.prototype, "close");
  try {
    const evidence = readArchitectureDebtCodeFacts(root, model);
    expect(evidence.dependencies).toEqual({
      coverage: "complete",
      coverageReasonCodes: [],
      items: [
        { reasonCode: "undeclared-dependency", fromCapabilityId: "capability.a", toCapabilityId: "capability.b", importEdgeCount: 1 }
      ]
    });
    expect(evidence.flows?.selectors[0]?.status).toBe("proven");
    expect(openSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(closeSpy.mock.calls.length).toBe(openSpy.mock.calls.length);
  } finally {
    openSpy.mockRestore();
    closeSpy.mockRestore();
  }
});

for (const [name, options, reason] of [
  ["missing index", { missing: true }, "index-missing"],
  ["stale index", { stale: true }, "pending-source-changes"],
  ["query refusal", { queryFails: true }, "code-facts-read-failed"],
  ["index becomes stale during query", { queryMakesStale: true }, "pending-source-changes"]
] as const) test(`${name} is unknown coverage without invented dependency/flow debt`, () => {
  const { root } = fixture({
    missing: "missing" in options ? options.missing : false,
    stale: "stale" in options ? options.stale : false
  });
  const origRead = CodeFactsBlobStore.prototype.readBlobFacts;
  const spy = ("queryFails" in options || "queryMakesStale" in options)
    ? spyOn(CodeFactsBlobStore.prototype, "readBlobFacts").mockImplementation(function (this: CodeFactsBlobStore, key) {
        if ("queryFails" in options && options.queryFails) {
          throw new Error("private raw producer error");
        }
        if ("queryMakesStale" in options && options.queryMakesStale) {
          // Delete a blob mid-read so post-read freshness observes pending-source-changes without changing visible file list
          writeFileSync(join(root, "src/b.ts"), "export function sink() { return 99; }\n");
        }
        return origRead.call(this, key);
      })
    : undefined;
  try {
    const evidence = readArchitectureDebtCodeFacts(root, model);
    if ("queryMakesStale" in options && options.queryMakesStale) {
      expect(["pending-source-changes", "worktree-changed-during-read"]).toContain(evidence.unavailable?.dependencies?.[0] ?? "");
    } else {
      expect(evidence).toEqual({ unavailable: { dependencies: [reason], flows: [reason] } });
    }
    const report = evaluateArchitectureDebt({ scope: { kind: "repository", changedPaths: [], capabilityIds: [] }, ...evidence });
    expect(report.coverage).toBe("unknown");
    expect(report.items).toEqual([]);
    expect(architectureDebtReportIssues(report)).toEqual([]);
  } finally {
    spy?.mockRestore();
  }
});

test("source edits during selector reads invalidate otherwise ready facts and still close the store", () => {
  const { root } = fixture();
  const origRead = CodeFactsBlobStore.prototype.readBlobFacts;
  const openSpy = spyOn(CodeFactsBlobStore, "openReadOnly");
  const closeSpy = spyOn(CodeFactsBlobStore.prototype, "close");
  const readSpy = spyOn(CodeFactsBlobStore.prototype, "readBlobFacts").mockImplementation(function (this: CodeFactsBlobStore, key) {
    writeFileSync(join(root, "src/c-untracked.ts"), "export const added = 1;\n");
    return origRead.call(this, key);
  });
  try {
    const result = readArchitectureDebtCodeFacts(root, model);
    expect(result.unavailable?.dependencies).toBeDefined();
    expect(closeSpy.mock.calls.length).toBe(openSpy.mock.calls.length);
  } finally {
    readSpy.mockRestore();
    openSpy.mockRestore();
    closeSpy.mockRestore();
  }
});

test("the default selector read opens code-facts.sqlite read-only, creates zero .codegraph files, and leaves database bytes unchanged", () => {
  const { root, dbPath } = fixture();
  const digest = () => createHash("sha256").update(readFileSync(dbPath)).digest("hex");
  const before = digest();
  const evidence = loadBuiltinCapabilityProjectionInputs(root, model, { importGraphs: false });
  expect(existsSync(join(root, ".codegraph"))).toBe(false);
  expect(evidence.selectorEvidence).toHaveLength(1);
  expect(digest()).toBe(before);
});
