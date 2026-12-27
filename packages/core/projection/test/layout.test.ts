import { describe, expect, test } from "bun:test";
import { toEnvelope } from "@archcontext/contracts";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REPO_HARNESS_PROJECTION_PROFILE,
  agentContextTargetPaths,
  loadArchitectureFilesForLayout,
  resolveArchitectureDocumentationLayout,
  type NativeModel
} from "../src/index";

const model: NativeModel = {
  nodes: [
    capability("capability.runtime-harness.hook-adapters", "packages/runtime-harness/AGENTS.md", "packages/runtime-harness/CLAUDE.md"),
    capability("capability.source-tree.core-index", "packages/source-tree/AGENTS.md", "packages/source-tree/CLAUDE.md")
  ],
  relations: []
};

describe("repo-harness projection layout", () => {
  test("resolves one canonical nested module target map and no whole-model views", () => {
    const layout = resolveArchitectureDocumentationLayout({ ...model, profile: REPO_HARNESS_PROJECTION_PROFILE });
    expect(layout.entityPathByNodeId.get("capability.runtime-harness.hook-adapters"))
      .toBe("docs/architecture/modules/runtime-harness/hook-adapters.md");
    expect(layout.entityPathByNodeId.get("capability.source-tree.core-index"))
      .toBe("docs/architecture/modules/source-tree/core-index.md");
    // repo-harness/v1 projects one fact class per target: capability documents, the architecture
    // history, each designated contract file's region (ADR-0056 §9) and the manifest.
    expect(layout.targets.map((target) => [target.type, target.path])).toEqual([
      ["entity-summary", "docs/architecture/modules/runtime-harness/hook-adapters.md"],
      ["entity-summary", "docs/architecture/modules/source-tree/core-index.md"],
      ["architecture-history", "docs/architecture/history.md"],
      ["agent-context", "packages/runtime-harness/AGENTS.md"],
      ["agent-context", "packages/runtime-harness/CLAUDE.md"],
      ["agent-context", "packages/source-tree/AGENTS.md"],
      ["agent-context", "packages/source-tree/CLAUDE.md"]
    ]);
    expect(layout.retiredTargetPaths).toEqual([
      "docs/architecture/index.md",
      "docs/architecture/decisions/index.md",
      "docs/architecture/diagrams/architecture.mmd",
      "docs/architecture/diagrams/architecture.structurizr.json",
      "docs/architecture/diagrams/architecture.likec4",
      "docs/architecture/changelog.md"
    ]);
    expect(agentContextTargetPaths(model.nodes, REPO_HARNESS_PROJECTION_PROFILE)).toEqual([
      { nodeId: "capability.runtime-harness.hook-adapters", path: "packages/runtime-harness/AGENTS.md" },
      { nodeId: "capability.runtime-harness.hook-adapters", path: "packages/runtime-harness/CLAUDE.md" },
      { nodeId: "capability.source-tree.core-index", path: "packages/source-tree/AGENTS.md" },
      { nodeId: "capability.source-tree.core-index", path: "packages/source-tree/CLAUDE.md" }
    ]);
  });

  test("gives root contract files no agent-context target and keeps them in the default derivation (#580)", () => {
    const rooted: NativeModel = { nodes: [...model.nodes, capability("capability.root-routing.contracts", "AGENTS.md", "CLAUDE.md")], relations: [] };
    // The profile still parses and accepts root contractFiles; only the region is skipped.
    const layout = resolveArchitectureDocumentationLayout({ ...rooted, profile: REPO_HARNESS_PROJECTION_PROFILE });
    expect(layout.entityPathByNodeId.get("capability.root-routing.contracts")).toBe("docs/architecture/modules/root-routing/contracts.md");
    expect(layout.targets.filter((target) => target.type === "agent-context").map((target) => target.path)).toEqual([
      "packages/runtime-harness/AGENTS.md",
      "packages/runtime-harness/CLAUDE.md",
      "packages/source-tree/AGENTS.md",
      "packages/source-tree/CLAUDE.md"
    ]);
    expect(layout.expectedPaths).not.toContain("AGENTS.md");
    expect(agentContextTargetPaths(rooted.nodes, "default").filter((target) => !target.path.includes("/"))).toEqual([
      { nodeId: "capability.root-routing.contracts", path: "AGENTS.md" },
      { nodeId: "capability.root-routing.contracts", path: "CLAUDE.md" }
    ]);
  });

  test("keeps semantic child nodes and relations inside capability documents", () => {
    const semanticModel: NativeModel = {
      nodes: [
        ...model.nodes,
        { id: "component.hook-cascade", kind: "component", name: "Hook Cascade", parent: "capability.runtime-harness.hook-adapters" }
      ],
      relations: [{ id: "relation.hook-cascade", kind: "calls", source: "capability.runtime-harness.hook-adapters", target: "component.hook-cascade", intent: "drain queue" }]
    };
    const layout = resolveArchitectureDocumentationLayout({ ...semanticModel, profile: REPO_HARNESS_PROJECTION_PROFILE });
    expect(layout.entityPathByNodeId.has("component.hook-cascade")).toBe(false);
    expect(layout.targets.filter((target) => target.type === "entity-summary")).toHaveLength(2);
    expect(layout.targets.filter((target) => target.type === "relation-summary")).toHaveLength(0);
  });

  test("identifies the node and field in classified profile failures", () => {
    const id = "capability.runtime-harness.hook-adapters";
    function check(run: () => unknown, nodeId: string, reasonCode: string, field: string) {
      try {
        run();
      } catch (error) {
        expect(toEnvelope("layout", error, "public-operation").error).toMatchObject({
          code: "AC_SCHEMA_INVALID", reasonCode, details: { nodeId, field }
        });
        return;
      }
      throw new Error("Expected profile rejection");
    }
    const layout = (node: NativeModel["nodes"][number]) => resolveArchitectureDocumentationLayout({
      nodes: [node], relations: [], profile: REPO_HARNESS_PROJECTION_PROFILE
    });
    check(() => layout({ id, kind: "capability", name: id }), id, "projection-layout-path-invalid", "extensions.contractFiles.agents");
    check(() => layout(capability(id, "a/AGENTS.md", "../CLAUDE.md")), id, "projection-layout-path-invalid", "extensions.contractFiles.claude");
    check(() => layout(capability("capability.Bad.name", "a/AGENTS.md", "a/CLAUDE.md")), "capability.Bad.name", "repo-harness-profile-node-identity-invalid", "id");
    const targets = (agents: string, claude: string) => agentContextTargetPaths([capability(id, agents, claude)], REPO_HARNESS_PROJECTION_PROFILE);
    check(() => targets("a/AGENTS.md", "a/AGENTS.md"), id, "repo-harness-profile-contract-file-invalid", "extensions.contractFiles.claude");
    check(() => targets("a/context.md", "a/CLAUDE.md"), id, "repo-harness-profile-contract-file-invalid", "extensions.contractFiles.agents");
  });

  test("exact-reads targets and recursively discovers nested orphan markdown", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-layout-"));
    try {
      const layout = resolveArchitectureDocumentationLayout({ ...model, profile: REPO_HARNESS_PROJECTION_PROFILE });
      // An unrecorded index file is not a target under repo-harness/v1 and no manifest row claims it.
      write(root, "docs/architecture/index.md", "# index\n");
      write(root, "docs/architecture/modules/runtime-harness/hook-adapters.md", "# hook\n");
      write(root, "docs/architecture/modules/retired/deep/orphan.md", "# orphan\n");
      expect(loadArchitectureFilesForLayout(root, layout).map((file) => file.path)).toEqual([
        "docs/architecture/modules/retired/deep/orphan.md",
        "docs/architecture/modules/runtime-harness/hook-adapters.md"
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("recursive discovery rejects symlinks instead of following them", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-layout-link-"));
    const outside = mkdtempSync(join(tmpdir(), "archctx-layout-outside-"));
    try {
      const layout = resolveArchitectureDocumentationLayout({ ...model, profile: REPO_HARNESS_PROJECTION_PROFILE });
      write(outside, "secret.md", "secret\n");
      mkdirSync(join(root, "docs/architecture/modules"), { recursive: true });
      symlinkSync(outside, join(root, "docs/architecture/modules/outside"));
      expect(() => loadArchitectureFilesForLayout(root, layout)).toThrow("projection-layout-symlink-rejected");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

function capability(id: string, agents: string, claude: string): NativeModel["nodes"][number] {
  return {
    id,
    kind: "capability",
    name: id,
    extensions: { contractFiles: { agents, claude } }
  };
}

function write(root: string, path: string, body: string): void {
  const absolute = join(root, path);
  mkdirSync(absolute.slice(0, absolute.lastIndexOf("/")), { recursive: true });
  writeFileSync(absolute, body, "utf8");
}
