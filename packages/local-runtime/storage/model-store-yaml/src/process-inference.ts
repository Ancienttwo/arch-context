import { posix } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { readManifest, table } from "./workspace-inference";

/** Docker Compose reads the first of these that exists. */
const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];

export interface DeclaredProcess {
  /** The directory that declares the process, or `compose` for a compose service. */
  scope: string;
  name: string;
  /** The file that declares it. */
  manifestPath: string;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error("Expected a non-empty string");
  return value;
}

function packageBins(body: string): string[] {
  const manifest = table(JSON.parse(body));
  if (manifest.bin == null) return [];
  // A single command takes the package name without its npm scope.
  return typeof manifest.bin === "string" ? [text(manifest.name).split("/").at(-1)!] : Object.keys(table(manifest.bin));
}

function cargoBins(body: string): string[] {
  const { bin } = parseToml(body);
  if (bin === undefined) return [];
  if (!Array.isArray(bin)) throw new Error("Expected [[bin]] tables");
  return bin.map((entry) => text(table(entry).name));
}

/** Whether the last build stage declares a command. An inherited command is not a declaration. */
function dockerfileDeclaresCommand(body: string): boolean {
  let declared = false;
  let continued = false;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const instruction = continued ? "" : trimmed.split(/\s/, 1)[0]!.toUpperCase();
    continued = trimmed.endsWith("\\");
    if (instruction === "FROM") declared = false;
    if (instruction === "ENTRYPOINT" || instruction === "CMD") declared = true;
  }
  return declared;
}

/** The Dockerfile a service builds, relative to the repository. Undefined for an image, an inline file or a remote context. */
function builtDockerfile(service: Record<string, unknown>): string | undefined {
  if (service.build == null) return undefined;
  const build = typeof service.build === "string" ? { context: service.build } : table(service.build);
  if (build.dockerfile_inline !== undefined) return undefined;
  const context = build.context === undefined ? "." : text(build.context);
  if (context.includes("://")) return undefined;
  return posix.join(context, build.dockerfile === undefined ? "Dockerfile" : text(build.dockerfile));
}

/**
 * The long-lived or invoked programs that the repository declares: npm `bin`, Cargo `[[bin]]`,
 * a Dockerfile command and compose services. `init --infer` reads them once to write a first model
 * (ADR-0049 §6). It reports only what a file states, never an implicit target or an inherited command.
 */
export function discoverDeclaredProcesses(root: string, dirs: readonly string[]): DeclaredProcess[] {
  const processes: DeclaredProcess[] = [];
  const built = new Set<string>();
  for (const manifestPath of COMPOSE_FILES) {
    const services = readManifest(root, manifestPath, (body) =>
      Object.entries(table(table(parseYaml(body, { merge: true, logLevel: "error" }) ?? undefined).services ?? undefined))
        .map(([name, service]) => ({ name, dockerfile: builtDockerfile(table(service)) })));
    if (!services) continue;
    for (const { name, dockerfile } of services) {
      processes.push({ scope: "compose", name, manifestPath });
      if (dockerfile) built.add(dockerfile);
    }
    break;
  }
  for (const dir of ["", ...dirs]) {
    const scope = dir || "workspace";
    const declare = (file: string, names: (body: string) => string[]) => {
      const manifestPath = posix.join(dir, file);
      for (const name of readManifest(root, manifestPath, names) ?? []) processes.push({ scope, name, manifestPath });
    };
    declare("package.json", packageBins);
    declare("Cargo.toml", cargoBins);
    // A compose service that builds this Dockerfile is the same process.
    if (!built.has(posix.join(dir, "Dockerfile"))) {
      declare("Dockerfile", (body) => dockerfileDeclaresCommand(body) ? ["container"] : []);
    }
  }
  return processes;
}
