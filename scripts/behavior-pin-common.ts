import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

export const DEFAULT_MAX_DIFFS = 30;

export type UsageExit = (message?: string) => never;

export interface CompareArgs {
  pathA: string;
  pathB: string;
  limit: number;
}

export interface RunCompareOptions {
  countLabel?: string;
}

export function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function makePathNormalizer(replacements: ReadonlyArray<readonly [string, string]>): (text: string) => string {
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

export function createUsage(usageLines: readonly string[]): UsageExit {
  return (message?: string): never => {
    if (message) console.error(`Error: ${message}`);
    console.error(["Usage:", ...usageLines].join("\n"));
    process.exit(1);
  };
}

export function parseCompareArgs(
  args: readonly string[],
  usage: UsageExit,
  defaultMaxDiffs = DEFAULT_MAX_DIFFS
): CompareArgs {
  const positional: string[] = [];
  let limit = defaultMaxDiffs;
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

export function collectDiffPaths(left: unknown, right: unknown, prefix: string, out: string[]): void {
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

export function runCompare(pathA: string, pathB: string, limit: number, options?: RunCompareOptions): void {
  const countLabel = options?.countLabel ?? "top-level keys";
  const rawA = readFileSync(resolve(pathA), "utf8");
  const rawB = readFileSync(resolve(pathB), "utf8");
  if (rawA === rawB) {
    const parsed: unknown = JSON.parse(rawA);
    const count = isPlainObject(parsed) ? Object.keys(parsed).length : 0;
    console.log(`IDENTICAL (${count} ${countLabel}, ${Buffer.byteLength(rawA, "utf8")} bytes)`);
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
