import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ARCHCONTEXT_CODE_FACTS_VERSION } from "@archcontext/contracts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");

function doctorJson(root: string, stateDir: string, ...extra: string[]): any {
  const result = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json", ...extra], {
    cwd: root,
    env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir },
    encoding: "utf8",
    timeout: 120_000
  });
  if (result.status !== 0) throw new Error(`doctor failed (${result.status}): ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

function doctorHuman(root: string, stateDir: string): string {
  const result = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--format", "human"], {
    cwd: root,
    env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir },
    encoding: "utf8",
    timeout: 120_000
  });
  if (result.status !== 0) throw new Error(`doctor failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout;
}

function expectedOk(data: any): boolean {
  return Boolean(data.hardening.supportedNode && data.permissions.workspace.readable && data.permissions.workspace.writable && data.egress.ok);
}

describe("archctx doctor code facts", () => {
  test("doctor --json reports codeFacts without changing ok", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-doctor-code-facts-")));
    const stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-doctor-code-facts-state-")));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });

      const withoutIndex = doctorJson(root, stateDir).data;
      expect(withoutIndex.codeFacts).toMatchObject({
        schemaVersion: "archcontext.repository-code-facts/v2",
        provider: "builtin",
        state: "index-missing",
        indexPresent: false,
        codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION,
        issues: []
      });
      expect(withoutIndex.codeFacts).not.toHaveProperty("requiredVersion");
      expect(withoutIndex.codeFacts).not.toHaveProperty("codeGraphVersion");
      expect(withoutIndex.ok).toBe(expectedOk(withoutIndex));

      // An empty `.codegraph` directory holds no database, so code facts are index-missing (ADR-0058).
      // It is informational: doctor's own `ok` must not move.
      mkdirSync(join(root, ".codegraph"));
      const brokenIndex = doctorJson(root, stateDir).data;
      expect(brokenIndex.codeFacts.state).toBe("index-missing");
      expect(brokenIndex.codeFacts.indexPresent).toBe(false);
      expect(brokenIndex.ok).toBe(withoutIndex.ok);
      expect(brokenIndex.ok).toBe(expectedOk(brokenIndex));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 240_000);

  test("doctor human output carries one code facts line", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-doctor-code-facts-human-")));
    const stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-doctor-code-facts-human-state-")));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
      const lines = doctorHuman(root, stateDir).split("\n");
      expect(lines[0]).toBe("OK doctor");
      expect(lines[1]).toBe("code facts: index missing; run `archctx sync` or `archctx index seed` to populate the builtin code facts store");
      expect(lines.filter((line) => line.startsWith("code facts:"))).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 240_000);
});
