import { expect, test } from "bun:test";
import { resolveArchitectureOwnerForPath, resolveDeclaredSourceFootprints, type NativeModel } from "../src/index";

test("declaration selection remains independent of exclusive ownership and rendered targets", () => {
  const model: NativeModel = {
    nodes: [
      { id: "capability.z", kind: "capability", name: "Z", source: { include: ["src/shared/**"] } },
      { id: "process.run", kind: "process", name: "Runtime", source: { include: ["ops/**"] } },
      { id: "capability.a", kind: "capability", name: "A", source: { include: ["src/**"], exclude: ["src/test/**"] } },
      { id: "component.a", kind: "component", name: "Child", parent: "capability.a", source: { include: ["src/child/**"] } },
      { id: "capability.empty", kind: "capability", name: "Empty", source: { include: ["missing/**"] } },
      { id: "capability.none", kind: "capability", name: "No declaration" }
    ],
    relations: []
  };
  const files = ["src/test/skip.ts", "src/shared/x.ts", "src/child/b.ts", "src/child/a.ts",
    "ops/run.yml", "src/.git/index", "src/node_modules/vendor.js", "src/shared/x.ts", "unowned.txt"];
  const footprints = resolveDeclaredSourceFootprints(model, files);
  expect(footprints).toEqual([
    { nodeId: "capability.a", files: ["src/child/a.ts", "src/child/b.ts", "src/shared/x.ts"], includePatterns: ["src/**"], excludePatterns: ["src/test/**"] },
    { nodeId: "capability.empty", files: [], includePatterns: ["missing/**"], excludePatterns: [] },
    { nodeId: "capability.z", files: ["src/shared/x.ts"], includePatterns: ["src/shared/**"], excludePatterns: [] },
    { nodeId: "component.a", files: ["src/child/a.ts", "src/child/b.ts"], includePatterns: ["src/child/**"], excludePatterns: [] },
    { nodeId: "process.run", files: ["ops/run.yml"], includePatterns: ["ops/**"], excludePatterns: [] }
  ]);
  expect(resolveArchitectureOwnerForPath(model.nodes, "src/child/a.ts")).toMatchObject({ status: "matched", owningCapabilityId: "capability.a" });
  expect(resolveArchitectureOwnerForPath(model.nodes, "src/shared/x.ts")).toMatchObject({ status: "matched", owningCapabilityId: "capability.z" });
  expect(resolveArchitectureOwnerForPath(model.nodes, "ops/run.yml")).toMatchObject({ status: "no-match", owningCapabilityId: null });
  expect(resolveArchitectureOwnerForPath(model.nodes, "unowned.txt")).toMatchObject({ status: "no-match", owningCapabilityId: null });
  expect(resolveDeclaredSourceFootprints({ nodes: [], relations: [] }, files)).toEqual([]);
});
