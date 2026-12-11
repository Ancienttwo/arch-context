import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { type RmDirOptions, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync as nodeRmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stableYaml, type CapabilityDependenciesV1, type JsonEnvelope } from "@archcontext/contracts";
import { existsSync } from "node:fs";
import { defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { runtimeStatePaths } from "@archcontext/local-runtime/local-store-sqlite";
import { indexCodeFactsFixture } from "../../../local-runtime/code-facts/builtin-code-facts/test/real-index";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { runCli } from "../src/main";
import { publishedSchemaIssues } from "../../../contracts/test/published-schemas";

// Windows can hold a temp repo briefly after a CodeGraph or daemon process exits; cleanup must not fail the test.
function rmSync(path: string, options?: RmDirOptions): void {
  try {
    nodeRmSync(path, { maxRetries: process.platform === "win32" ? 5 : 0, retryDelay: 100, ...options });
  } catch (error) {
    if (isIgnorableWindowsCleanupError(error)) return;
    throw error;
  }
}

function isIgnorableWindowsCleanupError(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return process.platform === "win32" && (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY");
}

let root = "";
let stateRoot = "";
const PREVIOUS_STATE_DIR = process.env.ARCHCONTEXT_STATE_DIR;

function node(id: string, kind: string, include: string[], parent?: string) {
  return stableYaml({
    schemaVersion: "archcontext.node/v2",
    id,
    kind,
    name: id,
    status: "active",
    summary: `Owns ${include.join(", ")}.`,
    ...(parent ? { parent } : {}),
    source: { include }
  });
}

/**
 * Billing and checkout capabilities, a nested component, real imports between them, and one
 * import-shaped string literal that is not an import. Indexed by the real CodeGraph CLI.
 */
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "archctx-cli-deps-"));
  stateRoot = mkdtempSync(join(tmpdir(), "archctx-cli-deps-state-"));
  process.env.ARCHCONTEXT_STATE_DIR = stateRoot;
  const files: Record<string, string> = {
    "src/billing/invoice.ts": "export const invoice = 1;\n",
    "src/billing/ledger.ts": 'import { invoice } from "./invoice";\nexport const ledger = invoice;\n',
    "src/checkout/cart/cart.ts": 'import { invoice } from "../../billing/invoice";\nexport const cart = invoice;\n',
    "src/checkout/pay.ts": [
      'import { ledger } from "../billing/ledger";',
      'import { cart } from "./cart/cart";',
      // Import-shaped text in a string literal: never an import edge.
      'export const example = "import { invoice } from \\"../billing/invoice\\"";',
      "export const pay = ledger + cart;",
      ""
    ].join("\n")
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body, "utf8");
  }
  initializeArchContextModel(root, "CLI Deps App");
  const nodes = join(root, ".archcontext/model/nodes");
  writeFileSync(join(nodes, "capability.billing.yaml"), node("capability.billing", "capability", ["src/billing/**"]), "utf8");
  writeFileSync(join(nodes, "capability.checkout.yaml"), node("capability.checkout", "capability", ["src/checkout/**"]), "utf8");
  writeFileSync(join(nodes, "component.cart.yaml"), node("component.cart", "component", ["src/checkout/cart/**"], "capability.checkout"), "utf8");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=ArchContext Test", "-c", "user.email=archcontext@example.test", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"]
  });
  git("init", "-q");
  writeFileSync(join(root, ".gitignore"), ".codegraph/\n", "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  indexCodeFactsFixture(root);
}, 300_000);

afterAll(() => {
  if (PREVIOUS_STATE_DIR === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
  else process.env.ARCHCONTEXT_STATE_DIR = PREVIOUS_STATE_DIR;
  for (const path of [root, stateRoot]) if (path) rmSync(path, { recursive: true, force: true });
});

function depsData(envelope: Pick<JsonEnvelope, "ok" | "data">): CapabilityDependenciesV1 {
  expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
  expect(publishedSchemaIssues("runtime/capability-dependencies.schema.json", envelope.data)).toEqual([]);
  return envelope.data as never;
}

describe("archctx deps (#301)", () => {
  test("reports the capability import matrix from the CodeGraph index, without string-literal edges", async () => {
    const data = depsData(await runCli("deps", ["--json"], root));
    expect(data.capabilities).toEqual(["capability.architecture.context", "capability.billing", "capability.checkout"]);
    expect(data.matrix).toEqual([
      { from: "capability.billing", to: "capability.billing", imports: 1, calls: expect.any(Number), declared: true, relationIds: [] },
      { from: "capability.checkout", to: "capability.billing", imports: 2, calls: expect.any(Number), declared: false, relationIds: [] },
      { from: "capability.checkout", to: "capability.checkout", imports: 1, calls: expect.any(Number), declared: true, relationIds: [] }
    ]);
    expect(data.imports).toMatchObject({
      coverage: "complete",
      reasonCodes: [],
      truncated: false,
      importNodeCount: 4,
      importNodeLimitExceeded: false,
      edgeCount: 4
    });
    // pay.ts holds an import-shaped string naming invoice.ts; no edge pay.ts -> invoice.ts exists.
    expect(data.edges.items.some((edge) => edge.fromPath === "src/checkout/pay.ts" && edge.toPath === "src/billing/invoice.ts")).toBe(false);
    expect(data.calls).toMatchObject({ coverage: "complete", reasonCodes: [] });
  }, 120_000);

  test("--into and --from filter by the owning node's subtree", async () => {
    const into = depsData(await runCli("deps", ["--into", "capability.billing"], root));
    expect(into.filter).toEqual({ from: null, into: "capability.billing" });
    expect(into.matrix.every((cell) => cell.to === "capability.billing")).toBe(true);
    expect(into.edges.items.map((edge) => `${edge.fromPath}->${edge.toPath}`)).toEqual([
      "src/billing/ledger.ts->src/billing/invoice.ts",
      "src/checkout/cart/cart.ts->src/billing/invoice.ts",
      "src/checkout/pay.ts->src/billing/ledger.ts"
    ]);
    const fromComponent = depsData(await runCli("deps", ["--from", "component.cart"], root));
    expect(fromComponent.edges.items.map((edge) => edge.fromPath)).toEqual(["src/checkout/cart/cart.ts"]);
    expect(fromComponent.matrix).toEqual([{ from: "capability.checkout", to: "capability.billing", imports: 1, calls: expect.any(Number), declared: false, relationIds: [] }]);
  }, 120_000);

  test("reports a read limit below the index size as partial coverage with the count", async () => {
    const data = depsData(await runCli("deps", ["--import-node-limit", "2"], root));
    expect(data.imports).toMatchObject({
      coverage: "partial",
      reasonCodes: ["code-facts-import-limit"],
      truncated: false,
      importNodeCount: 4,
      importNodeLimit: 2,
      importNodeLimitExceeded: true
    });
  }, 120_000);

  test("refuses an unknown node and bad limits, and prints help", async () => {
    const unknown = await runCli("deps", ["--into", "capability.missing"], root);
    expect(unknown.ok).toBe(false);
    expect((unknown as { error: { code: string; message: string } }).error).toMatchObject({
      code: "AC_SCHEMA_INVALID",
      reasonCode: "deps-input-invalid",
      details: {field: "into", issue: "unknown-node"}
    });
    const badLimit = await runCli("deps", ["--import-node-limit", "0"], root);
    expect((badLimit as any).error).toMatchObject({code: "AC_SCHEMA_INVALID", reasonCode: "deps-input-invalid", details: {field: "importNodeLimit", issue: "invalid-limit"}});
    const missingValue = await runCli("deps", ["--from"], root);
    expect((missingValue as any).error.code).toBe("AC_SCHEMA_INVALID");
    expect((missingValue as any).error.message).toContain("--from");
    expect(JSON.stringify(unknown)).not.toContain("capability.missing");
    const help = await runCli("deps", ["--help"], root);
    expect(help.ok).toBe(true);
    expect(JSON.stringify(help.data)).toContain("--into <node-id>");
  });

  test("refuses with AC_CODE_FACTS_UNAVAILABLE when no index answers, instead of an empty matrix (#326)", async () => {
    const bare = mkdtempSync(join(tmpdir(), "archctx-cli-deps-bare-"));
    try {
      mkdirSync(join(bare, "src/billing"), { recursive: true });
      writeFileSync(join(bare, "src/billing/invoice.ts"), "export const invoice = 1;\n", "utf8");
      initializeArchContextModel(bare, "CLI Deps Bare App");
      execFileSync("git", ["init", "-q"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
      execFileSync("git", ["-c", "user.name=ArchContext Test", "-c", "user.email=archcontext@example.test", "-c", "commit.gpgsign=false", "add", "-A"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
      execFileSync("git", ["-c", "user.name=ArchContext Test", "-c", "user.email=archcontext@example.test", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "bare"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
      const refused = await runCli("deps", ["--json"], bare);
      expect(refused.ok).toBe(false);
      expect((refused as { error: { code: string; reasonCode?: string } }).error).toMatchObject({
        code: "AC_CODE_FACTS_UNAVAILABLE",
        reasonCode: "code-facts-unavailable",
        action: "rebuild-code-facts"
      });
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  test("refuses with AC_CODE_FACTS_UNAVAILABLE when the index lags the worktree, instead of a stale matrix", async () => {
    const edited = join(root, "src/billing/invoice.ts");
    const original = readFileSync(edited);
    try {
      writeFileSync(edited, "export const invoice = 2;\n", "utf8");
      const refused = await runCli("deps", ["--json"], root);
      expect(refused.ok).toBe(false);
      expect((refused as { error: { code: string; reasonCode?: string } }).error).toMatchObject({
        code: "AC_CODE_FACTS_UNAVAILABLE",
        reasonCode: "code-facts-unavailable"
      });
    } finally {
      writeFileSync(edited, original);
    }
    expect((await runCli("deps", ["--json"], root)).ok).toBe(true);
  }, 120_000);

  test("is read-only: no daemon or local-store state is created", async () => {
    const dbPath = defaultCodeFactsStorePath(root);
    const dbBefore = readFileSync(dbPath);
    await runCli("deps", ["--json"], root);
    const paths = runtimeStatePaths(root);
    expect(existsSync(paths.localStorePath)).toBe(false);
    expect(existsSync(paths.daemonConnectionPath)).toBe(false);
    expect(readFileSync(dbPath)).toEqual(dbBefore);
  }, 120_000);
});
