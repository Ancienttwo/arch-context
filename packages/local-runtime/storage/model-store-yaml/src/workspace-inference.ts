import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { FailureError, isCanonicalRepoRelativePosixPath } from "@archcontext/contracts";
import { parse as parseToml } from "smol-toml";

const IGNORED_DIRS = new Set(["node_modules", "dist", "build", "coverage", "test", "tests", "__tests__"]);

interface Workspace {
  members: string[];
  exclude: string[];
  literal?: boolean;
}

export function table(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) throw new Error("Expected a workspace table");
  return value as Record<string, unknown>;
}

function patterns(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item.trim() !== "")) {
    throw new Error("Expected workspace paths");
  }
  return value.map(item => posix.normalize(item).replace(/\/$/, "")).filter(isCanonicalRepoRelativePosixPath);
}

function goWorkMembers(body: string): string[] {
  const members: string[] = [];
  let block: string | undefined;
  for (const line of body.split("\n")) {
    const tokens: string[] = line.match(/\/\/.*|"(?:\\.|[^"\\])*"|[()]|(?:[^\s()"/]|\/(?!\/))+|"/g) ?? [];
    if (tokens.at(-1)?.startsWith("//")) tokens.pop();
    if (!tokens.length) continue;
    if (block && tokens.length === 1 && tokens[0] === ")") {
      block = undefined;
      continue;
    }
    const directive = block ?? tokens.shift()!;
    if (!block && ["use", "replace", "godebug"].includes(directive) && tokens[0] === "(") {
      if (tokens.length === 2 && tokens[1] === ")") continue;
      if (tokens.length !== 1) throw new Error("Invalid go.work block");
      block = directive;
      continue;
    }
    if (tokens.some(token => token === "(" || token === ")" || token === '"')) throw new Error("Invalid go.work syntax");
    if (directive === "replace") {
      const arrow = tokens.indexOf("=>");
      if (arrow < 1 || arrow > 2 || tokens.length - arrow < 2 || tokens.length - arrow > 3) throw new Error("Invalid replace directive");
      continue;
    }
    if (tokens.length !== 1) throw new Error("Expected one go.work argument");
    const token = tokens[0]!;
    if (directive === "go" && /^[1-9]\d*\.\d+(\.\d+)?([a-z]+\d+)?$/.test(token)) continue;
    if (directive === "toolchain" && /^(default|go1(\..+)?)$/.test(token)) continue;
    if (directive === "godebug" && token.includes("=")) continue;
    if (directive !== "use" || (!token.startsWith('"') && /['\x60]/.test(token))) throw new Error("Invalid go.work directive");
    members.push(token.startsWith('"') ? JSON.parse(token) : token);
  }
  if (block) throw new Error("Unclosed go.work block");
  return members;
}

/** Returns undefined when the manifest does not exist, and one classified error for any manifest it cannot read. */
export function readManifest<T>(root: string, manifestPath: string, parse: (body: string) => T): T | undefined {
  const path = join(root, manifestPath);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  try {
    if (!stat.isFile()) throw new Error("Expected a regular manifest");
    return parse(readFileSync(path, "utf8"));
  } catch {
    // Parser diagnostics can contain arbitrary source lines. Only the manifest path is public.
    throw new FailureError("AC_SCHEMA_INVALID", "workspace-manifest-invalid", { manifestPath });
  }
}

function readWorkspace(root: string, manifestPath: string): Workspace | undefined {
  return readManifest(root, manifestPath, (body): Workspace => {
    if (manifestPath === "go.work") return { members: patterns(goWorkMembers(body)), exclude: [], literal: true };
    if (manifestPath === "package.json") {
      const workspaces = table(JSON.parse(body)).workspaces ?? undefined;
      const entries = Array.isArray(workspaces) ? workspaces : table(workspaces).packages;
      // Both JS workspace suffixes historically select direct children.
      return { members: patterns(entries).map(entry => entry.replace(/\/\*\*$/, "/*")), exclude: [] };
    }
    const manifest = parseToml(body);
    const owner = manifestPath === "Cargo.toml" ? manifest : table(table(manifest.tool).uv);
    const workspace = table(owner.workspace);
    return { members: patterns(workspace.members), exclude: patterns(workspace.exclude) };
  });
}

export function discoverCandidateDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  const discovered = new Set<string>();
  const listings = new Map<string, string[]>();
  function children(dir: string): string[] {
    let names = listings.get(dir);
    if (!names) {
      // Walk real directories one segment at a time. A manifest glob must never traverse a link.
      names = readdirSync(join(root, dir), { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name);
      listings.set(dir, names);
    }
    return names;
  }
  function expand(dir: string, [segment, ...rest]: string[], exclude: string[], literal = false) {
    const recursive = !literal && segment === "**";
    if (recursive && rest.length) expand(dir, rest, exclude);
    for (const name of children(dir)) {
      if (name !== segment && (literal || name.startsWith(".") || IGNORED_DIRS.has(name) || !posix.matchesGlob(name, segment!))) continue;
      const path = dir ? dir + "/" + name : name;
      if (exclude.some(pattern => posix.matchesGlob(path, pattern))) continue;
      if (recursive) expand(path, [segment, ...rest], exclude);
      if (!rest.length) discovered.add(path);
      else if (!recursive) expand(path, rest, exclude, literal);
    }
  }

  const excluded: string[] = [];
  for (const manifest of ["package.json", "Cargo.toml", "go.work", "pyproject.toml"]) {
    const workspace = readWorkspace(root, manifest);
    if (!workspace) continue;
    for (const pattern of workspace.members) expand("", pattern.split("/"), workspace.exclude, workspace.literal);
    excluded.push(...workspace.exclude);
  }
  if (!discovered.size) {
    for (const container of ["packages", "apps", "services", "libs"]) expand("", [container, "*"], excluded);
  }
  if (!discovered.size) expand("", ["src", "*"], excluded);
  return [...discovered].sort().slice(0, 32);
}
