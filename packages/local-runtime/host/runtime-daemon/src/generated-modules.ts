import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { posix } from "node:path";
import { isGeneratedModulePath, type GeneratedModuleBuildObservationV1, type Json } from "@archcontext/contracts";
import { computeWorktreeDigest, nativeNodeSource, resolveContainedWorktreeFile, worktreeDigestPaths, type NativeNode } from "@archcontext/core/architecture-domain";
import { resolveOwnership } from "@archcontext/core/module-statistics";
import { listGitVisibleFiles, readTrackedTreeEntries } from "@archcontext/local-runtime/git-adapter";

const MAX_RECEIPT_BYTES = 4096;
const MAX_MODULE_BYTES = 128 * 1024 * 1024;
const receiptPath = (output: string) => `${output}.archctx-build.json`;
const isDigest = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

function readContained(root: string, path: string, limit: number, consume: (chunk: Buffer) => void): void {
  const checked = resolveContainedWorktreeFile(root, path);
  const fd = openSync(checked.canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.dev !== checked.dev || before.ino !== checked.ino || before.nlink !== 1n || before.size > BigInt(limit)) throw new Error("Invalid artifact identity");
    const chunk = Buffer.alloc(65536);
    let size = 0;
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      size += count;
      if (size > limit) throw new Error("Artifact too large");
      consume(chunk.subarray(0, count));
    }
    const after = fstatSync(fd, { bigint: true });
    const current = resolveContainedWorktreeFile(root, path);
    if (BigInt(size) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || current.dev !== checked.dev || current.ino !== checked.ino) throw new Error("Artifact changed during read");
  } finally { closeSync(fd); }
}

function artifactDigest(root: string, output: string): string {
  const hash = createHash("sha256");
  readContained(root, output, MAX_MODULE_BYTES, chunk => { hash.update(chunk); });
  return `sha256:${hash.digest("hex")}`;
}

function declarations(root: string, nodes: NativeNode[], visible: ReadonlySet<string>) {
  const rows = nodes.flatMap(node => {
    const source = nativeNodeSource(node);
    return Array.isArray(source?.generatedModules) ? source.generatedModules.filter(row => row && typeof row === "object").map(row => ({ ...row, owner: node.id, exactInclude: source.include?.includes(row.output) === true })) : [];
  });
  if (!rows.length) return new Map<string, string>();
  let tracked: Set<string>;
  try { tracked = new Set(readTrackedTreeEntries(root).filter(entry => entry.type === "blob" && /^(100644|100755)$/.test(entry.mode)).map(entry => entry.path)); }
  catch { return new Map<string, string>(); }
  const digestMembers = new Set(worktreeDigestPaths([...visible]));
  const result = new Map<string, string>();
  for (const row of rows) {
    const { output, producer, owner } = row;
    if (!row.exactInclude || !isGeneratedModulePath(output) || !/\.[cm]?js$/.test(output) || !isGeneratedModulePath(producer) || output === producer || !tracked.has(producer) || !digestMembers.has(producer)
      || visible.has(output) || tracked.has(output) || visible.has(receiptPath(output)) || tracked.has(receiptPath(output)) || rows.filter(other => other.output === output).length !== 1) continue;
    const ownership = resolveOwnership(nodes, [output, producer]);
    const outputOwner = ownership.byPath.get(output);
    const producerOwner = ownership.byPath.get(producer);
    if (outputOwner?.ambiguous || outputOwner?.owners.length !== 1 || outputOwner.owners[0] !== owner || producerOwner?.ambiguous || producerOwner?.owners.length !== 1) continue;
    try { resolveContainedWorktreeFile(root, producer); } catch { continue; }
    result.set(output, producer);
  }
  return result;
}

/** Read-only receipt after a caller-controlled build, against a captured pre-build source digest.
 * This records an observation, not proof that a particular command ran. The build owns that claim.
 */
export function observeGeneratedModule(root: string, nodes: NativeNode[], sourceFiles: readonly string[], output: string, sourceDigest: string): GeneratedModuleBuildObservationV1 | undefined {
  const producer = declarations(root, nodes, new Set(sourceFiles)).get(output);
  if (!producer || !isDigest(sourceDigest)) return undefined;
  try { return { schemaVersion: "archcontext.generated-module-build/v1", output, producer, sourceDigest, outputDigest: artifactDigest(root, output) }; }
  catch { return undefined; }
}

function verifiedReceipt(root: string, output: string, producer: string, sourceDigest: string): GeneratedModuleBuildObservationV1 | undefined {
  try {
    const chunks: Buffer[] = [];
    readContained(root, receiptPath(output), MAX_RECEIPT_BYTES, chunk => chunks.push(Buffer.from(chunk)));
    const receipt = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || Object.keys(receipt).length !== 5
      || receipt.schemaVersion !== "archcontext.generated-module-build/v1" || receipt.output !== output || receipt.producer !== producer
      || receipt.sourceDigest !== sourceDigest || !isDigest(receipt.outputDigest)) return undefined;
    return receipt.outputDigest === artifactDigest(root, output) ? receipt as unknown as GeneratedModuleBuildObservationV1 : undefined;
  } catch { return undefined; }
}

/** Only complete, existing relative import observations can gain a literal generated endpoint.
 * Git-visible targets retain precedence; the generated artifact is never added to source facts.
 */
export function resolveGeneratedModuleImports<T extends { from: string; specifier: string; to: string | null }>(
  root: string, nodes: NativeNode[], sourceFiles: readonly string[], sourceDigest: string, imports: T[]
): { imports: T[]; observations: GeneratedModuleBuildObservationV1[] } {
  const unresolved = { imports, observations: [] };
  const map = declarations(root, nodes, new Set(sourceFiles));
  if (!map.size) return unresolved;
  const checked = new Map<string, GeneratedModuleBuildObservationV1 | undefined>();
  const resolved = imports.map(edge => {
    if (edge.to !== null || !edge.specifier.startsWith(".") || !/\.[cm]?js$/.test(edge.specifier)) return edge;
    const output = posix.normalize(posix.join(posix.dirname(edge.from), edge.specifier));
    const producer = map.get(output);
    if (!producer) return edge;
    if (!checked.has(output)) checked.set(output, verifiedReceipt(root, output, producer, sourceDigest));
    return checked.get(output) ? { ...edge, to: output } : edge;
  });
  if ([...checked.values()].some(Boolean)) {
    try { if (computeWorktreeDigest(root, listGitVisibleFiles(root)) !== sourceDigest) return unresolved; }
    catch { return unresolved; }
  }
  return { imports: resolved, observations: [...checked.values()].filter((row): row is GeneratedModuleBuildObservationV1 => row !== undefined).sort((a,b) => a.output < b.output ? -1 : a.output > b.output ? 1 : 0) };
}
