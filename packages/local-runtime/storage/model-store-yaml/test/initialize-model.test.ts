import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchContextInitRefusedError, initializeArchContextModel, validateRepositoryModel } from "../src/index";

const INIT_FILES = [
  ".archcontext/manifest.yaml",
  ".archcontext/product.yaml",
  ".archcontext/model/nodes/capability.architecture.context.yaml",
  ".archcontext/policies/review.yaml"
];

function tempRoots(): { base: string; root: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), "archctx-init-"));
  const root = join(base, "repo");
  const outside = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { base, root, outside };
}

function snapshot(root: string): Record<string, string | null> {
  return Object.fromEntries(INIT_FILES.map((path) => {
    const absolute = join(root, path);
    return [path, existsSync(absolute) ? readFileSync(absolute, "utf8") : null];
  }));
}

describe("workspace inference", () => {
  test("combines declared members, applies each workspace's exclusions and writes their source boundaries", () => {
    const { base, root, outside } = tempRoots();
    try {
      writeFileSync(join(root, "Cargo.toml"), [
        "[workspace]",
        "members = [",
        '  "crates/*", # include both crates',
        '  "./shared",',
        "]",
        'exclude = ["crates/old", "python/*"]'
      ].join("\n"));
      writeFileSync(join(root, "pyproject.toml"), [
        "[tool.uv.workspace]",
        "members = ['python/**/client', 'python/*-kit']",
        "exclude = ['python/old-*']"
      ].join("\n"));
      writeFileSync(join(root, "go.work"), [
        "go 1.23.0",
        "use ./go/cli // command",
        "use (",
        "  ./go/build",
        '  "./go/data service"',
        "  ./mod[1]",
        "  ./crates/linked",
        "  ./shared",
        "  ../outside",
        ")",
        "replace example.org/dep => ./vendor/dep"
      ].join("\r\n"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: { packages: ["js/*", ".plugins/foo", ".plugins/linked"] } }));
      for (const dir of ["crates/two", "crates/one", "crates/old", "shared", "python/api/client", "python/old-kit",
        "python/dev-kit", "go/cli", "go/build", "go/data service", "vendor/dep", "js/web", "js/build", "apps/unlisted",
        ".plugins/foo", "js/.hidden", "mod[1]", "mod1"]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      symlinkSync(outside, join(root, "crates", "linked"), "junction");
      symlinkSync(outside, join(root, ".plugins", "linked"), "junction");
      const result = initializeArchContextModel(root, "Mixed", { infer: true });
      expect(result.inferredNodeIds).toEqual([
        "capability.plugins.foo", "capability.crates.one", "capability.crates.two", "capability.go.build", "capability.go.cli",
        "capability.go.data-service", "capability.js.web", "capability.workspace.mod-1", "capability.python.api-client",
        "capability.python.dev-kit", "capability.workspace.shared"
      ]);
      expect(result.warnings).toBeUndefined();
      const node = readFileSync(join(root, ".archcontext/model/nodes/capability.crates.one.yaml"), "utf8");
      expect(Bun.YAML.parse(node)).toMatchObject({ source: { include: ["crates/one/**"] } });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("writes one process per declared command, Dockerfile command and compose service", async () => {
    const { base, root } = tempRoots();
    try {
      const files: Record<string, string> = {
        "package.json": JSON.stringify({ name: "@acme/tool", bin: "./cli.js", workspaces: ["packages/*"] }),
        "compose.yaml": [
          "x-build: &build { build: { context: ./packages/api } }",
          "services:",
          "  api: { <<: *build }",
          "  db: { image: postgres }",
          "  inline: { build: { context: ./packages/worker, dockerfile_inline: FROM scratch } }"
        ].join("\n"),
        // Compose reads only the first file name that exists.
        "docker-compose.yml": "services: { ignored: { image: redis } }\n",
        "packages/api/Dockerfile": 'FROM node\nCMD ["node"]\n',
        "packages/worker/Dockerfile": 'FROM node AS build\r\nCMD ["build"]\r\nFROM node\r\nHEALTHCHECK --interval=5s \\\r\n  CMD true\r\nentrypoint ["worker"]\r\n',
        "packages/base/Dockerfile": 'FROM node AS build\nCMD ["build"]\nFROM scratch\nHEALTHCHECK \\\n  CMD true\n',
        "packages/cli/package.json": JSON.stringify({ name: "cli", bin: { "acme-run": "a.js", "acme.run": "b.js" } }),
        "packages/rs/Cargo.toml": '[package]\nname = "rs"\n[[bin]]\nname = "serve_all"\npath = "src/serve.rs"\n',
        "packages/lib/package.json": JSON.stringify({ name: "lib" })
      };
      for (const [path, body] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), body);
      }
      const { inferredNodeIds } = initializeArchContextModel(root, "Processes", { infer: true });
      expect(inferredNodeIds.filter((id) => id.startsWith("process."))).toEqual([
        "process.compose.api", "process.compose.db", "process.compose.inline",
        "process.workspace.tool",
        "process.packages-cli.acme-run", "process.packages-cli.acme-run-2",
        "process.packages-rs.serve-all",
        "process.packages-worker.container"
      ]);
      expect(Bun.YAML.parse(readFileSync(join(root, ".archcontext/model/nodes/process.packages-rs.serve-all.yaml"), "utf8"))).toMatchObject({
        kind: "process", name: "serve_all", source: { include: ["packages/rs/Cargo.toml"] }
      });
      expect(validateRepositoryModel(root)).toMatchObject({ valid: true, errors: [] });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.each([
    ["package.json", '{"bin": null, "workspaces": null}', []],
    ["compose.yaml", "services:\n", []],
    ["compose.yaml", "services:\n  web:\n    image: nginx\n    build:\n", ["process.compose.web"]]
  ])("reads an empty optional field in %s as absent: %s", (manifestPath, body, expected) => {
    const { base, root } = tempRoots();
    try {
      writeFileSync(join(root, manifestPath), body);
      expect(initializeArchContextModel(root, "Empty", { infer: true }).inferredNodeIds).toEqual(expected);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.each([
    ["Cargo.toml", "[workspace]\nmembers = ["],
    ["pyproject.toml", "[tool.uv.workspace]\nexclude = 'bad'"],
    ["go.work", "use (\n  ./unfinished\n"],
    ["package.json", '{"workspaces": [42]}'],
    ["package.json", '{"bin": [42]}'],
    ["compose.yaml", "services: [web]"],
    ["packages/fallback/Cargo.toml", "[[bin]]\npath = 'src/main.rs'"]
  ])("rejects an invalid %s before writing even when a conventional folder exists", (manifestPath, body) => {
    const { base, root } = tempRoots();
    try {
      mkdirSync(join(root, "packages", "fallback"), { recursive: true });
      writeFileSync(join(root, manifestPath), body);
      expect(() => initializeArchContextModel(root, "Invalid", { infer: true })).toThrow(expect.objectContaining({
        code: "AC_SCHEMA_INVALID", reasonCode: "workspace-manifest-invalid", details: { manifestPath }
      }));
      expect(existsSync(join(root, ".archcontext"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("initializeArchContextModel is create-only (#167)", () => {
  test("creates every initial model file on a fresh repository", () => {
    const { base, root } = tempRoots();
    try {
      initializeArchContextModel(root, "Fresh App");
      for (const path of INIT_FILES) expect(existsSync(join(root, path))).toBe(true);
      const capability = Bun.YAML.parse(readFileSync(join(root, INIT_FILES[2]!), "utf8")) as Record<string, unknown>;
      expect(capability.id).toBe("capability.architecture.context");
      // Initialization declares intent, not an invented repository ownership boundary.
      expect(capability.source).toBeUndefined();
      // Model files are ordinary repository files: readable and writable under the process umask.
      if (process.platform !== "win32") {
        const expectedMode = 0o666 & ~process.umask();
        for (const path of INIT_FILES) {
          expect(statSync(join(root, path)).mode & 0o777).toBe(expectedMode);
        }
      }
      expect(existsSync(join(root, ".archcontext/generated/ARCHITECTURE.md"))).toBe(false);
      expect(existsSync(join(root, ".archcontext/projections/targets.json"))).toBe(false);
      expect(Bun.YAML.parse(readFileSync(join(root, INIT_FILES[0]!), "utf8"))).toMatchObject({ projection: { instructions: false } });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("creates a repository root that does not exist yet", () => {
    const { base } = tempRoots();
    try {
      const root = join(base, "not-yet", "repo");
      initializeArchContextModel(root, "New Root App");
      for (const path of INIT_FILES) expect(existsSync(join(root, path))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a second init refuses and leaves the existing model byte-identical", () => {
    const { base, root } = tempRoots();
    try {
      initializeArchContextModel(root, "First App");
      writeFileSync(join(root, ".archcontext/policies/review.yaml"), "schemaVersion: archcontext.policy/v1\nid: policy.review\nfailOn: [\"invalid-schema\"]\n", "utf8");
      const before = snapshot(root);

      expect(() => initializeArchContextModel(root, "Second App")).toThrow(ArchContextInitRefusedError);
      expect(snapshot(root)).toEqual(before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a partially initialized model is refused without completing or changing it", () => {
    const { base, root } = tempRoots();
    try {
      mkdirSync(join(root, ".archcontext"), { recursive: true });
      writeFileSync(join(root, ".archcontext/product.yaml"), "schemaVersion: archcontext.product/v1\nid: product.kept\n", "utf8");

      let refused: unknown;
      try {
        initializeArchContextModel(root, "Partial App");
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(ArchContextInitRefusedError);
      expect((refused as ArchContextInitRefusedError).existingPaths).toEqual([".archcontext/product.yaml"]);
      expect(readFileSync(join(root, ".archcontext/product.yaml"), "utf8")).toBe("schemaVersion: archcontext.product/v1\nid: product.kept\n");
      expect(existsSync(join(root, ".archcontext/manifest.yaml"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a symlinked model file is refused and its target outside the repository is untouched", () => {
    const { base, root, outside } = tempRoots();
    try {
      const victim = join(outside, "victim.yaml");
      writeFileSync(victim, "do-not-touch\n", "utf8");
      mkdirSync(join(root, ".archcontext"), { recursive: true });
      symlinkSync(victim, join(root, ".archcontext/manifest.yaml"));

      expect(() => initializeArchContextModel(root, "Symlink App")).toThrow("symlink");
      expect(readFileSync(victim, "utf8")).toBe("do-not-touch\n");
      expect(existsSync(join(root, ".archcontext/product.yaml"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a dangling symlinked model file is refused instead of materializing its target", () => {
    const { base, root, outside } = tempRoots();
    try {
      const target = join(outside, "not-created-yet.yaml");
      mkdirSync(join(root, ".archcontext"), { recursive: true });
      symlinkSync(target, join(root, ".archcontext/manifest.yaml"));

      expect(() => initializeArchContextModel(root, "Dangling App")).toThrow("symlink");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a symlinked parent directory is refused and nothing is written through it", () => {
    const { base, root, outside } = tempRoots();
    try {
      mkdirSync(join(root, ".archcontext"), { recursive: true });
      symlinkSync(outside, join(root, ".archcontext/policies"));

      expect(() => initializeArchContextModel(root, "Parent Symlink App")).toThrow("symlink");
      expect(existsSync(join(outside, "review.yaml"))).toBe(false);
      expect(existsSync(join(root, ".archcontext/manifest.yaml"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("initialization ignores a historical generated directory and symlinked entries", () => {
    const { base, root, outside } = tempRoots();
    try {
      const victim = join(outside, "victim.md");
      writeFileSync(victim, "do-not-touch\n", "utf8");
      mkdirSync(join(root, ".archcontext/generated"), { recursive: true });
      symlinkSync(victim, join(root, ".archcontext/generated/stale.md"));
      initializeArchContextModel(root, "Generated App");
      expect(lstatSync(join(root, ".archcontext/generated/stale.md")).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("do-not-touch\n");
      expect(existsSync(join(root, ".archcontext/generated/ARCHITECTURE.md"))).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test("initialization ignores a symlinked historical generated directory", () => {
    const { base, root, outside } = tempRoots();
    try {
      mkdirSync(join(root, ".archcontext"), { recursive: true });
      symlinkSync(outside, join(root, ".archcontext/generated"));
      initializeArchContextModel(root, "New App");
      for (const path of INIT_FILES) expect(existsSync(join(root, path))).toBe(true);
      expect(lstatSync(join(root, ".archcontext/generated")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(outside, "ARCHITECTURE.md"))).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test("initialization preserves an obsolete projection target manifest without reading it", () => {
    const { base, root } = tempRoots();
    try {
      const directory = join(root, ".archcontext/projections");
      mkdirSync(directory, { recursive: true });
      const old = join(directory, "targets.json");
      writeFileSync(old, "historical edited bytes\n");
      initializeArchContextModel(root, "Fresh Model");
      expect(readFileSync(old, "utf8")).toBe("historical edited bytes\n");
      expect(existsSync(join(root, "docs/architecture"))).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test("a failure part-way removes the files that init created", () => {
    const { base, root } = tempRoots();
    try {
      // The last file's parent is a regular file, so its write fails after the others were created.
      mkdirSync(join(root, ".archcontext"), { recursive: true });
      writeFileSync(join(root, ".archcontext/policies"), "not a directory", "utf8");

      expect(() => initializeArchContextModel(root, "Rollback App")).toThrow();
      for (const path of INIT_FILES.slice(0, -1)) expect(existsSync(join(root, path))).toBe(false);
      expect(lstatSync(join(root, ".archcontext/policies")).isFile()).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
