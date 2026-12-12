import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REFACTOR_PROPOSAL_SCHEMA_VERSION,
  REFACTOR_REQUEST_SCHEMA_VERSION,
  REFACTOR_VERIFICATION_REQUEST_SCHEMA_VERSION,
  moduleStatisticsSnapshotInvariantIssues,
  parseRefactorDecisionFile,
  refactorDecisionPath,
  refactorProposalDigest,
  refactorScanInvariantIssues,
  refactorSnapshotScopeDigest,
  type ArchitectureEventV1,
  type JsonEnvelope,
  type ModuleStatisticsSnapshotV1,
  type RecommendationV3,
  type RefactorAssessmentV1,
  type RefactorProposalV1,
  type RefactorRequestV1
} from "@archcontext/contracts";
import { computeWorktreeDigest } from "@archcontext/core/architecture-domain";
import * as moduleStatistics from "@archcontext/core/module-statistics";
import * as builtinCodeFacts from "@archcontext/local-runtime/builtin-code-facts";
import { CodeFactsBlobStore } from "@archcontext/local-runtime/code-facts-store";
import { ProviderCodeFactsAdapter } from "@archcontext/local-runtime/builtin-code-facts";
import { indexCodeFactsFixture } from "../../../code-facts/builtin-code-facts/test/real-index";
import { readTrackedSourceFiles, listGitVisibleFiles } from "@archcontext/local-runtime/git-adapter";
import { MockCodeFactsProvider } from "@archcontext/local-runtime/test/builtin-code-facts-factories";
import { TestLocalStore } from "@archcontext/local-runtime/test/local-store-factories";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { REPOSITORY_REFACTOR_REQUEST, refactorRequestId } from "../src/refactor-scan";
import { createStartedDaemon, runDecideV2, runScanV2 } from "../src/index";
import { publishedSchemaIssues as publishedRuntimeSchemaIssues } from "../../../../contracts/test/published-schemas";

const PREVIOUS_STATE_DIR = process.env.ARCHCONTEXT_STATE_DIR;
const STATE_ROOT = mkdtempSync(join(tmpdir(), "archctx-refactor-scan-state-"));
process.env.ARCHCONTEXT_STATE_DIR = STATE_ROOT;

const roots: string[] = [];

afterAll(() => {
  if (PREVIOUS_STATE_DIR === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
  else process.env.ARCHCONTEXT_STATE_DIR = PREVIOUS_STATE_DIR;
  for (const root of [...roots, STATE_ROOT]) rmSync(root, { recursive: true, force: true });
});

const OWNED_FILE = "src/owned.ts";
const UNTRACKED_FILE = "src/never-committed.ts";
const EXTRA_FILE = "src/extra.ts";
const OWNER_NODE_ID = "module.refactor-scan-fixture";
const MOVED_FILE = "src/moved-underneath.ts";
const COMMITTER_DATE = "2026-04-05T06:07:08+00:00";
const SECOND_COMMITTER_DATE = "2026-04-06T06:07:08+00:00";
const THIRD_COMMITTER_DATE = "2026-04-07T06:07:08+00:00";

/**
 * Moves the tree from inside the daemon's own call graph. The cache replay read runs after a scan
 * has captured the worktree identity and before it materializes any input, and after a record has
 * validated the registered identity and before it appends: exactly the two windows a
 * time-of-check/time-of-use check has to close, and the only ones a test can enter honestly.
 */
class MutatingReplayLocalStore extends TestLocalStore {
  mutateOnNextReplay: (() => void) | undefined;
  readonly refactorEventAppends: ArchitectureEventV1[][] = [];

  override async readCacheEntry<T = unknown>(namespace: string, cacheKey: string): Promise<T | undefined> {
    if (namespace === "refactor_events") {
      const mutate = this.mutateOnNextReplay;
      this.mutateOnNextReplay = undefined;
      mutate?.();
    }
    return super.readCacheEntry<T>(namespace, cacheKey);
  }

  override async writeCacheEntry(namespace: string, cacheKey: string, value: unknown): Promise<void> {
    await super.writeCacheEntry(namespace, cacheKey, value);
    if (namespace === "refactor_events" && Array.isArray(value)) {
      this.refactorEventAppends.push(structuredClone(value) as ArchitectureEventV1[]);
    }
  }
}

function storedRefactorEvents(store: TestLocalStore): ArchitectureEventV1[] {
  return [...store.cache.entries()]
    .filter(([key]) => key.startsWith("refactor_events\0"))
    .flatMap(([, entry]) => entry.value as ArchitectureEventV1[]);
}

/** Reads the in-process registry a scan writes; nothing else can prove a scan registered nothing. */
function registeredAssessmentCount(daemon: unknown): number {
  return (daemon as { recommendationsService: { refactorAssessments: { size: number } } }).recommendationsService.refactorAssessments.size;
}

/** Commits everything currently in the tree at a fixed committer date. */
function commitFixture(root: string, message: string, committerDate: string): void {
  execFileSync("git", ["add", "-A"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=ArchContext Test",
      "-c",
      "user.email=archcontext@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      message,
      "--date",
      committerDate
    ],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_COMMITTER_DATE: committerDate }
    }
  );
}

/** A committed repository with one declared module that owns exactly `src/**`. */
function createFixtureRepo(options: { withModel?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "archctx-refactor-scan-"));
  roots.push(root);
  writeFileSync(join(root, "README.md"), "# refactor scan fixture\n", "utf8");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, OWNED_FILE), "export const owned = 1;\n", "utf8");
  if (options.withModel !== false) {
    initializeArchContextModel(root, "Refactor Scan App");
    writeFileSync(
      join(root, ".archcontext/model/nodes", `${OWNER_NODE_ID}.yaml`),
      [
        `id: "${OWNER_NODE_ID}"`,
        'kind: "module"',
        'name: "Refactor Scan Fixture"',
        'schemaVersion: "archcontext.node/v2"',
        "source:",
        "  include:",
        '    - "src/**"',
        'status: "active"',
        'summary: "Owns the fixture source tree."',
        ""
      ].join("\n"),
      "utf8"
    );
  }
  execFileSync("git", ["init"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  commitFixture(root, "fixture", COMMITTER_DATE);
  // The daemon must not observe the file the proposal names as missing for the wrong reason.
  writeFileSync(join(root, UNTRACKED_FILE), "export const never = 1;\n", "utf8");
  rmSync(join(root, UNTRACKED_FILE));
  return root;
}

function writeFixtureNode(root: string, nodeId: string, include?: string[]): void {
  writeFileSync(join(root, ".archcontext/model/nodes", `${nodeId}.yaml`), JSON.stringify({
    schemaVersion: "archcontext.node/v2",
    id: nodeId,
    kind: "module",
    name: nodeId,
    status: "active",
    summary: `Fixture module ${nodeId}.`,
    ...(include === undefined ? {} : { source: { include } })
  }));
}

function indexFixture(root: string): void {
  indexCodeFactsFixture(root);
}

/** The daemon clock is deliberately far from the commit date, so a clock read is visible. */
function startDaemon(store: TestLocalStore) {
  return createStartedDaemon({
    codeFacts: new ProviderCodeFactsAdapter(new MockCodeFactsProvider()),
    codeFactsProviderFactory: () => new MockCodeFactsProvider(),
    localStore: store,
    clock: () => "2026-12-31T23:59:59.000Z"
  });
}

function proposalFor(scopePaths: string[]): RefactorProposalV1 {
  const authored: RefactorProposalV1 = {
    schemaVersion: REFACTOR_PROPOSAL_SCHEMA_VERSION,
    authoredBy: { kind: "subagent", id: "agent.refactor-planner", source: "subagent" },
    intent: "Collapse the fixture module boundary.",
    scopePaths,
    targetOutcomes: [],
    killList: [],
    proposalDigest: ""
  };
  return { ...authored, proposalDigest: refactorProposalDigest(authored) };
}

function scanData(envelope: JsonEnvelope): {
  requestId: string;
  snapshotDigest: string;
  trackedFileCount: number;
  worktree: { headSha: string; worktreeDigest: string };
  snapshot: ModuleStatisticsSnapshotV1;
  assessment: RefactorAssessmentV1;
  proposal?: RefactorProposalV1;
  proposedRecommendations: RecommendationV3[];
  openRecommendations: RecommendationV3[];
} {
  expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
  return envelope.data as never;
}

/** The binding values of the recommendation as the test store holds them, for in-place edits. */
function storedRecommendationBindings(store: TestLocalStore, recommendationId: string): { evidenceId: string; provenance: { inputDigest: string } }[] {
  const found: { evidenceId: string; provenance: { inputDigest: string } }[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const value = node as { schemaVersion?: unknown; target?: { kind?: unknown; id?: unknown } };
    if (value.schemaVersion === "archcontext.evidence-binding/v1" && value.target?.kind === "recommendation" && value.target.id === recommendationId) {
      found.push(node as never);
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(storedRefactorEvents(store));
  return found;
}

function errorOf(envelope: JsonEnvelope): { code: string; message: string; reasonCode?: string } {
  return (envelope as { error?: { code: string; message: string; reasonCode?: string } }).error!;
}

function gitOut(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function suppressionReasons(envelope: JsonEnvelope): string[] {
  return ((envelope.data as { suppressed?: { reasonCode: string }[] }).suppressed ?? []).map((entry) => entry.reasonCode);
}

describe("daemon refactorScan", () => {
  test("measures the repository and returns a contract-valid scan envelope", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const envelope = await daemon.refactorScan(root);
      const data = scanData(envelope);

      expect(data.snapshot.schemaVersion).toBe("archcontext.module-statistics/v1");
      expect(moduleStatisticsSnapshotInvariantIssues(data.snapshot)).toEqual([]);
      expect(refactorScanInvariantIssues({ snapshot: data.snapshot, assessment: data.assessment })).toEqual([]);
      expect(data.assessment.statisticsSnapshotDigest).toBe(data.snapshot.snapshotDigest);
      expect(data.assessment.requestId).toBe(refactorRequestId(REPOSITORY_REFACTOR_REQUEST));
      expect(data.requestId).toBe(data.assessment.requestId);
      // No index in the fixture, so nothing attested this tree and the builder must say so.
      expect(data.snapshot.codeFacts).toMatchObject({ coverage: "unknown", indexedWorktreeDigest: null, truncated: true });
      expect(data.snapshot.modules.map((module) => module.nodeId)).toContain(OWNER_NODE_ID);
      expect(data.trackedFileCount).toBe(readTrackedSourceFiles(root).length);
      expect(data.proposal).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });

  test("dates both measurements by the HEAD committer date, never the daemon clock", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const data = scanData(await daemon.refactorScan(root));
      expect(data.snapshot.createdAt).toBe("2026-04-05T06:07:08.000Z");
      expect(data.assessment.createdAt).toBe("2026-04-05T06:07:08.000Z");
    } finally {
      await daemon.stop();
    }
  });

  test("two scans at the same HEAD are byte-identical", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const first = await daemon.refactorScan(root);
      const second = await daemon.refactorScan(root);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    } finally {
      await daemon.stop();
    }
  });

  test("registers the measurement so refactor record consumes exactly what was scanned", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const data = scanData(await daemon.refactorScan(root));
      const recorded = await daemon.refactorRecord(root, {
        assessmentDigest: data.assessment.assessmentDigest,
        expectedWorktreeDigest: computeWorktreeDigest(root, listGitVisibleFiles(root))
      });
      expect(recorded.ok).toBe(true);
      expect((recorded.data as { assessmentDigest: string }).assessmentDigest).toBe(data.assessment.assessmentDigest);
      // The scan itself appended nothing; only the record did.
      expect(storedRefactorEvents(store)).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  test("publishes the live worktree identity, so scan then record works over an existing ledger", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    let tick = 0;
    const daemon = await createStartedDaemon({
      codeFacts: new ProviderCodeFactsAdapter(new MockCodeFactsProvider()),
      codeFactsProviderFactory: () => new MockCodeFactsProvider(),
      localStore: store,
      clock: () => new Date(Date.parse("2026-12-31T23:59:00.000Z") + tick++ * 60_000).toISOString()
    });
    try {
      // Event #1: after this the ledger scope carries the identity of the tree as it is now.
      const seed = scanData(await daemon.refactorScan(root));
      const seededDigest = seed.worktree.worktreeDigest;
      expect(seededDigest).toBe(computeWorktreeDigest(root, listGitVisibleFiles(root)));
      expect(seed.worktree.headSha).toBe(gitOut(root, "rev-parse", "HEAD"));
      const seedRecord = await daemon.refactorRecord(root, {
        assessmentDigest: seed.assessment.assessmentDigest,
        expectedWorktreeDigest: seededDigest
      });
      expect(seedRecord.ok, JSON.stringify(seedRecord)).toBe(true);

      // Move the tree, so the last stored event's worktree identity is no longer current.
      writeFileSync(join(root, EXTRA_FILE), "export const extra = 1;\n", "utf8");
      commitFixture(root, "extra tracked file", SECOND_COMMITTER_DATE);
      const liveDigest = computeWorktreeDigest(root, listGitVisibleFiles(root));
      expect(liveDigest).not.toBe(seededDigest);

      const scan = scanData(await daemon.refactorScan(root));
      // The published identity is the tree as it is at scan time, not the last event's: both
      // fields are read back from git here, not just compared against the seeded pair.
      expect(scan.worktree.worktreeDigest).toBe(liveDigest);
      expect(scan.worktree.worktreeDigest).not.toBe(seededDigest);
      expect(scan.worktree.headSha).toBe(gitOut(root, "rev-parse", "HEAD"));
      expect(scan.worktree.headSha).not.toBe(seed.worktree.headSha);

      const recorded = await daemon.refactorRecord(root, {
        assessmentDigest: scan.assessment.assessmentDigest,
        expectedWorktreeDigest: scan.worktree.worktreeDigest
      });
      expect(recorded.ok, JSON.stringify(recorded)).toBe(true);

      // The same digests a second time are honestly reported as already open, not re-recorded.
      const again = await daemon.refactorRecord(root, {
        assessmentDigest: scan.assessment.assessmentDigest,
        expectedWorktreeDigest: scan.worktree.worktreeDigest
      });
      expect(again.ok, JSON.stringify(again)).toBe(true);
      expect(suppressionReasons(again)).toContain("duplicate-active-fingerprint");
    } finally {
      await daemon.stop();
    }
  });

  test("feeds the assessment the same tracked-file set the snapshot measured", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const owned = scanData(await daemon.refactorScan(root, {
        request: { schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION, scope: { kind: "repository" }, proposal: proposalFor([OWNED_FILE]) }
      }));
      // A tracked, declared file can only resolve to its owner if the classifier saw the same
      // tracked-file set the snapshot was built from.
      expect(owned.assessment.affectedNodeIds).toEqual([OWNER_NODE_ID]);
      expect(owned.assessment.scaleReasonCodes).not.toContain("unowned-paths");
      expect(owned.proposal?.proposalDigest).toBe(proposalFor([OWNED_FILE]).proposalDigest);

      // Single-variable control: same request, one path the commit does not carry.
      const untracked = scanData(await daemon.refactorScan(root, {
        request: { schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION, scope: { kind: "repository" }, proposal: proposalFor([UNTRACKED_FILE]) }
      }));
      expect(untracked.assessment.affectedNodeIds).toEqual([]);
      expect(untracked.assessment.scaleReasonCodes).toContain("unowned-paths");
    } finally {
      await daemon.stop();
    }
  });

  test("scopes CodeGraph imports and committed files to the selected seeds and their direct neighbors", async () => {
    const root = createFixtureRepo();
    const files = {
      [OWNED_FILE]: 'import { out } from "../neighbors/out"; export const owned = out;',
      [EXTRA_FILE]: 'import "../neighbors/transitive"; export const extra = 1;',
      "neighbors/out.ts": 'import "./transitive"; import { owned } from "../src/owned"; export const out = owned;',
      "neighbors/in.ts": 'import { owned } from "../src/owned"; export const incoming = owned;',
      "neighbors/transitive.ts": "export const transitive = 1;"
    };
    mkdirSync(join(root, "neighbors"));
    for (const [path, body] of Object.entries(files)) writeFileSync(join(root, path), `${body}\n`);
    writeFixtureNode(root, "module.out", ["neighbors/out.ts"]);
    writeFixtureNode(root, "module.in", ["neighbors/in.ts"]);
    writeFixtureNode(root, "module.transitive", ["neighbors/transitive.ts"]);
    writeFixtureNode(root, "module.unrelated");
    commitFixture(root, "scoped graph", SECOND_COMMITTER_DATE);
    indexFixture(root);
    const daemon = await startDaemon(new TestLocalStore());
    const allImports = spyOn(builtinCodeFacts, "builtinRepositoryImportPairs");
    try {
      const nodeScope = { kind: "node", nodeId: OWNER_NODE_ID } as const;
      const nodeScan = scanData(await daemon.refactorScan(root, { request: { ...REPOSITORY_REFACTOR_REQUEST, scope: nodeScope } }));
      expect(nodeScan.snapshot.scope).toEqual(nodeScope);
      expect(nodeScan.trackedFileCount).toBe(5);
      expect(nodeScan.snapshot.codeFacts).toMatchObject({ coverage: "complete", importNodeCount: 4 });
      expect(nodeScan.snapshot.moduleDependencies.map(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId])).toEqual([
        ["module.in", OWNER_NODE_ID],
        ["module.out", OWNER_NODE_ID],
        [OWNER_NODE_ID, "module.out"],
        [OWNER_NODE_ID, "module.transitive"]
      ]);
      expect(nodeScan.assessment.observations.map((observation) => observation.kind)).toEqual(["cycle"]);
      expect(nodeScan.openRecommendations).toEqual([]);

      const pathScope = { kind: "paths", paths: [OWNED_FILE] } as const satisfies RefactorRequestV1["scope"];
      const pathScanEnvelope = await daemon.refactorScan(root, {
        request: { ...REPOSITORY_REFACTOR_REQUEST, scope: pathScope, importNodeLimit: 3 }
      });
      const pathScan = scanData(pathScanEnvelope);
      expect(publishedRuntimeSchemaIssues("runtime/runtime-refactor-scan.schema.json", pathScanEnvelope.data)).toEqual([]);
      expect(pathScan.snapshot.scope).toEqual(pathScope);
      expect(pathScan.trackedFileCount).toBe(3);
      expect(pathScan.snapshot.codeFacts).toMatchObject({ coverage: "complete", importNodeCount: 3 });
      expect(pathScan.snapshot.modules.map((module) => module.nodeId)).toEqual(["module.in", "module.out", OWNER_NODE_ID]);
      expect(pathScan.snapshot.moduleDependencies).toHaveLength(3);
      expect(pathScan.proposedRecommendations.map((record) => record.recommendationId)).toEqual(
        nodeScan.proposedRecommendations.map((record) => record.recommendationId)
      );
      expect(allImports.mock.calls.filter((call) => call[4]?.scope === undefined)).toHaveLength(0);

      const decision = await daemon.recommendations(root, {
        command: "defer", approved: true, reason: "Revisit the scoped cycle later.",
        recommendationId: pathScan.proposedRecommendations[0]!.recommendationId, snapshotDigest: pathScan.snapshotDigest
      });
      expect(decision.ok, JSON.stringify(decision)).toBe(true);
      expect(decision.data).toMatchObject({ nextStatus: "deferred", implicitRecord: { assessmentDigest: pathScan.assessment.assessmentDigest } });
      expect(allImports.mock.calls.filter((call) => call[4]?.scope === undefined)).toHaveLength(0);

      const invalid = await daemon.refactorScan(root, { request: { ...REPOSITORY_REFACTOR_REQUEST, scope: { kind: "node", nodeId: "module.missing" } } });
      expect(errorOf(invalid)).toMatchObject({ code: "AC_SCHEMA_INVALID", reasonCode: "refactor-input-invalid" });
    } finally {
      allImports.mockRestore();
      await daemon.stop();
    }
  });

  test("rejects a request whose expected state no longer holds", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const staleHead = await daemon.refactorScan(root, {
        request: { schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION, scope: { kind: "repository" }, expectedHeadSha: "0".repeat(40) }
      });
      expect(staleHead.ok).toBe(false);
      expect(errorOf(staleHead).code).toBe("AC_REFACTOR_STALE");

      const staleWorktree = await daemon.refactorScan(root, {
        request: {
          schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
          scope: { kind: "repository" },
          expectedWorktreeDigest: `sha256:${"1".repeat(64)}`
        }
      });
      expect(staleWorktree.ok).toBe(false);
      expect(errorOf(staleWorktree).code).toBe("AC_REFACTOR_STALE");

      // The same request with the current state is accepted, so staleness is the only variable.
      const current = await daemon.refactorScan(root, {
        request: {
          schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
          scope: { kind: "repository" },
          expectedWorktreeDigest: computeWorktreeDigest(root, listGitVisibleFiles(root))
        }
      });
      expect(current.ok).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  test("fails closed when the repository declares no architecture model", async () => {
    const root = createFixtureRepo({ withModel: false });
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const envelope = await daemon.refactorScan(root);
      expect(envelope.ok).toBe(false);
      expect(errorOf(envelope).code).toBe("AC_MODEL_ADOPTION_REQUIRED");
    } finally {
      await daemon.stop();
    }
  });

  test("rejects a request that violates the frozen request invariants", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const badVersion = await daemon.refactorScan(root, {
        request: { schemaVersion: "archcontext.refactor-request/v0", scope: { kind: "repository" } } as unknown as RefactorRequestV1
      });
      expect(badVersion.ok).toBe(false);
      expect(errorOf(badVersion).code).toBe("AC_SCHEMA_INVALID");

      const emptyPaths = await daemon.refactorScan(root, {
        request: { schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION, scope: { kind: "paths", paths: [] } }
      });
      expect(emptyPaths.ok).toBe(false);
      expect(errorOf(emptyPaths).code).toBe("AC_SCHEMA_INVALID");

      const undeclaredNode = await daemon.refactorScan(root, {
        request: { schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION, scope: { kind: "node", nodeId: "module.not-declared" } }
      });
      expect(undeclaredNode.ok).toBe(false);
      expect(errorOf(undeclaredNode).code).toBe("AC_SCHEMA_INVALID");
    } finally {
      await daemon.stop();
    }
  });

  test("fails closed when the tree moves while the scan is reading it", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const capturedHead = gitOut(root, "rev-parse", "HEAD");
      // Fires after the identity is captured and before any input is materialized.
      store.mutateOnNextReplay = () => {
        writeFileSync(join(root, MOVED_FILE), "export const moved = 1;\n", "utf8");
        commitFixture(root, "moved under the scan", SECOND_COMMITTER_DATE);
      };

      const envelope = await daemon.refactorScan(root);

      expect(envelope.ok, JSON.stringify(envelope)).toBe(false);
      expect(errorOf(envelope).code).toBe("AC_REFACTOR_STALE");
      expect(errorOf(envelope).reasonCode).toBe("refactor-measurement-changed");
      expect(errorOf(envelope).reasonCode).toBe("refactor-measurement-changed");
      expect(gitOut(root, "rev-parse", "HEAD")).not.toBe(capturedHead);
      // Nothing measured under a mixed state may reach the registry `refactor record` reads.
      expect(registeredAssessmentCount(daemon)).toBe(0);
      expect(storedRefactorEvents(store)).toHaveLength(0);

      // Single-variable control: the same daemon and store, with the tree left alone.
      const settled = await daemon.refactorScan(root);
      expect(settled.ok, JSON.stringify(settled)).toBe(true);
      expect(registeredAssessmentCount(daemon)).toBe(1);
    } finally {
      await daemon.stop();
    }
  });

  test("appends nothing when the tree moves between the record identity check and the append", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const seed = scanData(await daemon.refactorScan(root));
      const seeded = await daemon.refactorRecord(root, {
        assessmentDigest: seed.assessment.assessmentDigest,
        expectedWorktreeDigest: seed.worktree.worktreeDigest
      });
      expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
      expect(storedRefactorEvents(store)).toHaveLength(1);

      writeFileSync(join(root, EXTRA_FILE), "export const extra = 1;\n", "utf8");
      commitFixture(root, "extra tracked file", SECOND_COMMITTER_DATE);
      const scan = scanData(await daemon.refactorScan(root));

      // Fires after the registered identity is validated and before the event is appended.
      store.mutateOnNextReplay = () => {
        writeFileSync(join(root, MOVED_FILE), "export const moved = 1;\n", "utf8");
        commitFixture(root, "moved under the record", THIRD_COMMITTER_DATE);
      };
      const recorded = await daemon.refactorRecord(root, {
        assessmentDigest: scan.assessment.assessmentDigest,
        expectedWorktreeDigest: scan.worktree.worktreeDigest
      });

      expect(recorded.ok, JSON.stringify(recorded)).toBe(false);
      expect(errorOf(recorded).code).toBe("AC_REFACTOR_STALE");
      expect(errorOf(recorded).reasonCode).toBe("refactor-record-snapshot-changed");
      expect(storedRefactorEvents(store)).toHaveLength(1);
      expect(store.refactorEventAppends).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  test("rejects a malformed input param at the dispatch boundary instead of throwing", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      // `null` is not an absent request: only an absent one selects the default repository scan.
      const nullRequest = await daemon.refactorScan(root, { request: null } as never);
      expect(nullRequest.ok, JSON.stringify(nullRequest)).toBe(false);
      expect(errorOf(nullRequest).code).toBe("AC_SCHEMA_INVALID");

      const scalarRequest = await daemon.refactorScan(root, { request: "repository" } as never);
      expect(scalarRequest.ok).toBe(false);
      expect(errorOf(scalarRequest).code).toBe("AC_SCHEMA_INVALID");

      const nullRecord = await daemon.refactorRecord(root, null as never);
      expect(nullRecord.ok, JSON.stringify(nullRecord)).toBe(false);
      expect(errorOf(nullRecord).code).toBe("AC_SCHEMA_INVALID");

      const badSelection = await daemon.refactorRecord(root, {
        assessmentDigest: `sha256:${"a".repeat(64)}`,
        expectedWorktreeDigest: `sha256:${"b".repeat(64)}`,
        selection: ["ok", 7]
      } as never);
      expect(badSelection.ok).toBe(false);
      expect(errorOf(badSelection).code).toBe("AC_SCHEMA_INVALID");
      expect(errorOf(badSelection).reasonCode).toBe("refactor-input-invalid");

      // A well-formed selection is still rejected: nothing consumes it, so honouring it would
      // record every planned recommendation under a narrower request.
      const wellFormedSelection = await daemon.refactorRecord(root, {
        assessmentDigest: `sha256:${"a".repeat(64)}`,
        expectedWorktreeDigest: `sha256:${"b".repeat(64)}`,
        selection: ["x"]
      } as never);
      expect(wellFormedSelection.ok, JSON.stringify(wellFormedSelection)).toBe(false);
      expect(errorOf(wellFormedSelection).code).toBe("AC_SCHEMA_INVALID");
      expect(errorOf(wellFormedSelection).reasonCode).toBe("refactor-input-invalid");
      expect(store.refactorEventAppends).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });

  test("derives requestId from the request payload alone", () => {
    const base: RefactorRequestV1 = { schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION, scope: { kind: "repository" } };
    expect(refactorRequestId(base)).toBe(refactorRequestId({ ...base }));
    expect(refactorRequestId(base)).toMatch(/^refactor_request\.[a-f0-9]{16}$/);
    expect(refactorRequestId({ ...base, scope: { kind: "node", nodeId: OWNER_NODE_ID } })).not.toBe(refactorRequestId(base));
  });
});

describe("deciding a scan candidate", () => {
  function lifecycleData(envelope: JsonEnvelope): {
    recommendationId: string;
    previousStatus: string;
    nextStatus: string;
    implicitRecord: { runId: string; recommendationIds: string[]; worktreeDigest: string; eventId: string } | null;
  } {
    expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
    return envelope.data as never;
  }

  test("reuses one measured snapshot for five Git decisions and rejects source or model drift", async () => {
    const root = createFixtureRepo();
    const modelPath = `.archcontext/model/nodes/${OWNER_NODE_ID}.yaml`;
    writeFileSync(join(root, OWNED_FILE), 'import "./extra"; export const owned = 1;\n');
    writeFileSync(join(root, EXTRA_FILE), "export const extra = 2;\n");
    for (let index = 0; index < 7; index += 1) writeFixtureNode(root, `module.unmapped-${index}`);
    commitFixture(root, "snapshot batch", SECOND_COMMITTER_DATE);
    indexFixture(root);
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    const measurement = spyOn(moduleStatistics, "measureModuleStatistics");
    const importRead = spyOn(builtinCodeFacts, "builtinRepositoryImportPairs");
    try {
      const scan = scanData(await daemon.refactorScan(root, { request: { ...REPOSITORY_REFACTOR_REQUEST, importNodeLimit: 11 } }));
      const ids = scan.proposedRecommendations.map((candidate) => candidate.recommendationId);
      expect(ids.length).toBeGreaterThanOrEqual(6);
      expect(scan.snapshot.codeFacts).toMatchObject({ coverage: "complete", importNodeCount: 1, edgeLimit: 11 });
      expect(scan.openRecommendations).toEqual([]);
      const commands = [["accept", "accepted"], ["defer", "deferred"], ["reject", "rejected"], ["accept", "accepted"], ["defer", "deferred"]] as const;
      for (const [index, [command, status]] of commands.entries()) {
        const recommendationId = ids[index]!;
        const decided = lifecycleData(await daemon.recommendations(root, {
          command, approved: true, recommendationId, reason: "Reviewed this observation.", snapshotDigest: scan.snapshotDigest
        }));
        expect(decided).toMatchObject({ recommendationId, previousStatus: "open", nextStatus: status });
        if (index === 0) {
          expect(decided.implicitRecord?.recommendationIds).toEqual(ids);
          expect(decided.implicitRecord).toMatchObject({ assessmentDigest: scan.assessment.assessmentDigest });
        } else {
          expect(decided.implicitRecord).toBeNull();
        }
        expect(JSON.parse(readFileSync(join(root, refactorDecisionPath(recommendationId)), "utf8"))).toMatchObject({ recommendationId, status });
        expect(gitOut(root, "rev-parse", "HEAD")).toBe(scan.worktree.headSha);
      }
      expect(computeWorktreeDigest(root, listGitVisibleFiles(root))).not.toBe(scan.worktree.worktreeDigest);
      const pendingId = ids[5]!;
      const decidePending = (snapshotDigest: string) => daemon.recommendations(root, {
        command: "reject", approved: true, recommendationId: pendingId, reason: "Superseded by new work.", snapshotDigest
      });
      expect(errorOf(await decidePending(`sha256:${"0".repeat(64)}`))).toMatchObject({ code: "AC_REFACTOR_STALE", reasonCode: "recommendation-snapshot-changed" });
      for (const path of [OWNED_FILE, modelPath]) {
        const original = readFileSync(join(root, path), "utf8");
        writeFileSync(join(root, path), `${original}\n`);
        expect(errorOf(await decidePending(scan.snapshotDigest))).toMatchObject({ code: "AC_REFACTOR_STALE", reasonCode: "recommendation-snapshot-changed" });
        writeFileSync(join(root, path), original);
      }
      const originalSource = readFileSync(join(root, OWNED_FILE), "utf8");
      store.mutateOnNextReplay = () => writeFileSync(join(root, OWNED_FILE), `${originalSource}
`);
      expect(errorOf(await decidePending(scan.snapshotDigest))).toMatchObject({ code: "AC_REFACTOR_STALE", reasonCode: "recommendation-snapshot-changed" });
      writeFileSync(join(root, OWNED_FILE), originalSource);
      expect(existsSync(join(root, refactorDecisionPath(pendingId)))).toBe(false);
      expect(store.refactorEventAppends).toHaveLength(5);
      expect(measurement).toHaveBeenCalledTimes(1);
      expect(importRead.mock.calls).toHaveLength(1);

      const pending = scan.proposedRecommendations[5]!;
      const nodeId = (pending.payload as { affectedNodeIds: string[] }).affectedNodeIds[0]!;
      const scoped = scanData(await daemon.refactorScan(root, { request: { ...REPOSITORY_REFACTOR_REQUEST, scope: { kind: "node", nodeId } } }));
      expect(scoped.openRecommendations.map((record) => record.recommendationId)).toEqual([pendingId]);
      expect(scoped.proposedRecommendations).toEqual([]);
      const after = scanData(await daemon.refactorScan(root));
      expect(after.openRecommendations.map((record) => record.recommendationId).sort()).toEqual(ids.slice(5).sort());
    } finally {
      measurement.mockRestore();
      importRead.mockRestore();
      await daemon.stop();
    }
  });

  test("a path-scoped rejection stays decided on a full scan with higher counts and verifies as stale", async () => {
    const root = createFixtureRepo();
    const target = "module.target";
    const constraintId = "constraint.fixture-boundary";
    mkdirSync(join(root, "target"));
    writeFileSync(join(root, "target/index.ts"), "export const target = 1;\n");
    for (const path of [OWNED_FILE, EXTRA_FILE]) {
      writeFileSync(join(root, path), 'import { target } from "../target/index"; export const value = target;\n');
    }
    writeFixtureNode(root, target, ["target/**"]);
    mkdirSync(join(root, ".archcontext/model/constraints"), { recursive: true });
    writeFileSync(join(root, ".archcontext/model/constraints", `${constraintId}.yaml`), JSON.stringify({
      schemaVersion: "archcontext.constraint/v1",
      id: constraintId,
      name: "Fixture boundary",
      severity: "error",
      scope: { nodes: [OWNER_NODE_ID] },
      rule: { type: "forbid-dependency", targets: [target] },
      rationale: "The source module cannot depend on the target."
    }));
    commitFixture(root, "two imports violate the same boundary", SECOND_COMMITTER_DATE);
    indexFixture(root);
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const scope = { kind: "paths", paths: [OWNED_FILE] } as const satisfies RefactorRequestV1["scope"];
      const scoped = scanData(await daemon.refactorScan(root, { request: { ...REPOSITORY_REFACTOR_REQUEST, scope } }));
      expect(scoped.assessment.observations).toContainEqual(expect.objectContaining({
        kind: "direction-violation", metrics: { directionViolationCount: 1 }
      }));
      const candidate = scoped.proposedRecommendations.find((record) => record.subject === OWNER_NODE_ID)!;
      const { recommendationId } = candidate;
      expect(lifecycleData(await daemon.recommendations(root, {
        command: "reject", approved: true, recommendationId, reason: "Keep this dependency for now.", snapshotDigest: scoped.snapshotDigest
      }))).toMatchObject({ recommendationId, nextStatus: "rejected" });
      const path = refactorDecisionPath(recommendationId);
      expect(parseRefactorDecisionFile(path, readFileSync(join(root, path), "utf8"))).toMatchObject({
        observationMetrics: { directionViolationCount: 1 }, observationScopeDigest: refactorSnapshotScopeDigest(scope)
      });

      const repoScan = await daemon.refactorScan(root);
      const full = scanData(repoScan);
      expect(full.worktree.headSha).toBe(scoped.worktree.headSha);
      expect(full.assessment.observations).toContainEqual(expect.objectContaining({
        kind: "direction-violation", metrics: { directionViolationCount: 2 }
      }));
      expect(full.proposedRecommendations.filter((record) => record.fingerprint === candidate.fingerprint)).toEqual([]);
      expect(suppressionReasons(repoScan)).toContain("decided-fingerprint");

      const verified = await daemon.refactorVerify(root, { schemaVersion: REFACTOR_VERIFICATION_REQUEST_SCHEMA_VERSION, recommendationId });
      expect(verified.ok, JSON.stringify(verified)).toBe(true);
      expect(verified.data).toMatchObject({
        disposition: "stale",
        resolveCommand: null,
        evidence: {
          residuals: expect.arrayContaining([expect.objectContaining({ code: "baseline-snapshot-scope-mismatch" })]),
          observedOutcomes: [expect.objectContaining({ observedValue: 2, direction: "unknown" })]
        }
      });
    } finally {
      await daemon.stop();
    }
  });

  test("records and decides a current candidate in one append, under the scan-time id", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const scan = scanData(await daemon.refactorScan(root));
      expect(scan.proposedRecommendations.length).toBeGreaterThan(1);
      const [first, second] = scan.proposedRecommendations.map((candidate) => candidate.recommendationId);

      // No assessment digest, no expected worktree digest: the id alone names the observation.
      const deferred = lifecycleData(await daemon.recommendations(root, {
        command: "defer", approved: true,
        recommendationId: first!,
        reason: "Not this sprint."
      }));
      expect(deferred).toMatchObject({ recommendationId: first, previousStatus: "open", nextStatus: "deferred" });
      expect(deferred.implicitRecord).not.toBeNull();
      expect(deferred.implicitRecord!.recommendationIds).toEqual(scan.proposedRecommendations.map((candidate) => candidate.recommendationId));
      expect(deferred.implicitRecord!.worktreeDigest).toBe(scan.worktree.worktreeDigest);
      // Record and decision are one transaction: one append carrying both events, record first.
      expect(store.refactorEventAppends).toHaveLength(1);
      expect(storedRefactorEvents(store).map((event) => event.eventType)).toEqual([
        "architecture.refactor.scan",
        "architecture.recommendation.lifecycle"
      ]);
      expect(storedRefactorEvents(store)[0]!.eventId).toBe(deferred.implicitRecord!.eventId);

      // The rest of the run is now recorded, so the next decision takes the ordinary path.
      const accepted = lifecycleData(await daemon.recommendations(root, {
        command: "accept", approved: true,
        recommendationId: second!,
        reason: "Worth doing."
      }));
      expect(accepted).toMatchObject({ recommendationId: second, previousStatus: "open", nextStatus: "accepted", implicitRecord: null });
      expect(store.refactorEventAppends).toHaveLength(2);

      // The daemon clock is fixed, so the implicit record and its decision share one `updatedAt`;
      // the decision is the later event and must be what the next transition starts from.
      const revisited = lifecycleData(await daemon.recommendations(root, {
        command: "accept", approved: true,
        recommendationId: first!,
        reason: "Pulled into this sprint after all."
      }));
      expect(revisited).toMatchObject({ previousStatus: "deferred", nextStatus: "accepted", implicitRecord: null });

      // A later explicit record of the same observations re-derives the same ids and is
      // suppressed: nothing is recorded twice and neither decision is reopened.
      const rescan = scanData(await daemon.refactorScan(root));
      expect(rescan.proposedRecommendations).toEqual([]);
      const recorded = await daemon.refactorRecord(root, {
        assessmentDigest: rescan.assessment.assessmentDigest,
        expectedWorktreeDigest: rescan.worktree.worktreeDigest
      });
      expect(recorded.ok, JSON.stringify(recorded)).toBe(true);
      expect((recorded.data as { recommendationIds: string[] }).recommendationIds).toEqual([]);
      const suppressed = (recorded.data as { suppressed: { reasonCode: string; previousRecommendationId: string }[] }).suppressed;
      expect(suppressed.map((entry) => entry.previousRecommendationId).sort()).toEqual(
        scan.proposedRecommendations.map((candidate) => candidate.recommendationId).sort()
      );
      expect(new Set(suppressed.map((entry) => entry.reasonCode))).toEqual(new Set(["duplicate-active-fingerprint"]));
    } finally {
      await daemon.stop();
    }
  });

  test("decides against the tree that is here now, not the one an earlier scan saw", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const scan = scanData(await daemon.refactorScan(root));
      const candidate = scan.proposedRecommendations[0]!.recommendationId;
      // The tree moves between scan and decision; the observation does not.
      writeFileSync(join(root, EXTRA_FILE), "export const extra = 1;\n", "utf8");
      commitFixture(root, "extra tracked file", SECOND_COMMITTER_DATE);
      const liveDigest = computeWorktreeDigest(root, listGitVisibleFiles(root));
      expect(liveDigest).not.toBe(scan.worktree.worktreeDigest);

      const rejected = lifecycleData(await daemon.recommendations(root, {
        command: "reject", approved: true,
        recommendationId: candidate,
        reason: "Generated file; ownership is intentional."
      }));
      expect(rejected).toMatchObject({ recommendationId: candidate, nextStatus: "rejected" });
      expect(rejected.implicitRecord!.worktreeDigest).toBe(liveDigest);
    } finally {
      await daemon.stop();
    }
  });

  test("an id that is neither recorded nor a current candidate is a typed not-found", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const missing = await daemon.recommendations(root, {
        command: "accept", approved: true,
        recommendationId: "recommendation.0000000000000000",
        reason: "Looks right."
      });
      expect(missing.ok).toBe(false);
      expect(errorOf(missing)).toMatchObject({ code: "AC_REFACTOR_STALE" });
      expect((missing as { error: { reasonCode?: string } }).error.reasonCode).toBe("recommendation-not-found");
      expect(errorOf(missing).reasonCode).toBe("recommendation-not-found");

      // `resolve` needs verify evidence bound to a record, so it never reaches the scan.
      const scan = scanData(await daemon.refactorScan(root));
      const unrecordedResolve = await daemon.recommendations(root, {
        command: "resolve", approved: true,
        recommendationId: scan.proposedRecommendations[0]!.recommendationId,
        reason: "Done."
      });
      expect(unrecordedResolve.ok).toBe(false);
      expect(errorOf(unrecordedResolve).code).toBe("AC_REFACTOR_STALE");
      expect(errorOf(unrecordedResolve).reasonCode).toBe("recommendation-not-found");
      expect(store.refactorEventAppends).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });

  test("appends nothing when the tree moves while the decision is measuring it", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const scan = scanData(await daemon.refactorScan(root));
      const candidate = scan.proposedRecommendations[0]!.recommendationId;
      // The first replay is the decision's own ledger read; the second runs after the scan
      // captured the tree's identity and before it materializes any input.
      store.mutateOnNextReplay = () => {
        store.mutateOnNextReplay = () => {
          writeFileSync(join(root, MOVED_FILE), "export const moved = 1;\n", "utf8");
          commitFixture(root, "moved under the decision", SECOND_COMMITTER_DATE);
        };
      };
      const decided = await daemon.recommendations(root, { command: "defer", approved: true, recommendationId: candidate, reason: "Later." });
      expect(decided.ok, JSON.stringify(decided)).toBe(false);
      expect(errorOf(decided).code).toBe("AC_REFACTOR_STALE");
      expect(store.refactorEventAppends).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });
});

/** Validates a real daemon response against the published runtime schema (#282). */
/** Full validation: every `$ref`, including the cross-file evidence-item/binding ones, is resolved. */
function publishedSchemaIssues(schemaFile: string, value: unknown) {
  return publishedRuntimeSchemaIssues(`runtime/${schemaFile}`, value);
}

describe("scan-time evidence and recommendations show", () => {
  interface ScanCandidate {
    recommendationId: string;
    subject: string;
    evidenceBindingIds: string[];
    explanation: string[];
    category: string;
    payload: { kind: string; affectedNodeIds: string[]; derivedOutcomes: unknown[]; metrics: Record<string, number | null>; signalIds: string[]; evidence: { kind: string } };
  }

  function scanWithEvidence(envelope: JsonEnvelope): {
    worktree: { headSha: string; worktreeDigest: string };
    assessment: RefactorAssessmentV1;
    proposedRecommendations: ScanCandidate[];
    evidenceItems: { evidenceId: string; kind: string }[];
    evidenceBindings: { bindingId: string; evidenceId: string; target: { kind: string; id: string } }[];
  } {
    expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
    return envelope.data as never;
  }

  function showData(envelope: JsonEnvelope): {
    recommendationId: string;
    source: string;
    status: string;
    recommendation: ScanCandidate;
    evidence: { items: { evidenceId: string; kind: string }[]; bindings: { bindingId: string; evidenceId: string }[] };
    baseline: { status: string; snapshotDigest: string | null };
    affectedModules: { nodeId: string }[];
    decisions: { action: string; reason: string }[];
    worktree: { worktreeDigest: string } | null;
    privacy: { writes: string };
  } {
    expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
    return envelope.data as never;
  }

  test("every scan candidate carries its evidence, outcomes and resolvable bindings", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const scan = scanWithEvidence(await daemon.refactorScan(root));
      expect(scan.proposedRecommendations.length).toBeGreaterThan(0);
      expect(publishedSchemaIssues("runtime-refactor-scan.schema.json", scan)).toEqual([]);
      for (const item of scan.evidenceItems) expect(publishedSchemaIssues("evidence-item.schema.json", item)).toEqual([]);
      const bindingIds = new Set(scan.evidenceBindings.map((binding) => binding.bindingId));
      const itemIds = new Set(scan.evidenceItems.map((item) => item.evidenceId));
      for (const candidate of scan.proposedRecommendations) {
        const observation = scan.assessment.observations.find((entry) => entry.kind === candidate.payload.kind && entry.subjectSelectorId === candidate.subject);
        expect(observation).toBeDefined();
        expect(candidate.payload.evidence).toEqual(observation!.evidence as never);
        expect(candidate.payload.metrics).toEqual(observation!.metrics);
        expect(candidate.payload.signalIds).toEqual(observation!.signalIds);
        // The same acceptance test the record will carry, visible before anything is recorded.
        expect(candidate.payload.derivedOutcomes.length).toBeGreaterThan(0);
        expect(candidate.explanation.join("\n")).not.toContain("Structural observation");
        for (const bindingId of candidate.evidenceBindingIds) {
          expect(bindingIds.has(bindingId)).toBe(true);
          const binding = scan.evidenceBindings.find((entry) => entry.bindingId === bindingId)!;
          expect(binding.target).toEqual({ kind: "recommendation", id: candidate.recommendationId });
          expect(itemIds.has(binding.evidenceId)).toBe(true);
        }
      }
    } finally {
      await daemon.stop();
    }
  });

  test("show answers a scan candidate and, after a decision, the recorded record by the same id", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const scan = scanWithEvidence(await daemon.refactorScan(root));
      const candidate = scan.proposedRecommendations[0]!;

      const before = showData(await daemon.recommendations(root, { command: "show", recommendationId: candidate.recommendationId }));
      expect(before).toMatchObject({
        recommendationId: candidate.recommendationId,
        source: "scan-candidate",
        status: "open",
        decisions: [],
        worktree: { worktreeDigest: scan.worktree.worktreeDigest },
        privacy: { writes: "none" }
      });
      expect(before.recommendation.payload.evidence).toEqual(candidate.payload.evidence);
      expect(before.evidence.bindings.map((binding) => binding.bindingId)).toEqual([...candidate.evidenceBindingIds].sort());
      expect(before.evidence.items.map((item) => item.kind)).toContain("module-statistics-snapshot");
      expect(before.baseline.status).toBe("measured");
      expect(publishedSchemaIssues("runtime-recommendation-show.schema.json", before)).toEqual([]);
      expect(before.affectedModules.map((module) => module.nodeId)).toEqual(candidate.payload.affectedNodeIds);
      expect(store.refactorEventAppends).toHaveLength(0);

      const decided = await daemon.recommendations(root, { command: "defer", approved: true, recommendationId: candidate.recommendationId, reason: "Next quarter." });
      expect(decided.ok, JSON.stringify(decided)).toBe(true);

      const after = showData(await daemon.recommendations(root, { command: "show", recommendationId: candidate.recommendationId }));
      expect(after).toMatchObject({ recommendationId: candidate.recommendationId, source: "ledger", status: "deferred", worktree: null });
      expect(after.decisions.map((decision) => [decision.action, decision.reason])).toEqual([["defer", "Next quarter."]]);
      expect(publishedSchemaIssues("runtime-recommendation-show.schema.json", after)).toEqual([]);
      for (const decision of after.decisions) expect(publishedSchemaIssues("recommendation-feedback.schema.json", decision)).toEqual([]);
      expect(after.recommendation.payload.evidence).toEqual(candidate.payload.evidence);
      expect(after.evidence.bindings.map((binding) => binding.bindingId)).toEqual(before.evidence.bindings.map((binding) => binding.bindingId));
      expect(after.baseline).toEqual(before.baseline);
      expect(after.affectedModules).toEqual(before.affectedModules);
    } finally {
      await daemon.stop();
    }
  });

  test("show returns a binding stored by 0.6.x as stored; the published show schema rejects its evidence-id inputDigest", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const candidate = scanWithEvidence(await daemon.refactorScan(root)).proposedRecommendations[0]!;
      const decided = await daemon.recommendations(root, { command: "defer", approved: true, recommendationId: candidate.recommendationId, reason: "Next quarter." });
      expect(decided.ok, JSON.stringify(decided)).toBe(true);
      // 0.6.x `refactor record` and `refactor verify` stored the evidence id in provenance.inputDigest.
      // Give the stored binding that shape: replay keeps a binding as written and never rewrites it.
      const stored = storedRecommendationBindings(store, candidate.recommendationId);
      expect(stored.length).toBeGreaterThan(0);
      for (const binding of stored) binding.provenance.inputDigest = binding.evidenceId;

      const shown = showData(await daemon.recommendations(root, { command: "show", recommendationId: candidate.recommendationId }));
      expect(shown.source).toBe("ledger");
      const bindings = shown.evidence.bindings as unknown as { evidenceId: string; provenance: { inputDigest: string } }[];
      expect(bindings.length).toBe(stored.length);
      for (const binding of bindings) expect(binding.provenance.inputDigest).toBe(binding.evidenceId);
      const issues = publishedSchemaIssues("runtime-recommendation-show.schema.json", shown);
      expect(issues.length).toBeGreaterThan(0);
      for (const issue of issues) expect(issue.path).toMatch(/^\$\.evidence\.bindings\[\d+\]\.provenance\.inputDigest$/);
    } finally {
      await daemon.stop();
    }
  });

  test("show on an id that is neither recorded nor scanned is a typed not-found and writes nothing", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const missing = await daemon.recommendations(root, { command: "show", recommendationId: "recommendation.ffffffffffffffff" });
      expect(missing.ok).toBe(false);
      expect(errorOf(missing).code).toBe("AC_REFACTOR_STALE");
      const noId = await daemon.recommendations(root, { command: "show" });
      expect(noId.ok).toBe(false);
      expect(errorOf(noId).code).toBe("AC_SCHEMA_INVALID");
      expect(store.refactorEventAppends).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });
});

/** Declares `count` modules with no source footprint: each is one more `undeclared-footprint` candidate. */
function declareUnfootprintedModules(root: string, count: number, idPrefix: string): string[] {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const id = `${idPrefix}-${index}`;
    ids.push(id);
    writeFileSync(
      join(root, ".archcontext/model/nodes", `${id}.yaml`),
      [`id: "${id}"`, 'kind: "module"', `name: "Module ${index}"`, 'schemaVersion: "archcontext.node/v2"', 'status: "active"', 'summary: "Declares no footprint."', ""].join("\n"),
      "utf8"
    );
  }
  return ids;
}

describe("a rejected or waived suggestion stays decided", () => {
  function decidedData(envelope: JsonEnvelope): { nextStatus: string; implicitRecord: { recommendationIds: string[] } | null } {
    expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
    return envelope.data as never;
  }

  for (const [command, status] of [["reject", "rejected"], ["waive", "waived"]] as const) {
    test(`${command} A, decide B through the scan-candidate path, scan again: A stays hidden`, async () => {
      const root = createFixtureRepo();
      const store = new MutatingReplayLocalStore();
      const daemon = await startDaemon(store);
      try {
        const first = scanData(await daemon.refactorScan(root));
        const a = first.proposedRecommendations[0]!.recommendationId;
        expect(decidedData(await daemon.recommendations(root, { command, approved: true, recommendationId: a, reason: "Intentional." })).nextStatus).toBe(status);

        // A new observation B appears at a later commit; A's measured fact does not change.
        const [laterNode] = declareUnfootprintedModules(root, 1, "module.later");
        commitFixture(root, "a module with no footprint", SECOND_COMMITTER_DATE);
        const second = scanData(await daemon.refactorScan(root));
        const proposedIds = second.proposedRecommendations.map((candidate) => candidate.recommendationId);
        expect(proposedIds).not.toContain(a);
        expect((second as unknown as { suppressed: { reasonCode: string; previousRecommendationId: string }[] }).suppressed)
          .toContainEqual(expect.objectContaining({ reasonCode: "decided-fingerprint", previousRecommendationId: a }));
        const b = second.proposedRecommendations.find((candidate) => (candidate as unknown as { subject: string }).subject === laterNode)!.recommendationId;

        // B is not recorded yet, so this decision records the whole run and then decides B.
        const decidedB = decidedData(await daemon.recommendations(root, { command: "accept", approved: true, recommendationId: b, reason: "Worth doing." }));
        expect(decidedB.implicitRecord).not.toBeNull();
        expect(decidedB.implicitRecord!.recommendationIds).not.toContain(a);

        const third = scanData(await daemon.refactorScan(root));
        expect(third.proposedRecommendations.map((candidate) => candidate.recommendationId)).not.toContain(a);
        const shown = await daemon.recommendations(root, { command: "show", recommendationId: a });
        expect(shown.ok, JSON.stringify(shown)).toBe(true);
        expect(shown.data).toMatchObject({ source: "ledger", status });
        const listed = await daemon.recommendations(root, { command: "list", status });
        expect((listed.data as { recommendations: { recommendationId: string }[] }).recommendations.map((entry) => entry.recommendationId)).toEqual([a]);
        const reopened = await daemon.recommendations(root, { command: "list", status: "open" });
        expect((reopened.data as { recommendations: { recommendationId: string }[] }).recommendations.map((entry) => entry.recommendationId)).not.toContain(a);
      } finally {
        await daemon.stop();
      }
    });
  }
});

describe("refactor scan limits", () => {
  test("the scan reports the evidence sample limit and the candidate cap", async () => {
    const root = createFixtureRepo();
    declareUnfootprintedModules(root, 30, "module.capped");
    commitFixture(root, "more candidates than the cap", SECOND_COMMITTER_DATE);
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const envelope = await daemon.refactorScan(root);
      const data = envelope.data as {
        proposedRecommendations: unknown[];
        limits: Record<string, number>;
        recording: { recordable: boolean; reasonCode: string | null; measuredBytes: number; limitBytes: number };
      };
      expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
      expect(data.proposedRecommendations).toHaveLength(25);
      expect(data.limits).toEqual({
        evidenceSampleLimit: 20,
        maxEvidenceSampleLimit: 20,
        maxRecommendationsPerRun: 25,
        candidateCount: data.limits.candidateCount!,
        omittedCandidateCount: data.limits.candidateCount! - 25
      });
      expect(data.limits.candidateCount).toBeGreaterThanOrEqual(31);
      expect(data.recording).toMatchObject({ recordable: true, reasonCode: null, limitBytes: 262_144 });
      expect(data.recording.measuredBytes).toBeLessThanOrEqual(data.recording.limitBytes);
      expect((data as { recordCommand?: string }).recordCommand).toStartWith("archctx refactor record --assessment-digest ");

      // V2 scan filters non-V2 observations (such as undeclared-footprint) before the cap and
      // reports limits honestly; V2 decide rejects non-V2 recommendation IDs consistently.
      const v2Scan = runScanV2(root);
      expect(v2Scan.findings).toEqual([]);
      expect(v2Scan.limits).toEqual({
        maxRecommendationsPerRun: 25,
        candidateCount: 0,
        keptCandidateCount: 0,
        omittedCandidateCount: 0,
        evidenceSampleLimit: 20,
        maxEvidenceSampleLimit: 20
      });
      const nonV2Id = (data.proposedRecommendations[0] as { recommendationId: string }).recommendationId;
      expect(() => runDecideV2(root, { action: "waive", recommendationId: nonV2Id, reason: "non-v2 must not be decidable in v2" })).toThrow();
    } finally {
      await daemon.stop();
    }
  });

  test("an unrecordable run is still scanned; record, decide and candidate show refuse it with a typed size error", async () => {
    const root = createFixtureRepo();
    // Each declared module rides in the baseline snapshot the recording event embeds whole.
    declareUnfootprintedModules(root, 320, `module.${"x".repeat(100)}`);
    commitFixture(root, "a model too large for one ledger event", SECOND_COMMITTER_DATE);
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const envelope = await daemon.refactorScan(root);
      expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
      const data = envelope.data as unknown as {
        assessment: RefactorAssessmentV1;
        worktree: { worktreeDigest: string };
        proposedRecommendations: { recommendationId: string }[];
        limits: { evidenceSampleLimit: number };
        recording: { recordable: boolean; reasonCode: string | null; measuredBytes: number; limitBytes: number };
      };
      expect(data.recording).toMatchObject({ recordable: false, reasonCode: "refactor-run-exceeds-ledger-size-limit", limitBytes: 262_144 });
      expect(data.recording.measuredBytes).toBeGreaterThan(data.recording.limitBytes);
      expect(data.limits.evidenceSampleLimit).toBe(0);
      expect(data.proposedRecommendations.length).toBeGreaterThan(0);
      // A command that can only fail is not offered.
      expect("recordCommand" in data).toBe(false);

      const expectTooLarge = (refused: JsonEnvelope) => {
        expect(refused.ok, JSON.stringify(refused)).toBe(false);
        expect((refused as { error: unknown }).error).toMatchObject({
          code: "AC_REFACTOR_RUN_TOO_LARGE",
          reasonCode: "refactor-run-exceeds-ledger-size-limit",
          retryable: false,
          details: { limitBytes: 262_144 }
        });
        const details = (refused as unknown as { error: { details: { measuredBytes: number } } }).error.details;
        expect(details.measuredBytes).toBeGreaterThan(262_144);
      };
      expectTooLarge(await daemon.refactorRecord(root, {
        assessmentDigest: data.assessment.assessmentDigest,
        expectedWorktreeDigest: data.worktree.worktreeDigest
      }));
      const candidate = data.proposedRecommendations[0]!.recommendationId;
      expectTooLarge(await daemon.recommendations(root, { command: "defer", approved: true, recommendationId: candidate, reason: "Later." }));
      const shownTooLarge = await daemon.recommendations(root, { command: "show", recommendationId: candidate });
      expect(shownTooLarge.ok, JSON.stringify(shownTooLarge)).toBe(true);
      expect((shownTooLarge.data as { recording?: { recordable: boolean } }).recording?.recordable).toBe(false);
      expect(store.refactorEventAppends).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });
});

describe("recommendation decisions and listing", () => {
  test("a stale --expected-worktree-digest on a decision is AC_REFACTOR_STALE, like refactor record", async () => {
    const root = createFixtureRepo();
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const scan = scanData(await daemon.refactorScan(root));
      const stale = await daemon.recommendations(root, {
        command: "accept", approved: true,
        recommendationId: scan.proposedRecommendations[0]!.recommendationId,
        reason: "Looks right.",
        expectedWorktreeDigest: `sha256:${"1".repeat(64)}`
      });
      expect(stale.ok, JSON.stringify(stale)).toBe(false);
      expect(errorOf(stale)).toMatchObject({ code: "AC_REFACTOR_STALE", reasonCode: "worktree-claim-changed", action: "rerun-refactor-scan", details: { expectedWorktreeDigest: `sha256:${"1".repeat(64)}`, actualWorktreeDigest: scan.worktree.worktreeDigest } });
      expect(stale.requestId).toBe("recommendations.accept");
      expect(store.refactorEventAppends).toHaveLength(0);

      const current = await daemon.recommendations(root, {
        command: "accept", approved: true,
        recommendationId: scan.proposedRecommendations[0]!.recommendationId,
        reason: "Looks right.",
        expectedWorktreeDigest: scan.worktree.worktreeDigest
      });
      expect(current.ok, JSON.stringify(current)).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  test("list --status returns every latest record in that status, with no book budget", async () => {
    const root = createFixtureRepo();
    declareUnfootprintedModules(root, 30, "module.listed");
    commitFixture(root, "more records than the book shows", SECOND_COMMITTER_DATE);
    const store = new MutatingReplayLocalStore();
    const daemon = await startDaemon(store);
    try {
      const scan = scanData(await daemon.refactorScan(root));
      const recorded = await daemon.refactorRecord(root, {
        assessmentDigest: scan.assessment.assessmentDigest,
        expectedWorktreeDigest: scan.worktree.worktreeDigest
      });
      expect(recorded.ok, JSON.stringify(recorded)).toBe(true);
      const ids = scan.proposedRecommendations.map((candidate) => candidate.recommendationId);
      expect(ids).toHaveLength(25);
      const rejected = ids[0]!;
      expect((await daemon.recommendations(root, { command: "reject", approved: true, recommendationId: rejected, reason: "Intentional." })).ok).toBe(true);

      const open = await daemon.recommendations(root, { command: "list", status: "open" });
      expect(open.ok, JSON.stringify(open)).toBe(true);
      const openData = open.data as { schemaVersion: string; status: string; count: number; recommendations: { recommendationId: string; status: string }[] };
      expect(openData).toMatchObject({ schemaVersion: "archcontext.runtime-recommendation-list/v1", status: "open", count: 24 });
      expect(openData.recommendations.map((entry) => entry.recommendationId).sort()).toEqual(ids.filter((id) => id !== rejected).sort());
      expect(new Set(openData.recommendations.map((entry) => entry.status))).toEqual(new Set(["open"]));

      const decided = await daemon.recommendations(root, { command: "list", status: "rejected" });
      expect(decided.data).toMatchObject({ count: 1, recommendations: [{ recommendationId: rejected, status: "rejected" }] });

      const allStatuses = await daemon.recommendations(root, { command: "list" });
      expect(allStatuses.ok, JSON.stringify(allStatuses)).toBe(true);
      expect((allStatuses.data as { status: string; count: number }).status).toBe("all");
      expect((allStatuses.data as { count: number }).count).toBe(25);

      const invalid = await daemon.recommendations(root, { command: "list", status: "closed" as never });
      expect(invalid.ok).toBe(false);
      expect(errorOf(invalid).code).toBe("AC_SCHEMA_INVALID");
    } finally {
      await daemon.stop();
    }
  });
});

describe("published refactor schemas", () => {
  test("default and proposal scans, and every candidate of both categories, validate against the published schemas", async () => {
    const root = createFixtureRepo();
    const daemon = await startDaemon(new TestLocalStore());
    try {
      const request: RefactorRequestV1 = {
        schemaVersion: REFACTOR_REQUEST_SCHEMA_VERSION,
        scope: { kind: "paths", paths: [OWNED_FILE] },
        proposal: proposalFor([OWNED_FILE])
      };
      const categories = new Set<string>();
      for (const scan of [await daemon.refactorScan(root), await daemon.refactorScan(root, { request })]) {
        const data = scanData(scan);
        expect(publishedSchemaIssues("runtime-refactor-scan.schema.json", data)).toEqual([]);
        for (const recommendation of data.proposedRecommendations as unknown as { category: string }[]) {
          expect(publishedSchemaIssues("recommendation-v3.schema.json", recommendation)).toEqual([]);
          categories.add(recommendation.category);
        }
      }
      expect([...categories].sort()).toEqual(["refactor_proposal", "structural_observation"]);
    } finally {
      await daemon.stop();
    }
  });
});
