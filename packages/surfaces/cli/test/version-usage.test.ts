import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ARCHCONTEXT_PRODUCT_VERSION } from "@archcontext/contracts";
import { runCli } from "../src/main";

const entry = resolve(import.meta.dir, "../src/main.ts");

test("--paths-from rejects outside files before resolve or impact can read their lines", async () => {
  const parent = mkdtempSync(join(tmpdir(), "archctx-paths-"));
  try {
    const root = join(parent, "repo");
    mkdirSync(root);
    const outside = join(parent, "outside.txt");
    writeFileSync(outside, "private-line\n");
    symlinkSync(outside, join(root, "link.txt"));
    for (const source of ["../outside.txt", outside, "link.txt"]) {
      for (const command of ["resolve", "impact"]) {
        const result = await runCli(command, ["--paths-from", source], root);
        expect(result).toMatchObject({ ok: false, error: command === "resolve"
          ? { code: "AC_SCHEMA_INVALID" } : { reasonCode: "native-context-input-unreadable" } });
        expect(JSON.stringify(result)).not.toContain("private-line");
      }
    }
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("--version reports the product authority outside a repository without creating state", () => {
  const root = mkdtempSync(join(tmpdir(), "archctx-version-"));
  try {
    const output = execFileSync(process.execPath, [entry, "--version"], {
      cwd: root, encoding: "utf8", env: { ...process.env, ARCHCONTEXT_STATE_DIR: join(root, "state") }
    });
    expect(JSON.parse(output)).toMatchObject({ ok: true, requestId: "version", data: { version: ARCHCONTEXT_PRODUCT_VERSION } });
    expect(readdirSync(root)).toEqual([]);
    const invalid = spawnSync(process.execPath, [entry, "--version", "--bogus"], { cwd: root, encoding: "utf8" });
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout).error.action).toBe("correct-command-arguments");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resolve usage errors request argument correction before reading a model", async () => {
  const root = mkdtempSync(join(tmpdir(), "archctx-resolve-usage-"));
  try {
    for (const args of [["src/file.ts"], [], ["--path"], ["--unknown"], ["--path", "../outside"], ["--path", "src/file.ts", "--paths-from", "files.txt"]]) {
      const result = await runCli("resolve", args, root);
      expect(result).toMatchObject({ ok: false, error: { reasonCode: "cli-input-invalid", retryable: false, action: "correct-command-arguments" } });
    }
    expect(readdirSync(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
