import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stableYaml } from "@archcontext/contracts";
import { ProviderCodeFactsAdapter } from "@archcontext/local-runtime/builtin-code-facts";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { createStartedDaemon } from "@archcontext/local-runtime/runtime-daemon";
import { MockCodeFactsProvider } from "@archcontext/local-runtime/test/builtin-code-facts-factories";
import { TestLocalStore } from "@archcontext/local-runtime/test/local-store-factories";
import { runCli } from "../src/main";

const nodePath = (id: string) => `.archcontext/model/nodes/${id}.yaml`;
const constraintPath = ".archcontext/model/constraints/constraint.example.no-dependency.yaml";

const moduleNode = (id: string) => ({ schemaVersion: "archcontext.node/v2", id, kind: "module", name: id, status: "active", summary: `Example module ${id}.`, source: { include: [`src/${id}/**`] } });
const constraint = (target: string) => ({
  schemaVersion: "archcontext.constraint/v1", id: "constraint.example.no-dependency", name: "A does not depend on its target", rationale: "Fixture constraint.",
  severity: "error", scope: { nodes: ["module.example.a"] }, rule: { type: "forbid-dependency", targets: [target] }
});

test("archctx plan --operations-file applies a coordinated change that neither single-operation ChangeSet could apply", async () => {
  const root = mkdtempSync(join(tmpdir(), "archctx-cli-multi-op-"));
  try {
    writeFileSync(join(root, "README.md"), "# multi-operation fixture\n", "utf8");
    initializeArchContextModel(root, "Multi Operation App");
    mkdirSync(join(root, ".archcontext/model/constraints"), { recursive: true });
    for (const id of ["module.example.a", "module.example.b"]) writeFileSync(join(root, nodePath(id)), stableYaml(moduleNode(id) as never), "utf8");
    writeFileSync(join(root, constraintPath), stableYaml(constraint("module.example.b") as never), "utf8");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["-c", "user.name=ArchContext Test", "-c", "user.email=archcontext@example.test", "commit", "-q", "-m", "fixture"], { cwd: root });

    const daemon = await createStartedDaemon({
      codeFacts: new ProviderCodeFactsAdapter(new MockCodeFactsProvider()),
      codeFactsProviderFactory: () => new MockCodeFactsProvider(),
      localStore: new TestLocalStore()
    });
    try {
      const cli = (command: string, args: string[]) => runCli(command, args, root, { runtimeClient: daemon });
      const hashOf = async (path: string) => ((await cli("hash", ["--path", path])).data as { hash: string }).hash;
      // Replace module b with b2: the constraint must stop naming b in the same step b is deleted.
      const deleteB = { op: "delete_entity", path: nodePath("module.example.b"), expectedHash: await hashOf(nodePath("module.example.b")) };
      const retarget = { op: "update_entity_fields", path: constraintPath, expectedHash: await hashOf(constraintPath), body: stableYaml(constraint("module.example.b2") as never) };
      const createB2 = { op: "create_entity", path: nodePath("module.example.b2"), expectedHash: "missing", body: stableYaml(moduleNode("module.example.b2") as never) };
      const planWith = async (id: string, operations: unknown[]) => {
        writeFileSync(join(root, `${id}.json`), JSON.stringify(operations), "utf8");
        return cli("plan", ["--id", id, "--operations-file", `${id}.json`]);
      };

      // Each single-operation ChangeSet would leave a dangling reference, so the engine blocks it.
      for (const [id, alone] of [["changeset.delete-only", deleteB], ["changeset.retarget-only", retarget]] as const) {
        const planned = await planWith(id, [alone]);
        expect((planned.data as any).preview.allowed).toBe(false);
        const applied = await cli("apply", ["--id", id, "--approved", "--expected-worktree-digest", (planned.data as any).draft.base.worktreeDigest]).catch((error) => ({ ok: false, error }));
        expect(applied.ok, `${id} must not apply alone: ${JSON.stringify(planned)}`).toBe(false);
      }
      expect(readFileSync(join(root, constraintPath), "utf8")).toContain("module.example.b\"");

      const planned = await planWith("changeset.coordinated", [deleteB, retarget, createB2]);
      expect(planned.ok, JSON.stringify(planned)).toBe(true);
      expect((planned.data as any).preview.allowed).toBe(true);
      expect((planned.data as any).draft.operations).toHaveLength(3);
      const applied = await cli("apply", ["--id", "changeset.coordinated", "--approved", "--expected-worktree-digest", (planned.data as any).draft.base.worktreeDigest]);
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      expect(readFileSync(join(root, constraintPath), "utf8")).toContain("module.example.b2");
      expect(existsSync(join(root, nodePath("module.example.b")))).toBe(false);
      expect(existsSync(join(root, nodePath("module.example.b2")))).toBe(true);

      // An invalid explicit target is refused in both pure and mixed drafts; no implicit sweep hides it.
      const extra = { path: ".archcontext/generated/extra.md", expectedHash: "missing", body: "No schema version\n" };
      const render = { op: "render_projection", expectedHash: "missing", projectionFiles: [extra] };
      const explicit = await planWith("changeset.explicit", [render]);
      expect((explicit.data as any).preview.allowed).toBe(false);
      const mixed = await planWith("changeset.mixed", [render, { ...retarget, expectedHash: await hashOf(constraintPath) }]);
      expect((mixed.data as any).preview.allowed).toBe(false);
      const refused = await cli("apply", ["--id", "changeset.mixed", "--approved", "--expected-worktree-digest", (mixed.data as any).draft.base.worktreeDigest]).catch(error => ({ ok: false, error }));
      expect(refused.ok).toBe(false);
      expect(existsSync(join(root, extra.path))).toBe(false);

      // A genuine explicit target remains part of the same approved transaction.
      const document = { path: "docs/architecture/index.md", expectedHash: "missing", body: "# Architecture\n" };
      const valid = await planWith("changeset.mixed-valid", [{ ...render, projectionFiles: [document] }, { ...retarget, expectedHash: await hashOf(constraintPath) }]);
      expect((valid.data as any).preview.allowed).toBe(true);
      const result = await cli("apply", ["--id", "changeset.mixed-valid", "--approved", "--expected-worktree-digest", (valid.data as any).draft.base.worktreeDigest]);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(readFileSync(join(root, document.path), "utf8")).toBe(document.body);
      expect(existsSync(join(root, ".archcontext/generated/ARCHITECTURE.md"))).toBe(false);
    } finally {
      await daemon.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
