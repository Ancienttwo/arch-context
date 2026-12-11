import {
  CHANGESET_OWNERSHIP_DELTA_PATH_LIMIT,
  CHANGESET_OWNERSHIP_DELTA_SCHEMA_VERSION,
  digestJson,
  type ChangeSetOwnershipDeltaComputedV1,
  type Json,
  type OwnershipDeltaCategoryV1,
  type OwnershipDeltaFileV1
} from "@archcontext/contracts";
import { ancestorChain, deepestOnOneParentChain, globLiteralPrefixLength, matchesGlob, nativeNodeSource, type NativeNode } from "@archcontext/core/architecture-domain";

export { ancestorChain };

export interface OwnershipResolution {
  /** Node ids that own this file. More than one id means the claim is contested. */
  owners: string[];
  /** True when the candidates did not collapse to a single `parent` chain. */
  ambiguous: boolean;
}

export interface OwnershipIndex {
  /** Resolution per tracked file path. */
  byPath: Map<string, OwnershipResolution>;
  /** Sorted owned file paths per node id; a node that owns nothing is absent. */
  filesByNode: Map<string, string[]>;
  ownedFileCount: number;
  /**
   * Unclaimed files that sit under a declared source root and that no node excludes; see
   * `countsAsUnowned`. Every unclaimed file still appears in `byPath` with no owners.
   */
  unownedFileCount: number;
  /** The sorted paths `unownedFileCount` counts: exactly the actionable ownership gaps. */
  unownedPaths: string[];
  multiplyOwnedFileCount: number;
}

/**
 * Resolves tracked files to owning nodes under the PRD ancestor rule.
 *
 * The PRD needs the *structural* rule — a file claimed by both `packages/core/**` and
 * `packages/core/analysis/pressure-engine/**` belongs to the component, because the component is a
 * descendant of the module in the model, regardless of which glob happens to carry the longer
 * literal prefix. That rule is `deepestOnOneParentChain`, the same function `archctx resolve`
 * calls, so both resolvers give one answer when the claimants sit on one chain. They differ only
 * across chains: `archctx resolve` applies the ADR-0043 longest-literal-prefix tie-break there,
 * while this index treats claimants that do not sit on one `parent` chain as a real modeling
 * conflict, so all of them keep the file and all of them report ambiguity rather than letting one
 * silently win.
 */
export function resolveOwnership(nodes: NativeNode[], paths: string[]): OwnershipIndex {
  const declaring = nodes.filter((node) => (nativeNodeSource(node)?.include ?? []).length > 0);
  const parents = new Map<string, string | undefined>(nodes.map((node) => [node.id, node.parent]));
  const roots = declaredSourceRoots(declaring);
  const excludes = declaring.flatMap((node) => nativeNodeSource(node)?.exclude ?? []);
  const byPath = new Map<string, OwnershipResolution>();
  const filesByNode = new Map<string, string[]>();
  let ownedFileCount = 0;
  let unownedFileCount = 0;
  let multiplyOwnedFileCount = 0;
  const unownedPaths: string[] = [];

  for (const path of paths) {
    const candidates = declaring.filter((node) => claims(node, path));
    if (candidates.length === 0) {
      if (countsAsUnowned(path, roots, excludes)) {
        unownedFileCount += 1;
        unownedPaths.push(path);
      }
      byPath.set(path, { owners: [], ambiguous: false });
      continue;
    }
    const resolution = resolveCandidates(candidates, parents);
    ownedFileCount += 1;
    if (resolution.ambiguous) multiplyOwnedFileCount += 1;
    byPath.set(path, resolution);
    for (const owner of resolution.owners) {
      const files = filesByNode.get(owner);
      if (files) files.push(path);
      else filesByNode.set(owner, [path]);
    }
  }
  for (const files of filesByNode.values()) files.sort();
  return { byPath, filesByNode, ownedFileCount, unownedFileCount, unownedPaths: unownedPaths.sort(), multiplyOwnedFileCount };
}

/**
 * Whether an unclaimed file is an actionable ownership gap.
 *
 * The universe is every git-tracked blob, so counting every unclaimed file would make docs, plans
 * and task notes permanent "unowned" noise that no model change is meant to clear. A gap counts
 * only under a top-level directory the model already declares source in, and a file some node
 * explicitly excludes is a deliberate "not architecture" declaration rather than a gap. A model
 * that declares no source at all keeps the whole repository in scope: nothing is modeled yet.
 */
function countsAsUnowned(path: string, roots: string[] | null, excludes: string[]): boolean {
  if (roots !== null && !roots.some((root) => path.startsWith(root))) return false;
  return !excludes.some((pattern) => matchesGlob(path, pattern));
}

/**
 * The top-level directory each `include` glob declares source in, or `""` for a glob that spans
 * the repository root (`**`, `*.ts`). A literal root-level file such as `package.json` declares
 * only itself. `null` means no node declares any source.
 */
function declaredSourceRoots(declaring: NativeNode[]): string[] | null {
  if (declaring.length === 0) return null;
  const roots = new Set<string>();
  for (const node of declaring) {
    for (const pattern of nativeNodeSource(node)?.include ?? []) {
      const literal = pattern.slice(0, globLiteralPrefixLength(pattern));
      const slash = literal.indexOf("/");
      if (slash !== -1) roots.add(literal.slice(0, slash + 1));
      else if (literal.length < pattern.length) roots.add("");
    }
  }
  return [...roots];
}

/** `source.exclude` is applied before `source.include`: an excluded path is never a candidate. */
function claims(node: NativeNode, path: string): boolean {
  const source = nativeNodeSource(node);
  const include = source?.include ?? [];
  if (include.length === 0) return false;
  if ((source?.exclude ?? []).some((pattern) => matchesGlob(path, pattern))) return false;
  return include.some((pattern) => matchesGlob(path, pattern));
}

function resolveCandidates(candidates: NativeNode[], parents: Map<string, string | undefined>): OwnershipResolution {
  const ids = candidates.map((node) => node.id);
  const owner = deepestOnOneParentChain(ids, parents);
  if (owner !== undefined) return { owners: [owner], ambiguous: false };
  return { owners: ids.sort(), ambiguous: true };
}

/**
 * The ownership effect of replacing `before` with `after`, over one file set and under the same
 * rule as `resolveOwnership`. Each changed file lands in exactly one category, checked in this
 * order: newly contested, newly owned, newly unowned, owner changed. `changedNodeIds` names the
 * nodes whose `source.include`, `source.exclude` or `parent` differ, or that exist on one side only.
 */
export function ownershipDelta(
  before: NativeNode[],
  after: NativeNode[],
  paths: string[],
  pathLimit: number = CHANGESET_OWNERSHIP_DELTA_PATH_LIMIT
): ChangeSetOwnershipDeltaComputedV1 {
  const changedNodeIds = ownershipRelevantChanges(before, after);
  const beforeIndex = resolveOwnership(before, paths);
  // No ownership input moved, so the planned model resolves every file exactly as the current one.
  const afterIndex = changedNodeIds.length === 0 ? beforeIndex : resolveOwnership(after, paths);
  const categories: Record<"becameOwned" | "becameContested" | "ownerChanged" | "becameUnowned", OwnershipDeltaFileV1[]> = {
    becameOwned: [],
    becameContested: [],
    ownerChanged: [],
    becameUnowned: []
  };
  for (const path of [...paths].sort()) {
    const was = beforeIndex.byPath.get(path) ?? { owners: [], ambiguous: false };
    const now = afterIndex.byPath.get(path) ?? { owners: [], ambiguous: false };
    if (sameOwners(was.owners, now.owners)) continue;
    const file = { path, before: [...was.owners].sort(), after: [...now.owners].sort() };
    if (now.ambiguous && !was.ambiguous) categories.becameContested.push(file);
    else if (was.owners.length === 0) categories.becameOwned.push(file);
    else if (now.owners.length === 0) categories.becameUnowned.push(file);
    else categories.ownerChanged.push(file);
  }
  const summary = (index: OwnershipIndex) => ({
    ownedFileCount: index.ownedFileCount,
    multiplyOwnedFileCount: index.multiplyOwnedFileCount,
    unownedFileCount: index.unownedFileCount
  });
  const bounded = (files: OwnershipDeltaFileV1[]): OwnershipDeltaCategoryV1 => {
    const listed = files.slice(0, pathLimit);
    return { count: files.length, files: listed, omittedCount: files.length - listed.length };
  };
  return {
    schemaVersion: CHANGESET_OWNERSHIP_DELTA_SCHEMA_VERSION,
    status: "computed",
    ownershipRule: "parent-chain",
    fileUniverse: "head-tracked-files",
    trackedFileCount: paths.length,
    changedNodeIds,
    pathLimit,
    before: summary(beforeIndex),
    after: summary(afterIndex),
    becameOwned: bounded(categories.becameOwned),
    becameContested: bounded(categories.becameContested),
    ownerChanged: bounded(categories.ownerChanged),
    becameUnowned: bounded(categories.becameUnowned)
  };
}

/** Node ids whose ownership inputs differ between the two node sets, sorted. */
function ownershipRelevantChanges(before: NativeNode[], after: NativeNode[]): string[] {
  const key = (node: NativeNode | undefined): string => {
    if (node === undefined) return "absent";
    const source = nativeNodeSource(node);
    return digestJson({
      include: source?.include ?? [],
      exclude: source?.exclude ?? [],
      parent: node.parent ?? null
    } as unknown as Json);
  };
  const beforeById = new Map(before.map((node) => [node.id, node]));
  const afterById = new Map(after.map((node) => [node.id, node]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  return [...ids].filter((id) => key(beforeById.get(id)) !== key(afterById.get(id))).sort();
}

function sameOwners(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedRight = [...right].sort();
  return [...left].sort().every((owner, index) => owner === sortedRight[index]);
}
