import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GOVERNANCE_COMMANDS, runGovernanceCommands } from "./verify-governance.mjs";

describe("governance verify workflow", () => {
  test("preserves the full-verify command and an empty CI inspection list", () => {
    expect(GOVERNANCE_COMMANDS).toEqual([{ command: "bun", args: ["run", "verify"] }]);
    const calls: { command: string; args: string[] }[] = [];
    const env = { VERIFY_TEST_SENTINEL: "preserved" };
    const options = { env,
      spawn: ((command: string, args: string[], spawnOptions: any) => {
        expect(spawnOptions).toEqual({ stdio: "inherit", env, shell: false });
        calls.push({ command, args }); return { status: 0 };
      }) as any,
      logger: { ...console, log() {}, error() {} } };
    expect(runGovernanceCommands(GOVERNANCE_COMMANDS, options)).toMatchObject({ commandCount: 1, ok: true });
    expect(calls).toEqual(GOVERNANCE_COMMANDS.map(({ command, args }: any) => ({ command, args })));
    calls.length = 0;
    expect(runGovernanceCommands(GOVERNANCE_COMMANDS.slice(1), options)).toMatchObject({ commandCount: 0, ok: true });
    expect(calls).toEqual(GOVERNANCE_COMMANDS.slice(1).map(({ command, args }: any) => ({ command, args })));
  });

  test("a failed full verify or inspection stops the real runner before later commands", () => {
    for (const failedIndex of [0, 1]) {
      const calls: string[] = [];
      const commands = [
        { command: "bun", args: ["run", "verify"] },
        { command: "bun", args: ["run", "first"] },
        { command: "bun", args: ["run", "second"] }
      ];
      const run = () => runGovernanceCommands(commands, {
        spawn: ((command: string, args: string[]) => { calls.push([command, ...args].join(" ")); return { status: calls.length - 1 === failedIndex ? 37 : 0 }; }) as any,
        logger: { ...console, log() {}, error() {} }
      });
      let error: any;
      try { run(); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain("Governance command failed");
      expect(error.exitCode).toBe(37);
      expect(calls).toEqual(commands.slice(0, failedIndex + 1).map((entry: any) => [entry.command, ...entry.args].join(" ")));
    }
  });

  test("CLI keeps local full verify first and rejects hosted booleans/unknown flags before any command", () => {
    const root = mkdtempSync(join(tmpdir(), "archctx-governance-cli-"));
    const entry = fileURLToPath(new URL("./verify-governance.mjs", import.meta.url));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { verify: "node full-verify-fixture.mjs" } }));
      writeFileSync(join(root, "full-verify-fixture.mjs"), 'import {writeFileSync} from "node:fs";writeFileSync("full-verify-ran","yes");process.exit(37);');
      const execute = (args: string[]) => spawnSync("node", [entry, ...args], { cwd: root, encoding: "utf8", timeout: 10_000,
        env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "", GITHUB_RUN_ATTEMPT: "", VERIFY_PREREQUISITE_RESULT: "success", VERIFY_FULL_SUCCESS: "true" } });
      for (const args of [["--ci-inspect"], ["--inspect-only"], ["--ci-inspect", "--skip-verify"]]) {
        const result = execute(args);
        expect(result.status).toBe(1);
        expect(existsSync(join(root, "full-verify-ran"))).toBe(false);
        expect(result.stdout).not.toContain('"status": "verified"');
      }
      const local = execute([]);
      expect(local.status).toBe(37);
      expect(readFileSync(join(root, "full-verify-ran"), "utf8")).toBe("yes");
      expect(local.stdout).not.toContain('"status": "verified"');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
