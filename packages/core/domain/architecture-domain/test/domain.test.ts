import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@archcontext/contracts";
import {
  DuplicateModelKeyError,
  WorktreeCheckoutBoundaryError,
  assertRepoRelativePath,
  activeRepositoriesForTask,
  addCrossRepoRelation,
  addRepositoryToLandscape,
  bindRepository,
  computeReviewWorktreeDigest,
  computeWorktreeDigest,
  computeWorktreeDigests,
  createLandscape,
  createInterventionId,
  crossRepoImpact,
  isContainedWorktreeFile,
  landscapeDigest,
  landscapeYaml,
  parseCrossRepoRelationFile,
  parseArchitectureDirectionViolationSubject,
  parseLandscapeFile,
  parseRepoScopedArchitectureId,
  repoScopedArchitectureId,
  summarizeLandscapeForSaas,
  validateLandscape,
  repositoryFingerprint,
  assertAdapterDoesNotOverwriteNativeCore,
  canonicalArchitectureJson,
  canonicalArchitectureYaml,
  isArchitectureDirectionViolationSubject,
  isArchitectureDirectionalEdgeViolationSubject,
  parseJsonOrStableYaml,
  stripAdapterProtectedNativeFields,
  validateAdrAppliesTo
} from "../src/index";

describe("@archcontext/core/architecture-domain", () => {
  test("repository fingerprints are deterministic and path-derived", () => {
    expect(repositoryFingerprint("/tmp/example")).toBe(repositoryFingerprint("/tmp/example"));
    expect(repositoryFingerprint("/tmp/example")).not.toBe(repositoryFingerprint("/tmp/other"));
  });

  test("repository fingerprints use the canonical root for existing directories", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-root-"));
    const link = join(tmpdir(), `archctx-domain-link-${Date.now()}`);
    try {
      symlinkSync(root, link, "dir");
      expect(repositoryFingerprint(link)).toBe(repositoryFingerprint(root));
      expect(bindRepository(link, "abc123", []).root).toBe(realpathSync.native(root));
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes((error as { code?: string }).code ?? "")) throw error;
    } finally {
      rmSync(link, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("worktree digest hashes exactly the injected Git-visible files", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-"));
    try {
      writeFileSync(join(root, "tracked.txt"), "one");
      writeFileSync(join(root, "untracked.txt"), "visible");
      writeFileSync(join(root, "gitignored.txt"), "first");
      const visible = ["untracked.txt", "tracked.txt"];
      const first = computeWorktreeDigest(root, visible);
      expect(computeWorktreeDigest(root, [...visible].reverse().concat("tracked.txt"))).toBe(first);
      writeFileSync(join(root, "gitignored.txt"), "second");
      expect(computeWorktreeDigest(root, visible)).toBe(first);
      writeFileSync(join(root, "untracked.txt"), "changed");
      expect(computeWorktreeDigest(root, visible)).not.toBe(first);
      writeFileSync(join(root, "untracked.txt"), "visible");
      expect(computeWorktreeDigest(root, visible)).toBe(first);
      // A tracked file deleted locally is absent from the listing, so the deletion still moves the digest.
      expect(computeWorktreeDigest(root, ["untracked.txt"])).not.toBe(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("worktree digest refuses a missing or old-style file list instead of digesting nothing", () => {
    expect(() => computeWorktreeDigest(process.cwd(), undefined as unknown as string[])).toThrow("computeWorktreeDigest requires the Git-visible file list");
    expect(() => computeWorktreeDigest(process.cwd(), { ignore: ["x"] } as unknown as string[])).toThrow("computeWorktreeDigest requires the Git-visible file list");
  });

  test("worktree digest enforces canonical checkout containment and rejects symlinked parents or out-of-scope entries (#685)", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-boundary-"));
    const outside = mkdtempSync(join(tmpdir(), "archctx-domain-outside-"));
    const rootLink = join(tmpdir(), `archctx-domain-root-link-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      mkdirSync(join(root, "real"), { recursive: true });
      writeFileSync(join(root, "real", "inside.txt"), "inside\n");
      writeFileSync(join(outside, "external.txt"), "outside-v1\n");

      expect(() => computeWorktreeDigest(root, ["../external.txt"])).toThrow(WorktreeCheckoutBoundaryError);
      expect(() => computeWorktreeDigest(root, ["/etc/hosts"])).toThrow(WorktreeCheckoutBoundaryError);
      expect(() => computeWorktreeDigest(root, ["real/../real/inside.txt"])).toThrow(WorktreeCheckoutBoundaryError);
      expect(() => computeWorktreeDigests(root, ["real/inside.txt"], { files: ["../external.txt"], options: {} })).toThrow(WorktreeCheckoutBoundaryError);

      const dirLinkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(outside, join(root, "redirected"), dirLinkType);
      symlinkSync(join(root, "real"), join(root, "internal-link"), dirLinkType);
      expect(() => computeWorktreeDigest(root, ["redirected/external.txt"])).toThrow(WorktreeCheckoutBoundaryError);
      expect(() => computeWorktreeDigest(root, ["internal-link/inside.txt"])).toThrow(WorktreeCheckoutBoundaryError);
      expect(() => computeWorktreeDigests(root, ["real/inside.txt"], { files: ["redirected/external.txt"], options: {} })).toThrow(WorktreeCheckoutBoundaryError);

      // A symlinked checkout root still hashes regular in-checkout files identically to the canonical root.
      try {
        symlinkSync(root, rootLink, dirLinkType);
        expect(computeWorktreeDigest(rootLink, ["real/inside.txt"])).toBe(computeWorktreeDigest(root, ["real/inside.txt"]));
      } catch (error) {
        if (!["EPERM", "EACCES", "ENOTSUP"].includes((error as { code?: string }).code ?? "")) throw error;
      }

      // Direct file symlinks are rejected even when pointing inside the checkout.
      try {
        symlinkSync(join(root, "real", "inside.txt"), join(root, "file-link.txt"), "file");
        expect(() => computeWorktreeDigest(root, ["file-link.txt"])).toThrow(WorktreeCheckoutBoundaryError);
      } catch (error) {
        if (!["EPERM", "EACCES", "ENOTSUP"].includes((error as { code?: string }).code ?? "")) throw error;
      }

      // Contained regular files remain classified as contained without opening the file itself
      // (matters on macOS/Bun where realpathSync.native opens O_RDONLY and fails EACCES on 0o000).
      const lockedPath = join(root, "real", "locked.txt");
      writeFileSync(lockedPath, "locked\n");
      if (process.platform !== "win32") chmodSync(lockedPath, 0o000);
      try {
        expect(isContainedWorktreeFile(root, "real/locked.txt")).toBe(true);
      } finally {
        if (process.platform !== "win32") chmodSync(lockedPath, 0o600);
      }
    } finally {
      rmSync(rootLink, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("worktree digest ignores configured generated state", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-"));
    try {
      writeFileSync(join(root, "tracked.txt"), "one");
      writeFileSync(join(root, "ignored.txt"), "first");
      const files = ["tracked.txt", "ignored.txt"];
      const first = computeWorktreeDigest(root, files, { ignore: ["ignored.txt"] });
      writeFileSync(join(root, "ignored.txt"), "second");
      expect(computeWorktreeDigest(root, files, { ignore: ["ignored.txt"] })).toBe(first);
      writeFileSync(join(root, "tracked.txt"), "two");
      expect(computeWorktreeDigest(root, files, { ignore: ["ignored.txt"] })).not.toBe(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("worktree digest ignores Claude runtime trace files without ignoring Claude configuration", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", ".session-id"), "session-one");
      writeFileSync(join(root, ".claude", ".trace.jsonl"), "trace-one\n");
      writeFileSync(join(root, ".claude", "settings.json"), "{}\n");
      const files = [".claude/.session-id", ".claude/.trace.jsonl", ".claude/settings.json"];
      const first = computeWorktreeDigest(root, files);
      writeFileSync(join(root, ".claude", ".session-id"), "session-two");
      writeFileSync(join(root, ".claude", ".trace.jsonl"), "trace-two\n");
      expect(computeWorktreeDigest(root, files)).toBe(first);
      writeFileSync(join(root, ".claude", "settings.json"), "{\"hooks\":{}}\n");
      expect(computeWorktreeDigest(root, files)).not.toBe(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("worktree digest ignores harness runtime writes but binds tracked policy and source", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-harness-"));
    try {
      for (const dir of ["checks", "evidence/events", "runs"]) {
        mkdirSync(join(root, ".ai/harness", dir), { recursive: true });
      }
      writeFileSync(join(root, "source.ts"), "export const value = 1;\n");
      writeFileSync(join(root, ".ai/harness/policy.json"), "{}\n");
      const runtimeFiles = ["checks/post-bash-latest.json", "evidence/events/log.jsonl", "runs/hook-events.jsonl"];
      for (const file of runtimeFiles) writeFileSync(join(root, ".ai/harness", file), "initial\n");
      const files = ["source.ts", ".ai/harness/policy.json", ...runtimeFiles.map((file) => `.ai/harness/${file}`)];
      const first = computeWorktreeDigest(root, files);
      for (const file of runtimeFiles) {
        for (const value of ["first\n", "rewritten\n"]) {
          writeFileSync(join(root, ".ai/harness", file), value);
          expect(computeWorktreeDigest(root, files)).toBe(first);
        }
      }
      writeFileSync(join(root, "source.ts"), "export const value = 2;\n");
      expect(computeWorktreeDigest(root, files)).not.toBe(first);
      writeFileSync(join(root, "source.ts"), "export const value = 1;\n");
      writeFileSync(join(root, ".ai/harness/policy.json"), '{"version": 2}\n');
      expect(computeWorktreeDigest(root, files)).not.toBe(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fixed ignores apply only at repository roots, not to nested source directories with the same basename", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-domain-"));
    try {
      mkdirSync(join(root, "node_modules"), { recursive: true });
      mkdirSync(join(root, "src", "node_modules"), { recursive: true });
      writeFileSync(join(root, "node_modules", "root-install.js"), "ignored");
      writeFileSync(join(root, "src", "node_modules", "source.ts"), "one");
      // Both are listed, as a tracked file would be; only the root entry is a fixed ignore.
      const files = ["node_modules/root-install.js", "src/node_modules/source.ts"];
      const first = computeWorktreeDigest(root, files);
      writeFileSync(join(root, "node_modules", "root-install.js"), "still ignored");
      expect(computeWorktreeDigest(root, files)).toBe(first);
      writeFileSync(join(root, "src", "node_modules", "source.ts"), "two");
      expect(computeWorktreeDigest(root, files)).not.toBe(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("review worktree digest binds numeric repository head tree and tracked entries", () => {
    const input = {
      repositoryNumericId: 20002,
      headSha: "a".repeat(40),
      headTreeOid: "b".repeat(40),
      trackedTree: [
        { mode: "100644", type: "blob" as const, objectId: "c".repeat(40), path: "src/index.ts" },
        { mode: "160000", type: "commit" as const, objectId: "d".repeat(40), path: "vendor/lib" }
      ],
      sparseScope: ["src"]
    };
    const digest = computeReviewWorktreeDigest(input);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(computeReviewWorktreeDigest({ ...input, trackedTree: [...input.trackedTree].reverse() })).toBe(digest);
    expect(computeReviewWorktreeDigest({ ...input, headTreeOid: "e".repeat(40) })).not.toBe(digest);
    expect(computeReviewWorktreeDigest({
      ...input,
      trackedTree: [{ ...input.trackedTree[0], objectId: "f".repeat(40) }]
    })).not.toBe(digest);
  });

  test("path assertion uses POSIX repo-relative paths", () => {
    expect(() => assertRepoRelativePath("packages/contracts/src/index.ts")).not.toThrow();
    expect(() => assertRepoRelativePath("../escape")).toThrow();
  });

  test("stable YAML parser and canonical serializer round-trip nested architecture JSON", () => {
    const value = {
      schemaVersion: "archcontext.node/v2",
      id: "module.checkout",
      metadata: {
        owners: ["team-checkout", "team-platform"],
        flags: { beta: true, score: 2 }
      },
      name: "Checkout"
    };
    const yaml = canonicalArchitectureYaml(value as any);
    expect(yaml.indexOf("id: \"module.checkout\"")).toBeLessThan(yaml.indexOf("metadata:"));
    expect(parseJsonOrStableYaml(yaml, ".archcontext/model/nodes/module.checkout.yaml")).toEqual(canonicalArchitectureJson(value as any));
  });

  test.each([
    [[1, 2], [3, 4]],
    [[[]], [[], ["value: with punctuation", null, true]]],
    [[{ b: 2, a: [1, 2] }], [{ nested: [[false]] }]]
  ].map((matrix) => [matrix]))("canonical YAML round-trips nested arrays %j", (matrix) => {
    const value = { extensions: { matrix } } as Json;
    const yaml = canonicalArchitectureYaml(value);
    expect(parseJsonOrStableYaml(yaml, "fixture.yaml")).toEqual(canonicalArchitectureJson(value));
    expect(canonicalArchitectureYaml(parseJsonOrStableYaml(yaml, "fixture.yaml"))).toBe(yaml);
  });

  test("stable YAML parser accepts plain YAML scalars from hand-written model files", () => {
    expect(parseJsonOrStableYaml([
      "schemaVersion: archcontext.node/v2",
      "id: module.checkout",
      "kind: module",
      "name: Checkout",
      "status: active",
      "metadata:",
      "  score: 2",
      "  beta: true"
    ].join("\n"), ".archcontext/model/nodes/module.checkout.yaml")).toEqual({
      schemaVersion: "archcontext.node/v2",
      id: "module.checkout",
      kind: "module",
      name: "Checkout",
      status: "active",
      metadata: {
        score: 2,
        beta: true
      }
    });
  });

  test("intervention ids are stable and bounded", () => {
    expect(createInterventionId("Unify Subscription & Payment State")).toBe(
      "intervention.unify-subscription-payment-state"
    );
    expect(createInterventionId("")).toBe("intervention.architecture-change");
    expect(createInterventionId("x".repeat(120)).length).toBeLessThanOrEqual("intervention.".length + 80);
  });

  test("repo-scoped architecture ids preserve repository namespace", () => {
    const id = repoScopedArchitectureId("repo.checkout", "module.billing-api");
    expect(id).toBe("repo.checkout::module.billing-api");
    expect(parseRepoScopedArchitectureId(id)).toEqual({ repositoryId: "repo.checkout", nodeId: "module.billing-api" });
    expect(() => parseRepoScopedArchitectureId("module.billing-api")).toThrow("repo-scoped");
  });

  test("direction violation subjects bind boundary membership and edge direction", () => {
    const subject = "declared-layer-violation:module.web->module.persistence";

    expect(parseArchitectureDirectionViolationSubject(subject)).toEqual({
      kind: "declared-layer-violation",
      subject: "module.web->module.persistence",
      source: "module.web",
      target: "module.persistence"
    });
    expect(parseArchitectureDirectionViolationSubject("boundary-violation:module.api")).toEqual({
      kind: "boundary-violation",
      subject: "module.api",
      source: "module.api"
    });
    expect(isArchitectureDirectionViolationSubject("cross-boundary-import-added:module.ui->module.data")).toBe(true);
    expect(isArchitectureDirectionalEdgeViolationSubject("cross-boundary-import-added:module.ui->module.data")).toBe(true);
    expect(isArchitectureDirectionalEdgeViolationSubject("cross-boundary-import-added:module.ui")).toBe(false);
    expect(isArchitectureDirectionViolationSubject("cycle:module.a->module.b->module.a")).toBe(false);
    expect(isArchitectureDirectionViolationSubject("declared-layer-violation:")).toBe(false);
    expect(isArchitectureDirectionalEdgeViolationSubject("declared-layer-violation:module.a->module.b->module.c")).toBe(false);
  });

  test("landscape registration validates cross-repo edges and exposes metadata-only SaaS summary", () => {
    const relation = {
      schemaVersion: "archcontext.cross-repo-relation/v1" as const,
      id: "relation.web-calls-api",
      kind: "calls" as const,
      source: { repositoryId: "repo.web", nodeId: "module.checkout-ui" },
      target: { repositoryId: "repo.api", nodeId: "module.billing-api" },
      via: { kind: "interface" as const, id: "interface.billing-http" },
      intent: "Checkout creates subscriptions through the API."
    };
    const landscape = createLandscape({
      id: "archcontext-product",
      name: "ArchContext Product",
      maxActiveRepositories: 2,
      repositories: [
        { repositoryId: "repo.web", numericRepositoryId: 1001, name: "archcontext-web", role: "frontend" },
        { repositoryId: "repo.api", numericRepositoryId: 1002, name: "archcontext-api", role: "runtime" }
      ],
      relations: [relation]
    });
    expect(validateLandscape(landscape, [relation])).toEqual({ valid: true, errors: [] });
    expect(crossRepoImpact([relation], "repo.api").map((item) => item.id)).toEqual(["relation.web-calls-api"]);
    expect(activeRepositoriesForTask(landscape, "change archcontext-api subscription endpoint").map((repo) => repo.repositoryId)).toEqual([
      "repo.api",
      "repo.web"
    ]);
    expect(summarizeLandscapeForSaas(landscape)).toEqual({ repositoryIds: [1001, 1002] });
    expect(landscapeDigest(landscape, [relation])).toMatch(/^sha256:/);
    expect(landscapeYaml(landscape)).toContain("archcontextSyncService: \"forbidden\"");
    expect(parseLandscapeFile(landscapeYaml(landscape))).toEqual(landscape);
    expect(parseCrossRepoRelationFile(JSON.stringify(relation), ".archcontext/relations/relation.web-calls-api.json")).toEqual(relation);

    const expanded = addCrossRepoRelation(addRepositoryToLandscape(landscape, { repositoryId: "repo.worker", numericRepositoryId: 1003, name: "archcontext-worker", role: "worker" }), {
      ...relation,
      id: "relation.worker-subscribes-api",
      source: { repositoryId: "repo.worker", nodeId: "module.billing-worker" },
      via: { kind: "event", id: "event.subscription-created" }
    });
    expect(expanded.repositories.map((repo) => repo.repositoryId)).toContain("repo.worker");
    expect(expanded.relations).toContain("relation.worker-subscribes-api");
  });

  test("adapter imports cannot overwrite Native protected fields", () => {
    const native = {
      id: "module.subscription",
      name: "Subscription",
      evidence: ["verified-call-path"],
      verification: ["bun test"],
      constraint: ["payment-boundary"],
      intervention: ["intervention.billing"]
    };
    const stripped = stripAdapterProtectedNativeFields(native);
    expect(stripped.removedFields).toEqual(["evidence", "verification", "constraint", "intervention"]);
    expect((stripped.clean as any).evidence).toBeUndefined();
    expect(() => assertAdapterDoesNotOverwriteNativeCore(native, { ...native, evidence: ["changed"] })).toThrow("source-of-truth");
    expect(() => assertAdapterDoesNotOverwriteNativeCore(native, native)).not.toThrow();
  });

  describe("validateAdrAppliesTo", () => {
    const node = (id: string, status = "active") => ({
      path: `.archcontext/model/nodes/${id}.yaml`,
      body: `schemaVersion: "archcontext.node/v2"\nid: "${id}"\nkind: "module"\nname: "N"\nstatus: "${status}"\nsummary: "S"\n`
    });
    const adr = (path: string, appliesTo: string[] | string) => ({
      path,
      body: [
        "---",
        "schemaVersion: archcontext.adr/v1",
        "id: adr.0001.example",
        "title: Example: with colon",
        "status: accepted",
        "decidedAt: 2026-06-19",
        ...(typeof appliesTo === "string" ? [`appliesTo: ${appliesTo}`] : ["appliesTo:", ...appliesTo.map((id) => `  - ${id}`)]),
        "supersedes: []",
        "---",
        "",
        "# Example",
        ""
      ].join("\n")
    });

    const clean = { errors: [], referenceErrors: [] };
    const raw = (name: string, frontmatter: string[]) => ({
      path: `docs/adr/${name}`,
      body: ["---", ...frontmatter, "---", "", "# Body", ""].join("\n")
    });

    test("accepts ADR appliesTo ids that resolve to model nodes", () => {
      expect(validateAdrAppliesTo([
        node("module.api"),
        node("capability.checkout"),
        adr("docs/adr/ADR-0001-example.md", ["module.api", "capability.checkout"]),
        adr("docs/adr/ADR-0002-empty.md", "[]")
      ])).toEqual(clean);
    });

    test("names the ADR file for every unknown appliesTo id and marks them as reference errors", () => {
      const unknown = [
        "docs/adr/ADR-0001-example.md: ADR appliesTo references unknown node package.bogus",
        "docs/adr/ADR-0002-other.md: ADR appliesTo references unknown node module.gone"
      ];
      expect(validateAdrAppliesTo([
        node("module.api"),
        adr("docs/adr/ADR-0001-example.md", ["module.api", "package.bogus"]),
        adr("docs/adr/ADR-0002-other.md", ["module.gone"])
      ])).toEqual({ errors: unknown, referenceErrors: unknown });
    });

    test("rejects appliesTo references to removed nodes as reference errors", () => {
      const removed = ["docs/adr/ADR-0001-example.md: ADR appliesTo references removed node module.retired"];
      expect(validateAdrAppliesTo([
        node("module.api"),
        node("module.retired", "removed"),
        adr("docs/adr/ADR-0001-example.md", ["module.api", "module.retired"])
      ])).toEqual({ errors: removed, referenceErrors: removed });
    });

    test("reports unterminated ADR frontmatter instead of skipping its appliesTo", () => {
      const unterminated = {
        path: "docs/adr/ADR-0003-open.md",
        body: ["---", "id: adr.0003.open", "appliesTo:", "  - package.bogus", "", "# Body", ""].join("\n")
      };
      const bom = { path: "docs/adr/ADR-0004-bom.md", body: `\uFEFF${adr("x", ["package.bogus"]).body}` };
      const result = validateAdrAppliesTo([node("module.api"), unterminated, bom]);
      expect(result.errors).toEqual([
        "docs/adr/ADR-0003-open.md: ADR frontmatter has no closing --- delimiter",
        "docs/adr/ADR-0004-bom.md: ADR appliesTo references unknown node package.bogus"
      ]);
      expect(result.referenceErrors).toEqual(["docs/adr/ADR-0004-bom.md: ADR appliesTo references unknown node package.bogus"]);
      expect(validateAdrAppliesTo([{ path: "docs/adr/ADR-0005-plain.md", body: "# No frontmatter\n" }])).toEqual(clean);
    });

    test("accepts hand-written YAML forms of appliesTo", () => {
      const files = [
        node("module.api"),
        node("module.web"),
        raw("ADR-0001-comments.md", [
          "# full-line comment",
          "id: adr.0001.comments",
          "appliesTo:",
          "  # comment inside the list",
          "  - module.api # trailing note",
          "",
          "  - 'module.web'",
          "supersedes: []"
        ]),
        raw("ADR-0002-inline.md", ["appliesTo: [module.api, \"module.web\"] # inline list"]),
        raw("ADR-0003-zero-indent.md", ["appliesTo:", "- module.api", "- \"module.web\"", "status: accepted"]),
        raw("ADR-0004-block-scalar.md", ["summary: |", "  appliesTo: [not.a.key]", "  text", "appliesTo:", "    - module.api"]),
        raw("ADR-0005-blank.md", []),
        raw("ADR-0006-blank-lines.md", ["", "   ", ""]),
        raw("ADR-0007-other-keys.md", ["deciders: [alice, bob]", "notes: >", "  folded {text", "tags:", "- one"]),
        raw("ADR-0008-null.md", ["appliesTo:", "supersedes: []"]),
        raw("ADR-0009-quoted-key.md", ["\"appliesTo\": ['module.api']"])
      ];
      expect(validateAdrAppliesTo(files)).toEqual(clean);
    });

    test("reports malformed appliesTo values as non-reference errors", () => {
      expect(validateAdrAppliesTo([
        node("module.api"),
        adr("docs/adr/ADR-0001-scalar.md", "module.api"),
        raw("ADR-0002-block-scalar.md", ["appliesTo: |", "  module.api"]),
        raw("ADR-0003-nested.md", ["appliesTo:", "  - id: module.api"]),
        raw("ADR-0004-empty-item.md", ["appliesTo:", "  -", "  - module.api"]),
        raw("ADR-0005-ragged.md", ["appliesTo:", "  - module.api", "    - module.web"]),
        raw("ADR-0006-duplicate.md", ["appliesTo: []", "appliesTo: [module.api]"]),
        raw("ADR-0007-nested-flow.md", ["appliesTo: [module.api, [module.web]]"])
      ])).toEqual({
        errors: [
          "docs/adr/ADR-0001-scalar.md: ADR appliesTo must be a list of node ids",
          "docs/adr/ADR-0002-block-scalar.md: ADR appliesTo must be a list of node ids",
          "docs/adr/ADR-0003-nested.md: ADR appliesTo entry \"id: module.api\" is not a node id",
          "docs/adr/ADR-0004-empty-item.md: ADR appliesTo entry \"\" is not a node id",
          "docs/adr/ADR-0005-ragged.md: ADR appliesTo list items must share one indent",
          "docs/adr/ADR-0006-duplicate.md: ADR appliesTo is declared more than once",
          "docs/adr/ADR-0007-nested-flow.md: ADR appliesTo entry \"[module.web]\" is not a node id"
        ],
        referenceErrors: []
      });
    });

    test("ignores files outside the ADR and node paths", () => {
      expect(validateAdrAppliesTo([
        adr("docs/adr/README.md", ["package.bogus"]),
        adr(".archcontext/policies/review.md", ["package.bogus"]),
        { path: "docs/adr/ADR-0001-no-frontmatter.md", body: "# No frontmatter\n\nappliesTo: [package.bogus]\n" }
      ])).toEqual(clean);
    });

    test("has nothing to check without ADR files", () => {
      expect(validateAdrAppliesTo([node("module.api")])).toEqual(clean);
      expect(validateAdrAppliesTo([])).toEqual(clean);
    });
  });
});

describe("shared parser YAML flow collections", () => {
  for (const inline of [false, true]) {
    const parse = (source: string) => parseJsonOrStableYaml(inline ? `value: ${source}\n` : source, "fixture.yaml");
    const wrap = (value: Json): Json => inline ? { value } : value;

    describe(inline ? "block inline value" : "document", () => {
      test.each([",", ", "])("flow mapping with separator %j matches JSON", separator => {
        const source = `{${["schemaVersion: archcontext.flow/v1", "id: flow.module.primary", "name: Optional flow"].join(separator)}}`;
        const json = '{"schemaVersion":"archcontext.flow/v1","id":"flow.module.primary","name":"Optional flow"}';
        expect(parse(source)).toEqual(parse(json));
      });

      test("nested flow sequences use YAML 1.2 core scalars", () => {
        const value = [{ names: ["first", "second"], flags: [true, false, null], count: 16 }, ["yes", "2026-10-17", 100]];
        expect(parse("[{names: [first, 'second'],flags: [true, FALSE, ~],count: 0x10},[yes, 2026-10-17, 1e2]]")).toEqual(wrap(value));
      });

      test.each([
        ["{a: 1,a: 2}", "a", 6],
        ['[{nested: {a: 1,"\\u0061": 2}}]', "a", 16],
        ['{1: first,"1": second}', "1", 10],
        ['{null: first,"null": second}', "null", 13]
      ] as const)("flow duplicate %s has typed source metadata", (source, key, offset) => {
        expect(() => parse(source)).toThrow(DuplicateModelKeyError);
        try { parse(source); }
        catch (error) { expect(error).toMatchObject({ path: "fixture.yaml", branch: "yaml-flow", key, offset }); }
      });

      test.each([
        '{"a":1,"a":2}',
        '{"a":1,"\\u0061":2}',
        '{"a":1,"a":2,broken}'
      ])("JSON duplicates keep their branch: %s", source => {
        expect(() => parse(source)).toThrow(DuplicateModelKeyError);
        try { parse(source); }
        catch (error) { expect(error).toMatchObject({ branch: inline ? "json-scalar" : "json-document", key: "a", offset: 7 }); }
      });

      test.each([
        "{a: &value text}", "{a: &value [text],b: *value}", "{a: *missing}",
        "{&key a: text}", "{a: !!str text}", "{a: ! text}", "{!!str a: text}",
        "{a: !!set {b: null}}", "{a: !unknown text}",
        "{? [a,b]: text}", "{? {a: b}: text}",
        "{a: .nan}", "{a: .inf}", "{a: -.inf}", "{a: 1e400}", "{.inf: text}",
        "{a: [text}", "{a: text} trailing", "{a: text}: value", "[a]\n---\n[b]"
      ])("rejects unsupported flow input %s", source => {
        expect(() => parse(source)).toThrow();
      });

      test("flow objects keep prototype keys as own JSON fields", () => {
        const json = '{"__proto__":{"polluted":true},"constructor":"plain","items":[{"a":1},{"a":2}]}';
        const actual = parse("{__proto__: {polluted: true},constructor: plain,items: [{a: 1},{a: 2}]}");
        expect(actual).toEqual(parse(json));
        const object = inline ? (actual as Record<string, unknown>).value : actual;
        expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
        expect(Object.hasOwn(object as object, "__proto__")).toBe(true);
      });

      test("strict JSON keeps the original overflow, negative zero and string values", () => {
        const source = '[1e400,-0,{"escaped":"a\\nb","__proto__":null}]';
        expect(parse(source)).toEqual(wrap(JSON.parse(source)));
      });
    });
  }
});

describe("shared parser duplicate-key ambiguity", () => {
  test.each([
    'a: 1\na: 2\n',
    'outer:\n  a: 1\n  a: 2\n',
    '[{"a":1,"a":2}]',
    '{"a":1,"a":2}',
    '{"a":1,"\\u0061":2}',
    'value: {"a":1,"a":2}\n',
    'value: [{"nested":{"a":1,"a":2}}]\n',
    '{"objects":[{"a":1},{"b":2,"b":3}]}'
  ])("rejects duplicate members in %j before overwrite", source => {
    expect(() => parseJsonOrStableYaml(source, "fixture.yaml")).toThrow("duplicate object key");
  });
  test.each([
    '{"objects":[{"a":1},{"a":2}]}',
    '{"a":"text with \\\"key\\\":1,\\\"key\\\":2"}',
    'first:\n  a: 1\nsecond:\n  a: 2\n',
    'value: [{"a":1},{"a":2}]\n'
  ])("separate objects and key-looking string literals stay valid: %j", source => {
    expect(() => parseJsonOrStableYaml(source, "fixture.yaml")).not.toThrow();
  });
});
