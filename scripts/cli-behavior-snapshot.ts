#!/usr/bin/env bun
/**
 * Behavior-pin harness for @archcontext/surfaces CLI help, flags, preflight, and pure envelopes.
 *
 * Capture from a base checkout and a candidate checkout, then compare:
 *   (base)      bun run pin:cli -- capture --out /tmp/cli-base.json
 *   (candidate) bun run pin:cli -- capture --out /tmp/cli-cand.json
 *   (compare)   bun run pin:cli -- compare /tmp/cli-base.json /tmp/cli-cand.json
 *
 * Direct invocation:
 *   bun scripts/cli-behavior-snapshot.ts capture --out <file.json>
 *   bun scripts/cli-behavior-snapshot.ts compare <a.json> <b.json> [--limit <N>]
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as surfacesRoot from "../packages/surfaces/src/index";
import * as cliMain from "../packages/surfaces/cli/src/main";
import { CLI_HELP_COMMANDS, CLI_HELP_EXAMPLES, cliHelpEnvelope, generalHelpEnvelope } from "../packages/surfaces/cli/src/cli-help";
import { preflightCliArguments, type CliFlagSpec } from "../packages/surfaces/cli/src/cli-flags";

const DEFAULT_MAX_DIFFS = 30;
const EXTRA_SUBCOMMAND_PROBES = [
  "unknown-sub",
  "native",
  "record",
  "verify",
  "plan",
  "drift",
  "adopt",
  "clean",
  "status",
  "pin",
  "fetch",
  "purge",
  "resolve"
] as const;

const TIMESTAMP_KEY_PATTERN = /^(?:timestamp|createdAt|updatedAt|startedAt|finishedAt|completedAt|generatedAt|recordedAt|checkedAt|observedAt|capturedAt|expiresAt|issuedAt)$|Timestamp$/;
const ISO_TIMESTAMP_VALUE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DURATION_KEY_PATTERN = /^(?:elapsedMs|durationMs|latencyMs|timingMs|wallMs|tookMs)$/;

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function makePathNormalizer(replacements: ReadonlyArray<readonly [string, string]>): (text: string) => string {
  const entries = [...new Map(
    replacements
      .filter(([from]) => from.length > 0)
      .map(([from, to]) => [from, to] as const)
  ).entries()].sort(([left], [right]) => right.length - left.length || codeUnitCompare(left, right));

  return (text: string) => {
    let out = text;
    for (const [from, to] of entries) {
      if (out.includes(from)) out = out.replaceAll(from, to);
    }
    return out;
  };
}

function normalizeAndSort(value: unknown, normalizePath: (text: string) => string, fieldName?: string): unknown {
  if (fieldName !== undefined) {
    if (DURATION_KEY_PATTERN.test(fieldName) && typeof value === "number" && Number.isFinite(value)) {
      return "<DURATION_MS>";
    }
    if (TIMESTAMP_KEY_PATTERN.test(fieldName) && (typeof value === "string" || typeof value === "number")) {
      return "<TIMESTAMP>";
    }
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    if (ISO_TIMESTAMP_VALUE_PATTERN.test(value)) return "<TIMESTAMP>";
    return normalizePath(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined || typeof item === "function" || typeof item === "symbol"
        ? null
        : normalizeAndSort(item, normalizePath)
    );
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort(codeUnitCompare)) {
      const field = (value as Record<string, unknown>)[key];
      if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
      out[key] = normalizeAndSort(field, normalizePath, key);
    }
    return out;
  }
  return null;
}

function normalizeFlagSpec(spec: CliFlagSpec & { subcommands?: Readonly<Record<string, CliFlagSpec>> }) {
  return {
    value: [...spec.value].sort(codeUnitCompare),
    boolean: [...spec.boolean].sort(codeUnitCompare),
    ...(spec.subcommands
      ? {
          subcommands: Object.fromEntries(
            Object.entries(spec.subcommands)
              .sort(([left], [right]) => codeUnitCompare(left, right))
              .map(([name, subSpec]) => [
                name,
                {
                  value: [...subSpec.value].sort(codeUnitCompare),
                  boolean: [...subSpec.boolean].sort(codeUnitCompare)
                }
              ])
          )
        }
      : {})
  };
}

function usage(message?: string): never {
  if (message) console.error(`Error: ${message}`);
  console.error([
    "Usage:",
    "  bun scripts/cli-behavior-snapshot.ts capture --out <file.json>",
    "  bun scripts/cli-behavior-snapshot.ts compare <a.json> <b.json> [--limit <N>]"
  ].join("\n"));
  process.exit(1);
}

function parseCaptureArgs(args: string[]): { outPath: string } {
  let outPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--out") {
      outPath = args[++index];
    } else if (token.startsWith("--out=")) {
      outPath = token.slice("--out=".length);
    } else {
      usage(`unexpected argument: ${token}`);
    }
  }
  if (!outPath) usage("capture requires --out <file.json>");
  return { outPath };
}

function parseCompareArgs(args: string[]): { pathA: string; pathB: string; limit: number } {
  const positional: string[] = [];
  let limit = DEFAULT_MAX_DIFFS;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--limit") {
      const raw = args[++index];
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed) || parsed < 1) usage(`invalid --limit value: ${raw ?? ""}`);
      limit = parsed;
    } else if (token.startsWith("--limit=")) {
      const raw = token.slice("--limit=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) usage(`invalid --limit value: ${raw}`);
      limit = parsed;
    } else if (token.startsWith("-")) {
      usage(`unexpected flag: ${token}`);
    } else {
      positional.push(token);
    }
  }
  if (positional.length !== 2) usage("compare requires <a.json> <b.json>");
  return { pathA: positional[0]!, pathB: positional[1]!, limit };
}

function collectDiffPaths(left: unknown, right: unknown, prefix: string, out: string[]): void {
  if (Object.is(left, right)) return;
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(codeUnitCompare);
    for (const key of keys) {
      const next = prefix === "" ? key : prefix.includes(" -> ") ? `${prefix}.${key}` : `${prefix} -> ${key}`;
      if (!Object.hasOwn(left, key)) out.push(`${next} (missing in a)`);
      else if (!Object.hasOwn(right, key)) out.push(`${next} (missing in b)`);
      else collectDiffPaths(left[key], right[key], next, out);
    }
    return;
  }
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    out.push(prefix || "<root>");
  }
}

function runCompare(pathA: string, pathB: string, limit: number): void {
  const rawA = readFileSync(resolve(pathA), "utf8");
  const rawB = readFileSync(resolve(pathB), "utf8");
  if (rawA === rawB) {
    const parsed = JSON.parse(rawA);
    const sectionSummary = isPlainObject(parsed)
      ? `${Object.keys(parsed).length} sections`
      : "0 sections";
    console.log(`IDENTICAL (${sectionSummary}, ${Buffer.byteLength(rawA, "utf8")} bytes)`);
    return;
  }
  const parsedA: unknown = JSON.parse(rawA);
  const parsedB: unknown = JSON.parse(rawB);
  const diffs: string[] = [];
  collectDiffPaths(parsedA, parsedB, "", diffs);
  if (diffs.length === 0) diffs.push("<formatting differs; parsed JSON is equal>");
  const shown = diffs.slice(0, limit);
  console.error(`DIFF: ${diffs.length} differing key(s) (showing first ${shown.length}):`);
  for (const item of shown) console.error(`- ${item}`);
  if (diffs.length > shown.length) console.error(`... and ${diffs.length - shown.length} more`);
  process.exit(1);
}

async function runCapture(outPath: string): Promise<void> {
  const checkoutRoot = resolve(import.meta.dir, "..");
  // Non-existent path inside tmpdir so no command accidentally discovers a real repo or mutates disk.
  const absentCwd = join(tmpdir(), "archctx-cli-snapshot-absent", "nonexistent-workspace");

  const flagsNormalized = Object.fromEntries(
    Object.entries(cliMain.CLI_COMMAND_FLAGS)
      .sort(([left], [right]) => codeUnitCompare(left, right))
      .map(([command, spec]) => [command, normalizeFlagSpec(spec)])
  );

  const allCommands = [...new Set([...CLI_HELP_COMMANDS, ...Object.keys(cliMain.CLI_COMMAND_FLAGS)])].sort(codeUnitCompare);

  const helpOutputs: Record<string, unknown> = {
    general: generalHelpEnvelope(),
    "run:help": await cliMain.runCli("help", [], absentCwd),
    unknown: cliHelpEnvelope("nonexistent", []),
    "run:unknown:--help": await cliMain.runCli("nonexistent", ["--help"], absentCwd),
    "run:model:export:native:--help": await cliMain.runCli("model", ["export", "native", "--help"], absentCwd)
  };

  for (const command of allCommands) {
    helpOutputs[`cmd:${command}`] = cliHelpEnvelope(command, []);
    helpOutputs[`run:${command}:--help`] = await cliMain.runCli(command, ["--help"], absentCwd);
    helpOutputs[`run:${command}:-h`] = await cliMain.runCli(command, ["-h"], absentCwd);
    const subcommands = [
      ...new Set([
        ...Object.keys(cliMain.CLI_COMMAND_FLAGS[command]?.subcommands ?? {}),
        ...EXTRA_SUBCOMMAND_PROBES
      ])
    ].sort(codeUnitCompare);
    for (const subcommand of subcommands) {
      helpOutputs[`cmd:${command}:${subcommand}`] = cliHelpEnvelope(command, [subcommand]);
      helpOutputs[`run:${command}:${subcommand}:--help`] = await cliMain.runCli(command, [subcommand, "--help"], absentCwd);
    }
  }

  const preflightOutputs: Record<string, unknown> = {
    "nonexistent:bogus": preflightCliArguments("nonexistent", ["--bogus"]) ?? null
  };

  for (const [command, spec] of Object.entries(cliMain.CLI_COMMAND_FLAGS).sort(([left], [right]) => codeUnitCompare(left, right))) {
    preflightOutputs[`${command}:bogus`] = preflightCliArguments(command, ["--bogus"]) ?? null;
    preflightOutputs[`${command}:global:--json`] = preflightCliArguments(command, ["--json"]) ?? null;
    preflightOutputs[`${command}:global:--format:missing`] = preflightCliArguments(command, ["--format"]) ?? null;
    preflightOutputs[`${command}:global:--format:ok`] = preflightCliArguments(command, ["--format", "json"]) ?? null;

    for (const valueFlag of [...spec.value].sort(codeUnitCompare)) {
      preflightOutputs[`${command}:missing:${valueFlag}`] = preflightCliArguments(command, [valueFlag]) ?? null;
      preflightOutputs[`${command}:missing-before-flag:${valueFlag}`] = preflightCliArguments(command, [valueFlag, "--json"]) ?? null;
      preflightOutputs[`${command}:ok:${valueFlag}`] = preflightCliArguments(command, [valueFlag, "val"]) ?? null;
    }
    for (const booleanFlag of [...spec.boolean].sort(codeUnitCompare)) {
      preflightOutputs[`${command}:ok:${booleanFlag}`] = preflightCliArguments(command, [booleanFlag]) ?? null;
    }

    for (const [subcommand, subSpec] of Object.entries(spec.subcommands ?? {}).sort(([left], [right]) => codeUnitCompare(left, right))) {
      preflightOutputs[`${command}:${subcommand}:bogus`] = preflightCliArguments(command, [subcommand, "--bogus"]) ?? null;
      for (const valueFlag of [...subSpec.value].sort(codeUnitCompare)) {
        preflightOutputs[`${command}:${subcommand}:missing:${valueFlag}`] = preflightCliArguments(command, [subcommand, valueFlag]) ?? null;
        preflightOutputs[`${command}:${subcommand}:missing-before-flag:${valueFlag}`] =
          preflightCliArguments(command, [subcommand, valueFlag, "--json"]) ?? null;
        preflightOutputs[`${command}:${subcommand}:ok:${valueFlag}`] = preflightCliArguments(command, [subcommand, valueFlag, "val"]) ?? null;
      }
      for (const booleanFlag of [...subSpec.boolean].sort(codeUnitCompare)) {
        preflightOutputs[`${command}:${subcommand}:ok:${booleanFlag}`] = preflightCliArguments(command, [subcommand, booleanFlag]) ?? null;
      }
    }
  }

  preflightOutputs["complete:signature"] = preflightCliArguments("complete", ["--signature", "x"]) ?? null;
  preflightOutputs["review:result"] = preflightCliArguments("review", ["--result", "pass"]) ?? null;
  preflightOutputs["checkpoint:positional"] = preflightCliArguments("checkpoint", ["pos"]) ?? null;
  preflightOutputs["hook:checkpoint:positional"] = preflightCliArguments("hook", ["checkpoint", "pos"]) ?? null;

  const miscEnvelopes: Record<string, unknown> = {
    version: await cliMain.runCli("--version", [], absentCwd),
    versionJson: await cliMain.runCli("--version", ["--json"], absentCwd),
    versionBad: await cliMain.runCli("--version", ["--bogus"], absentCwd),
    capabilities: await cliMain.runCli("capabilities", [], absentCwd),
    capabilitiesBad: await cliMain.runCli("capabilities", ["extra"], absentCwd),
    installCodex: await cliMain.runCli("install", ["--host", "codex"], absentCwd),
    uninstallCodex: await cliMain.runCli(
      "uninstall",
      ["--host", "codex", "--content", `a\n${surfacesRoot.installMarker("codex")}\nb`],
      absentCwd
    ),
    hooksInstall: await cliMain.runCli("hooks", ["install", "--host", "codex"], absentCwd),
    hooksStatus: await cliMain.runCli("hooks", ["status", "--host", "claude"], absentCwd),
    hooksDoctor: await cliMain.runCli("hooks", ["doctor", "--host", "generic"], absentCwd),
    hooksRemove: await cliMain.runCli("hooks", ["remove", "--host", "generic"], absentCwd),
    hooksUninstall: await cliMain.runCli("hooks", ["uninstall", "--host", "generic"], absentCwd),
    hooksBadHost: await cliMain.runCli("hooks", ["install", "--host", "bad"], absentCwd),
    hookCheckpointAbsent: await cliMain.runCli("hook", ["checkpoint", "--event", "post-edit"], absentCwd),
    updateNoCheck: await cliMain.runCli("update", [], absentCwd),
    githubUnknown: await cliMain.runCli("github", ["connect"], absentCwd)
  };

  const normalizePath = makePathNormalizer([
    [absentCwd, "<ABSENT_CWD>"],
    [tryRealpath(absentCwd), "<ABSENT_CWD>"],
    [checkoutRoot, "<REPO_ROOT>"],
    [tryRealpath(checkoutRoot), "<REPO_ROOT>"],
    [process.cwd(), "<REPO_ROOT>"],
    [tryRealpath(process.cwd()), "<REPO_ROOT>"],
    [tmpdir(), "<TMP_DIR>"],
    [tryRealpath(tmpdir()), "<TMP_DIR>"],
    [homedir(), "<HOME_DIR>"],
    [tryRealpath(homedir()), "<HOME_DIR>"]
  ]);

  const rawSnapshot = {
    surfacesExports: Object.keys(surfacesRoot).sort(codeUnitCompare),
    cliMainExports: Object.keys(cliMain).sort(codeUnitCompare),
    commands: [...CLI_HELP_COMMANDS],
    examples: [...CLI_HELP_EXAMPLES],
    flagsNormalized,
    helpOutputs,
    preflightOutputs,
    miscEnvelopes
  };

  const snapshot = normalizeAndSort(rawSnapshot, normalizePath) as typeof rawSnapshot;
  const resolvedOut = resolve(outPath);
  mkdirSync(dirname(resolvedOut), { recursive: true });
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  writeFileSync(resolvedOut, serialized, "utf8");

  console.log(
    `Captured CLI behavior snapshot (${Object.keys(snapshot).length} sections: ` +
      `${Object.keys(snapshot.flagsNormalized).length} flag specs, ` +
      `${Object.keys(snapshot.helpOutputs).length} help outputs, ` +
      `${Object.keys(snapshot.preflightOutputs).length} preflight cases, ` +
      `${Object.keys(snapshot.miscEnvelopes).length} misc envelopes; ` +
      `${Buffer.byteLength(serialized, "utf8")} bytes) -> ${outPath}`
  );
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "capture") {
  const { outPath } = parseCaptureArgs(rest);
  await runCapture(outPath);
} else if (mode === "compare") {
  const { pathA, pathB, limit } = parseCompareArgs(rest);
  runCompare(pathA, pathB, limit);
} else {
  usage(mode ? `unknown mode: ${mode}` : "missing mode (capture | compare)");
}
