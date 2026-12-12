import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CLI_HELP_COMMANDS } from "../packages/surfaces/cli/src/cli-help";

const DOC = readFileSync("docs/runbooks/local-product-lifecycle.md", "utf8");

describe("local product lifecycle runbook", () => {
  test("documents install, upgrade, uninstall, and retained local state", () => {
    for (const section of ["## Install", "## Upgrade", "## Uninstall", "## Data Retention", "## Verification"]) {
      expect(DOC).toContain(section);
    }

    for (const command of [
      "node scripts/packaged-cli-smoke.mjs",
      "archctx hooks install --host codex",
      "archctx paths",
      "archctx doctor",
      "archctx hooks remove --host codex",
      "archctx daemon stop"
    ]) {
      expect(DOC).toContain(command);
    }

    // The runbook names only daemon subcommands that the CLI has.
    expect(DOC.match(/archctx daemon [a-z-]+/g)?.every((command) => command === "archctx daemon stop")).toBe(true);

    // The runbook names only top-level commands that the CLI has.
    const known = new Set<string>(["help", ...CLI_HELP_COMMANDS]);
    expect([...DOC.matchAll(/`archctx ([a-z][a-z-]*)|^[ \t]*archctx ([a-z][a-z-]*)/gm)].map((match) => match[1] ?? match[2]).filter((command) => !known.has(command))).toEqual([]);

    expect(DOC).toContain("No Cloud account, subscription, or LLM provider is required for Local Core.");
    expect(DOC).toContain("Destructive data deletion must be an explicit user action");
    expect(DOC).toContain(".archcontext/model");
    expect(DOC).toContain("OS user-data");
    expect(DOC).toContain("legacy migration");
  });
});
