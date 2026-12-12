import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CLI_HELP_COMMANDS } from "../packages/surfaces/cli/src/cli-help";

const DOC = readFileSync("docs/runbooks/local-core-quickstart.md", "utf8");

describe("local core quickstart runbook", () => {
  test("documents a no-cloud first-run path for Local Core", () => {
    for (const section of [
      "## Prerequisites",
      "## Install The Local Product",
      "## Start In A Repository",
      "## Connect A Local Agent Host",
      "## Stop The Local Daemon",
      "## Optional LLM Advisory",
      "## Verification"
    ]) {
      expect(DOC).toContain(section);
    }

    for (const command of [
      "npm install -g archctx@latest",
      "bun install",
      "node scripts/packaged-cli-smoke.mjs",
      "archctx doctor",
      "archctx paths",
      "archctx init --name",
      "archctx sync",
      "archctx prepare --task",
      "archctx status",
      "archctx hooks install --host codex",
      "archctx hooks status --host codex",
      "archctx daemon stop",
      "bun run readback:release"
    ]) {
      expect(DOC).toContain(command);
    }

    expect(DOC).toContain("Checkout development path");
    expect(DOC).toContain("generated `archctx` package");
    // The runbook names only top-level commands that the CLI has.
    const known = new Set<string>(["help", ...CLI_HELP_COMMANDS]);
    expect([...DOC.matchAll(/`archctx ([a-z][a-z-]*)|^[ \t]*archctx ([a-z][a-z-]*)/gm)].map((match) => match[1] ?? match[2]).filter((command) => !known.has(command))).toEqual([]);

    expect(DOC).toContain("No Cloud account, subscription, or LLM provider is required for Local Core.");
    expect(DOC).toContain("Local Core commands do not require provider keys");
    expect(DOC).not.toContain("OPENAI_API_KEY=");
    expect(DOC).not.toContain("ANTHROPIC_API_KEY=");
  });
});
