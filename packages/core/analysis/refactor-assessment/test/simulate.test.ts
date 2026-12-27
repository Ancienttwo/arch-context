import { describe, expect, test } from "bun:test";
import type { RefactorSimulationMoveV1 } from "@archcontext/contracts";
import type { NativeModel } from "@archcontext/core/architecture-domain";
import { simulateRefactorPlan } from "../src/index";
import { CYCLE_EDGES, MODEL, WORKTREE_DIGEST, makeSnapshot, makeSnapshotInput, structureOf } from "./factories";

describe("simulateRefactorPlan (#638, P2 Invariant #3)", () => {
  test("computes honest measured deltas for whole-file moves and unmeasured status for symbol subsets and extract/invert", () => {
    const snapshot = makeSnapshot({ importEdges: CYCLE_EDGES });
    const structure = structureOf(snapshot);
    const snapInput = makeSnapshotInput({ importEdges: CYCLE_EDGES });

    const wholeFileMove = simulateRefactorPlan({
      snapshot,
      structure,
      model: MODEL,
      repository: snapInput.repository,
      worktree: snapInput.worktree,
      trackedFiles: snapInput.trackedFiles,
      importEdges: CYCLE_EDGES,
      workspacePackages: [],
      truncated: false,
      edgeLimit: 20_000,
      codeFacts: {
        version: snapshot.codeFacts.version,
        binaryDigest: snapshot.codeFacts.binaryDigest,
        availability: "ready",
        indexedWorktreeDigest: WORKTREE_DIGEST
      },
      createdAt: "2026-11-22T00:00:00.000Z",
      moves: [{ path: "src/m/a/x.ts", toNodeId: "module.c" }],
      targetSubject: "pair:component.a|module.c"
    });

    expect(wholeFileMove.measurementStatus).toBe("measured");
    expect(wholeFileMove.metricsDelta.before.crossModuleCycleCount).toBe(2);
    expect(wholeFileMove.metricsDelta.after?.crossModuleCycleCount).toBe(0);
    expect(wholeFileMove.metricsDelta.delta?.crossModuleCycleCount).toBe(-2);
    expect(wholeFileMove.resolvedCycles).toContain("component.a<->module.c");
    expect(wholeFileMove.privacy).toEqual({
      writes: "none",
      rawSourcePersisted: false,
      rawDiffPersisted: false,
      promptPersisted: false
    });

    const unmeasuredExtract = wholeFileMove.cutCandidates.find((c) => c.strategy === "extract-shared-leaf");
    const unmeasuredInvert = wholeFileMove.cutCandidates.find((c) => c.strategy === "invert-interface");
    expect(unmeasuredExtract).toMatchObject({
      measured: false,
      measurementStatus: "unmeasured",
      thinDirectionEdgeDelta: null,
      breaksPair: null
    });
    expect(unmeasuredInvert).toMatchObject({
      measured: false,
      measurementStatus: "unmeasured",
      thinDirectionEdgeDelta: null,
      breaksPair: null
    });

    const symbolSubset = simulateRefactorPlan({
      snapshot,
      structure,
      model: MODEL,
      repository: snapInput.repository,
      worktree: snapInput.worktree,
      trackedFiles: snapInput.trackedFiles,
      importEdges: CYCLE_EDGES,
      workspacePackages: [],
      truncated: false,
      edgeLimit: 20_000,
      codeFacts: {
        version: snapshot.codeFacts.version,
        binaryDigest: snapshot.codeFacts.binaryDigest,
        availability: "ready",
        indexedWorktreeDigest: WORKTREE_DIGEST
      },
      createdAt: "2026-11-22T00:00:00.000Z",
      moves: [{ path: "src/m/a/x.ts", toNodeId: "module.c", symbols: ["movedFn"] }],
      targetSubject: "pair:component.a|module.c"
    });

    expect(symbolSubset.measurementStatus).toBe("unmeasured");
    expect(symbolSubset.unmeasuredReasons).toContain("symbol-subset-rewrite-unmodeled");
    expect(symbolSubset.metricsDelta.after).toBeNull();
    expect(symbolSubset.metricsDelta.delta).toBeNull();
  });
});

describe("virtual moves must transfer ownership (#716)", () => {
  const PAIR_FILES = [{ path: "src/a/x.ts", lineCount: 3 }, { path: "src/b/y.ts", lineCount: 3 }];
  const PAIR_EDGES = [
    { from: "src/a/x.ts", specifier: "../b/y", to: "src/b/y.ts" },
    { from: "src/b/y.ts", specifier: "../a/x", to: "src/a/x.ts" }
  ];
  const simulate = (excludeOfB: string[], moves: RefactorSimulationMoveV1[]) => {
    const model: NativeModel = {
      nodes: [
        { id: "module.a", kind: "module", name: "A", source: { include: ["src/a/**"] } },
        { id: "module.b", kind: "module", name: "B", source: { include: ["src/b/**"], exclude: excludeOfB } }
      ],
      relations: []
    };
    const input = makeSnapshotInput({ model, trackedFiles: PAIR_FILES, importEdges: PAIR_EDGES });
    const snapshot = makeSnapshot(input);
    return simulateRefactorPlan({
      ...input,
      snapshot,
      structure: structureOf(snapshot),
      moves,
      targetSubject: "pair:module.a|module.b"
    });
  };
  const UNMEASURED = {
    measurementStatus: "unmeasured",
    metricsDelta: { after: null, delta: null },
    resolvedCycles: [],
    newlyIntroducedCycles: []
  };
  const MOVE_TO_B = { path: "src/a/x.ts", toNodeId: "module.b" };

  test("a destination glob that excludes the moved file leaves the move and its cut candidate unmeasured", () => {
    const result = simulate(["src/a/**"], [MOVE_TO_B]);
    expect(result.metricsDelta.before.crossModuleCycleCount).toBeGreaterThan(0);
    expect(result).toMatchObject({ ...UNMEASURED, unmeasuredReasons: ["destination-does-not-own-moved-path"] });

    const byDestination = (nodeId: string) => result.cutCandidates.find((candidate) => candidate.moves[0]?.toNodeId === nodeId);
    expect(byDestination("module.b")).toMatchObject({
      measured: false,
      measurementStatus: "unmeasured",
      thinDirectionEdgeDelta: null,
      crossModuleCycleDelta: null,
      directionViolationDelta: null,
      newlyIntroducedViolationCount: null,
      breaksPair: null
    });
    // The reverse move really transfers ownership, so it keeps its measurement.
    expect(byDestination("module.a")).toMatchObject({ measured: true, breaksPair: true });
  });

  test("a literal exclusion of the moved file is lifted and the cut is measured", () => {
    const result = simulate(["src/a/x.ts"], [MOVE_TO_B]);
    expect(result).toMatchObject({ measurementStatus: "measured", unmeasuredReasons: [], resolvedCycles: ["module.a<->module.b"] });
    expect(result.metricsDelta.after?.crossModuleCycleCount).toBe(0);
    expect(result.cutCandidates.find((candidate) => candidate.moves[0]?.toNodeId === "module.b")).toMatchObject({ measured: true, breaksPair: true });
  });

  test("a path outside the tracked files is not a measured transfer, alone or beside a valid move", () => {
    const missing = { path: "src/a/missing.ts", toNodeId: "module.b" };
    for (const moves of [[missing], [MOVE_TO_B, missing]]) {
      expect(simulate([], moves)).toMatchObject({ ...UNMEASURED, unmeasuredReasons: ["moved-path-untracked"] });
    }
  });

  test("one file moved to two destinations is unmeasured", () => {
    const result = simulate([], [MOVE_TO_B, { path: "src/a/x.ts", toNodeId: "module.a" }]);
    expect(result).toMatchObject({ ...UNMEASURED, unmeasuredReasons: ["destination-does-not-own-moved-path"] });
  });
});
