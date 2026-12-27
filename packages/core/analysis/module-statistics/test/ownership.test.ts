import { describe, expect, test } from "bun:test";
import { resolveArchitectureOwnerForPath, type NativeModel } from "@archcontext/core/architecture-domain";
import { buildModuleStatisticsSnapshot, resolveOwnership } from "../src/index";
import { MODEL, TRACKED_FILES, makeInput } from "./factories";

const PATHS = TRACKED_FILES.map((file) => file.path);

describe("tracked file ownership under the PRD ancestor rule", () => {
  test("the deepest node on one parent chain owns the file, not the ancestor that also matches", () => {
    const ownership = resolveOwnership(MODEL.nodes, PATHS);

    // `packages/core/**` and `packages/core/pressure-engine/**` both match, and the component is a
    // descendant of the module, so the component owns it outright: no ambiguity, no double count.
    expect(ownership.byPath.get("packages/core/pressure-engine/engine.ts")).toEqual({
      owners: ["component.pressure"],
      ambiguous: false
    });
    expect(ownership.filesByNode.get("component.pressure")).toEqual([
      "packages/core/pressure-engine/engine.ts",
      "packages/core/pressure-engine/src/index.ts"
    ]);
    // The module keeps only what no descendant took: `engine.ts` is gone, the contested
    // `shared/util.ts` stays because no descendant of `module.core` claims it.
    expect(ownership.filesByNode.get("module.core")).toEqual([
      "packages/core/index.ts",
      "packages/core/shared/util.ts"
    ]);
  });

  test("claimants that are not on one parent chain stay contested instead of being arbitrated", () => {
    const ownership = resolveOwnership(MODEL.nodes, PATHS);

    // `component.shared` sits under `module.runtime`, so it is not a descendant of `module.core`:
    // neither claim outranks the other and both keep the file.
    expect(ownership.byPath.get("packages/core/shared/util.ts")).toEqual({
      owners: ["component.shared", "module.core"],
      ambiguous: true
    });
    expect(ownership.multiplyOwnedFileCount).toBe(1);
    expect(ownership.filesByNode.get("component.shared")).toEqual(["packages/core/shared/util.ts"]);

    const snapshot = buildModuleStatisticsSnapshot(makeInput());
    const flagged = snapshot.modules.filter((module) => module.uncertainty.ambiguousOwnership).map((module) => module.nodeId);
    expect(flagged).toEqual(["component.shared", "module.core"]);
    expect(snapshot.codeFacts.reasonCodes).toContain("ownership-ambiguous");
  });

  test("source.exclude is applied before source.include, and unmatched paths stay unowned", () => {
    const ownership = resolveOwnership(MODEL.nodes, PATHS);

    // Excluded by `packages/core/**/test/**` even though `packages/core/**` matches.
    expect(ownership.byPath.get("packages/core/test/core.test.ts")).toEqual({ owners: [], ambiguous: false });
    expect(ownership.byPath.get("docs/readme.md")).toEqual({ owners: [], ambiguous: false });
    expect(ownership.byPath.get("packages/tools/gen.ts")).toEqual({ owners: [], ambiguous: false });
    expect(ownership.ownedFileCount).toBe(5);
    expect([...ownership.byPath.values()].filter((resolution) => resolution.owners.length === 0)).toHaveLength(3);
  });

  test("only unclaimed files under a declared source root that no node excludes count as unowned", () => {
    const ownership = resolveOwnership(MODEL.nodes, PATHS);

    // `packages/tools/gen.ts` sits under `packages/`, where the model declares source, so it is a
    // gap. `docs/readme.md` is outside every declared root and the test file is excluded on
    // purpose: neither is something a model change is meant to claim.
    expect(ownership.unownedFileCount).toBe(1);
  });

  test("a glob spanning the repository root keeps every unclaimed, unexcluded file in scope", () => {
    const nodes = [
      { id: "module.src", kind: "module", name: "Src", source: { include: ["src/**"] } },
      { id: "module.config", kind: "module", name: "Config", source: { include: ["*.json", "README.md"] } }
    ];
    expect(resolveOwnership(nodes, ["README.md", "docs/a.md", "package.json", "src/a.ts"]).unownedFileCount).toBe(1);
  });

  test("a literal root-level include declares only itself, not the repository root", () => {
    const nodes = [
      { id: "module.src", kind: "module", name: "Src", source: { include: ["src/app/**", "package.json"] } }
    ];
    const ownership = resolveOwnership(nodes, ["docs/a.md", "package.json", "src/app/a.ts", "src/util/b.ts"]);
    // `src/util/b.ts` is a new directory beside a modeled one: an actionable gap.
    expect(ownership.unownedFileCount).toBe(1);
    expect(ownership.byPath.get("src/util/b.ts")).toEqual({ owners: [], ambiguous: false });
  });

  test("a model that declares no source keeps the whole repository in scope", () => {
    const nodes = [{ id: "module.only", kind: "module", name: "Only" }];
    expect(resolveOwnership(nodes, ["docs/a.md", "src/a.ts"]).unownedFileCount).toBe(2);
  });

  test("a node without source.include declares no footprint and owns nothing", () => {
    const snapshot = buildModuleStatisticsSnapshot(makeInput());
    const undeclared = snapshot.modules.find((module) => module.nodeId === "node.undeclared")!;

    expect(undeclared.footprintDeclared).toBe(false);
    expect(undeclared.footprint).toBeNull();
    // Nothing was measured for it, so it reports no graph rather than a zero-filled one.
    expect(undeclared.dependencyGraph).toBeNull();
    expect(snapshot.repositorySummary.undeclaredFootprintNodeCount).toBe(1);
    expect(snapshot.codeFacts.reasonCodes).toContain("node-footprint-undeclared");
  });

  test("a declared footprint reports the tracked line counts and the verbatim patterns", () => {
    const snapshot = buildModuleStatisticsSnapshot(makeInput());
    const core = snapshot.modules.find((module) => module.nodeId === "module.core")!;

    expect(core.footprint).toMatchObject({
      fileCount: 2,
      // packages/core/index.ts (5) + the contested packages/core/shared/util.ts (7).
      lineCount: 12,
      includePatterns: ["packages/core/**"],
      excludePatterns: ["packages/core/**/test/**"]
    });
    expect(core.parentNodeId).toBeNull();
    expect(snapshot.modules.find((module) => module.nodeId === "component.pressure")!.parentNodeId).toBe("module.core");
  });

  test("a parent cycle in the model ends the ancestor walk instead of hanging the resolver", () => {
    const cyclic: NativeModel = {
      nodes: [
        { id: "a", kind: "module", name: "A", parent: "b", source: { include: ["src/**"] } },
        { id: "b", kind: "module", name: "B", parent: "a", source: { include: ["src/deep/**"] } }
      ],
      relations: []
    };
    const ownership = resolveOwnership(cyclic.nodes, ["src/deep/file.ts"]);
    expect(ownership.byPath.get("src/deep/file.ts")!.owners.length).toBeGreaterThan(0);
  });
});

describe("ownership index and archctx resolve agree on one parent chain (issue #296)", () => {
  test("a capability and its component with the same literal prefix resolve to the component in both", () => {
    const nodes: NativeModel["nodes"] = [
      { id: "capability.app", kind: "capability", name: "App", source: { include: ["packages/app/**"] } },
      { id: "component.app.api", kind: "component", name: "API", parent: "capability.app", source: { include: ["packages/app/**/api/**"] } }
    ];
    const path = "packages/app/src/api/handler.ts";
    expect(resolveOwnership(nodes, [path]).byPath.get(path)).toEqual({ owners: ["component.app.api"], ambiguous: false });
    const resolved = resolveArchitectureOwnerForPath(nodes, path);
    expect(resolved.status === "matched" && resolved.node.id).toBe("component.app.api");
  });

  test("a runtime topology node owns none of the files its source lists (ADR-0049)", () => {
    const process = (id: string, path: string) => ({ id, kind: "process", name: id, source: { include: [path] } });
    const nodes: NativeModel["nodes"] = [
      { id: "capability.app", kind: "capability", name: "App", source: { include: ["packages/app/**"] } },
      process("process.app.cli", "packages/app/package.json"),
      process("process.compose.api", "compose.yaml"),
      process("process.compose.db", "compose.yaml")
    ];
    const paths = ["compose.yaml", "packages/app/package.json"];
    const ownership = resolveOwnership(nodes, paths);
    expect(paths.map((path) => ownership.byPath.get(path)!.owners)).toEqual([[], ["capability.app"]]);
    expect(ownership.unownedPaths).toEqual([]);
    expect(paths.map((path) => resolveArchitectureOwnerForPath(nodes, path)).map((result) => result.status === "matched" ? result.node.id : result.status))
      .toEqual(["no-match", "capability.app"]);
  });

  test("every uncontested owner in the fixture model is the node archctx resolve matches", () => {
    const ownership = resolveOwnership(MODEL.nodes, PATHS);
    for (const path of PATHS) {
      const resolution = ownership.byPath.get(path)!;
      if (resolution.ambiguous) continue;
      const resolved = resolveArchitectureOwnerForPath(MODEL.nodes, path);
      if (resolution.owners.length === 0) expect(resolved.status).toBe("no-match");
      else expect(resolved.status === "matched" && resolved.node.id).toBe(resolution.owners[0]);
    }
  });
});
