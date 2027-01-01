import { matchesGlob } from "./source-globs";
import { nativeNodeSource, type NativeModel } from "./native-model";

/** One node's declared source footprint, resolved to repo-relative files. */
export interface DeclaredSourceFootprint {
  nodeId: string;
  files: string[];
  includePatterns: string[];
  excludePatterns: string[];
}

/** Never capability source, even when tracked: Git metadata and vendored dependency trees. */
const FOOTPRINT_SKIPPED_SEGMENTS = new Set([".git", "node_modules"]);

/**
 * Resolves every node's `source.include` minus `source.exclude` to the repo-relative files it
 * selects. Shared by the scale signal loader, the footprint digests, the source tree digest and the
 * code-index adapter that measures import edges, so all of them answer "which files a declaration selects
 * (not an exclusive owner)" the same way.
 *
 * `sourceFiles` is the universe the globs are matched against: the repository's Git-visible files
 * (tracked plus untracked, non-ignored), listed by the local runtime's Git adapter
 * (`listGitVisibleFiles`). Core never walks the filesystem for it, so a gitignored file under
 * a declared include — a build artifact, a cache, a local secret — can never enter a footprint, a
 * digest or a scale signal. Consumers that measure file content verify the selected paths against their repository root.
 */
export function resolveDeclaredSourceFootprints(model: NativeModel, sourceFiles: readonly string[]): DeclaredSourceFootprint[] {
  const nodes = model.nodes.filter((node) => (nativeNodeSource(node)?.include ?? []).length > 0);
  if (nodes.length === 0) return [];
  const scanned = [...new Set(sourceFiles)]
    .filter((path) => !path.split("/").some((segment) => FOOTPRINT_SKIPPED_SEGMENTS.has(segment)))
    .sort((left, right) => left.localeCompare(right));
  return nodes
    .map((node) => {
      const source = nativeNodeSource(node)!;
      const includePatterns = [...(source.include ?? [])];
      const excludePatterns = [...(source.exclude ?? [])];
      const files = scanned
        .filter((path) =>
          !excludePatterns.some((pattern) => matchesGlob(path, pattern))
          && includePatterns.some((pattern) => matchesGlob(path, pattern))
        )
        .sort((left, right) => left.localeCompare(right));
      return { nodeId: node.id, files, includePatterns, excludePatterns };
    })
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId));
}
