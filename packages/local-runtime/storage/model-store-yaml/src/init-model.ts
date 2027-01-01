import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { REVIEW_FAIL_ON_CATEGORIES, stableYaml, type Json } from "@archcontext/contracts";
import { assertPathHasNoSymlinkSegments } from "@archcontext/core/changeset-engine";
import { writeFileWithoutFollowingSymlinks } from "@archcontext/local-runtime/descriptor-write";

import { discoverDeclaredProcesses } from "./process-inference";
import { discoverCandidateDirs } from "./workspace-inference";



export interface InitializeArchContextOptions {
  infer?: boolean;
}

export function createDefaultManifest(productId: string, productName: string): Json {
  return {
    schemaVersion: "archcontext.manifest/v1",
    codeFacts: { provider: "builtin", mode: "embedded", required: true },
    content: {
      decisions: "docs/adr",
      policies: ".archcontext/policies",
      practices: ".archcontext/practices"
    },
    model: { layout: "split", root: ".archcontext/model" },
    privacy: {
      cloudContentUpload: "deny",
      localTunnel: { includeSourceByDefault: false, maxResultBytes: 8192 }
    },
    product: { governanceLevel: "auto", id: productId, name: productName },
    projection: { instructions: false },
    runtime: { checkpoint: { changedFileThreshold: 20, requiredBeforeComplete: true }, contextBudgetBytes: 12288 }
  };
}

/** Raised instead of writing when `init` would replace or complete an existing model (#167). */
export class ArchContextInitRefusedError extends Error {
  constructor(readonly existingPaths: string[]) {
    super(`archcontext-init-refused: .archcontext is already initialized or partially initialized (${existingPaths.join(", ")}); init never overwrites an existing model — change it through a ChangeSet, or remove these files deliberately before re-initializing`);
    this.name = "ArchContextInitRefusedError";
  }
}

/**
 * Creates the initial model. The files it writes are authoritative, so it is create-only: if any
 * of them already exists — even as a dangling symlink — nothing is written; each file is created
 * atomically without following symlinks in any path segment; and a failure part-way removes the
 * files this call created, so a failed init never leaves a silently half-initialized model.
 */
export function initializeArchContextModel(
  root: string,
  productName = "ArchContext Project",
  options: InitializeArchContextOptions = {}
): { inferredNodeIds: string[]; instructionsProjection: boolean; warnings?: string[] } {
  const productId = `product.${productName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app"}`;
  const files: Array<{ path: string; body: string }> = [];
  const addYaml = (path: string, value: Json) => files.push({ path, body: stableYaml(value) });
  const dirs = options.infer === true ? discoverCandidateDirs(root) : [];
  const inferred = inferInitialCapabilities(dirs);
  const processes = options.infer === true ? inferInitialProcesses(root, dirs) : [];
  const capabilitySlugs = inferred.length > 0 ? inferred.map((entry) => entry.slug) : ["architecture-context"];
  addYaml(".archcontext/manifest.yaml", createDefaultManifest(productId, productName));
  addYaml(".archcontext/product.yaml", {
    schemaVersion: "archcontext.product/v1",
    id: productId,
    name: productName,
    purpose: "Capture product intent for architecture-aware agent work.",
    users: [{ id: "developer", description: "Developer using an agentic coding runtime." }],
    capabilities: capabilitySlugs,
    successCriteria: ["Agent tasks bind to architecture context before completion."],
    nonGoals: [],
    riskDomains: []
  });
  if (inferred.length > 0) {
    for (const entry of inferred) {
      addYaml(`.archcontext/model/nodes/${entry.nodeId}.yaml`, {
        schemaVersion: "archcontext.node/v2",
        id: entry.nodeId,
        kind: "capability",
        name: entry.displayName,
        status: "active",
        summary: `Inferred capability boundary for ${entry.dir}.`,
        source: { include: [`${entry.dir}/**`] },
        extensions: {
          contractFiles: {
            agents: `${entry.dir}/AGENTS.md`,
            claude: `${entry.dir}/CLAUDE.md`
          }
        }
      });
    }
  } else {
    addYaml(".archcontext/model/nodes/capability.architecture.context.yaml", {
      schemaVersion: "archcontext.node/v2",
      id: "capability.architecture.context",
      kind: "capability",
      name: "Architecture Context",
      status: "active",
      summary: "Keeps product and architecture intent available to coding agents.",
      // Select the existing root authority pair, never phantom contract paths.
      ...(lstatIfExists(resolve(root, "AGENTS.md"))?.isFile() && lstatIfExists(resolve(root, "CLAUDE.md"))?.isFile()
        ? { extensions: { contractFiles: { agents: "AGENTS.md", claude: "CLAUDE.md" } } } : {})
    });
  }
  for (const { nodeId, name, manifestPath } of processes) {
    addYaml(`.archcontext/model/nodes/${nodeId}.yaml`, {
      schemaVersion: "archcontext.node/v2",
      id: nodeId,
      kind: "process",
      name,
      status: "active",
      summary: `Inferred process declared in ${manifestPath}.`,
      source: { include: [manifestPath] }
    });
  }
  addYaml(".archcontext/policies/review.yaml", {
    schemaVersion: "archcontext.policy/v1",
    id: "policy.review",
    failOn: [...REVIEW_FAIL_ON_CATEGORIES]
  });

  // The repository root is the trusted containment boundary (it may itself be reached through a
  // symlink); only paths below it are checked. Creating it keeps init usable on a fresh directory.
  mkdirSync(root, { recursive: true });
  const existing = files.filter((file) => {
    assertPathHasNoSymlinkSegments(root, file.path);
    return lstatIfExists(resolve(root, file.path)) !== undefined;
  }).map((file) => file.path);
  if (existing.length > 0) throw new ArchContextInitRefusedError(existing);

  const created: string[] = [];
  try {
    for (const file of files) {
      writeFileWithoutFollowingSymlinks({ root, path: file.path, body: withTrailingNewline(file.body), expectedHash: "missing" });
      created.push(file.path);
    }
    return {
      inferredNodeIds: [...inferred, ...processes].map((entry) => entry.nodeId),
      ...(options.infer && inferred.length === 0
        ? { warnings: ["Inference found no candidate directories. Wrote the placeholder capability.architecture.context."] }
        : {}),
      instructionsProjection: false
    };
  } catch (error) {
    for (const path of created.reverse()) rmSync(resolve(root, path), { force: true });
    throw error;
  }
}

interface InferredCapabilityEntry {
  dir: string;
  nodeId: string;
  slug: string;
  displayName: string;
}

function idSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "module";
}

function uniqueId(base: string, usedIds: Set<string>): string {
  let id = base;
  for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${base}-${suffix}`;
  usedIds.add(id);
  return id;
}

function inferInitialCapabilities(dirs: readonly string[]): InferredCapabilityEntry[] {
  const usedIds = new Set<string>();
  return dirs.map((dir) => {
    const segments = dir.split("/").map(idSegment);
    const domain = segments.length === 1 ? "workspace" : segments[0]!;
    const baseName = segments.length === 1 ? segments[0]! : segments.slice(1).join("-");
    const nodeId = uniqueId(`capability.${domain}.${baseName}`, usedIds);
    const slug = nodeId.slice("capability.".length).replace(/\./g, "-");
    const displayName = segments.map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(" / ");
    return { dir, nodeId, slug, displayName };
  });
}

function inferInitialProcesses(root: string, dirs: readonly string[]): Array<{ nodeId: string; name: string; manifestPath: string }> {
  const usedIds = new Set<string>();
  return discoverDeclaredProcesses(root, dirs).map(({ scope, name, manifestPath }) => ({
    nodeId: uniqueId(`process.${idSegment(scope)}.${idSegment(name)}`, usedIds),
    name,
    manifestPath
  }));
}

function lstatIfExists(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function withTrailingNewline(body: string): string {
  return body.endsWith("\n") ? body : `${body}\n`;
}
