import {
  isRepoRelativePosixPath,
  REF_IMPACT_LIMITS,
  type ExtractedBlobFactsV1,
  type ExtractedDeclarationFactV1,
  type NativeContextModel,
  type NativeContextSnapshot
} from "@archcontext/contracts";
import { nativeNodeSource, type NativeNode } from "@archcontext/core/projection-engine";
import {
  EXTRACTION_VERSION,
  MAX_EXTRACTION_SOURCE_BYTES,
  extractBlobFactsForLanguage,
  extractBlobFactsForLanguageSync,
  isCodeFactsGrammarLoaded,
  languageForPath,
  preloadCodeFactsGrammars
} from "../../code-facts-extractor/src/index";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "../../code-facts-store/src/index";
import { readGitBlobTree } from "../../../storage/git-adapter/src/index";
import type { RefImpactFacts } from "../../../storage/model-store-yaml/src/ref-impact";
import { streamGitBlobsChunked } from "./tree-manifest";

export interface ReadBuiltinRefImpactOptions {
  databasePath?: string;
  persistToStore?: boolean;
}

interface CollectedEntrypointPaths {
  neededPaths: Set<string>;
  flowStepCount: number;
  exceededFlowSteps: boolean;
}

function collectModelSelectorPaths(model: NativeContextModel): CollectedEntrypointPaths {
  const neededPaths = new Set<string>();
  let flowStepCount = 0;
  for (const node of model.nodes) {
    for (const entry of nativeNodeSource(node as unknown as NativeNode)?.entrypoints ?? []) {
      for (const source of entry.symbols) {
        for (const sink of source.sinks) {
          flowStepCount += 1;
          if (flowStepCount > REF_IMPACT_LIMITS.flowSteps) {
            return { neededPaths, flowStepCount, exceededFlowSteps: true };
          }
          if (isRepoRelativePosixPath(entry.path)) neededPaths.add(entry.path);
          if (isRepoRelativePosixPath(sink.path)) neededPaths.add(sink.path);
        }
      }
    }
  }
  return { neededPaths, flowStepCount, exceededFlowSteps: false };
}

function bindSelectorsFromBlobFacts(
  model: NativeContextModel,
  ref: { commitSha: string; treeOid: string },
  factsByPath: ReadonlyMap<string, ExtractedBlobFactsV1>,
  validTreePaths: ReadonlySet<string>
): RefImpactFacts | undefined {
  const selectors: RefImpactFacts["selectors"] = [];
  for (const node of model.nodes) {
    for (const entry of nativeNodeSource(node as unknown as NativeNode)?.entrypoints ?? []) {
      for (const source of entry.symbols) {
        for (const sink of source.sinks) {
          if (selectors.length >= REF_IMPACT_LIMITS.flowSteps) return undefined;
          const identity = { entrypointId: entry.id, sourceSymbol: source.name, sinkId: sink.id };
          const ranges: { path: string; startLine: number; endLine: number }[] = [];
          let unknown = false;
          let unresolved = false;

          for (const [path, symbolName] of [[entry.path, source.name], [sink.path, sink.symbol]] as const) {
            if (!validTreePaths.has(path) || !languageForPath(path)) {
              unknown = true;
              continue;
            }
            const blobFacts = factsByPath.get(path);
            if (!blobFacts || blobFacts.oversize || blobFacts.parseErrors > 0) {
              unknown = true;
              continue;
            }
            const matches: ExtractedDeclarationFactV1[] = blobFacts.declarations.filter(
              (decl) => decl.name === symbolName || decl.qualifiedName === symbolName
            );
            if (matches.length === 0) {
              unresolved = true;
              continue;
            }
            const uniqueMatch = matches.length === 1 ? matches[0] : undefined;
            if (
              !uniqueMatch ||
              !Number.isSafeInteger(uniqueMatch.startLine) ||
              !Number.isSafeInteger(uniqueMatch.endLine) ||
              uniqueMatch.startLine < 1 ||
              uniqueMatch.endLine < uniqueMatch.startLine ||
              uniqueMatch.endLine > blobFacts.lineCount
            ) {
              unknown = true;
              continue;
            }
            ranges.push({
              path,
              startLine: uniqueMatch.startLine,
              endLine: uniqueMatch.endLine
            });
          }

          selectors.push(
            unknown
              ? { ...identity, status: "unknown" }
              : unresolved
                ? { ...identity, status: "unresolved" }
                : { ...identity, status: "resolved", ranges }
          );
        }
      }
    }
  }
  return { ...ref, selectors };
}

function inspectRefSelectorTree(
  root: string,
  model: NativeContextModel,
  ref: { commitSha: string; treeOid: string }
) {
  const collected = collectModelSelectorPaths(model);
  if (collected.exceededFlowSteps) return undefined;

  const treeEntries = readGitBlobTree(root, ref.treeOid, { sizes: true, trees: false });
  const validTreePaths = new Set<string>();
  const targetEntries: {
    path: string;
    language: NonNullable<ReturnType<typeof languageForPath>>;
    objectId: string;
    byteLength: number;
  }[] = [];

  let totalBytes = 0;
  for (const entry of treeEntries) {
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) continue;
    if (!entry.utf8Valid || !isRepoRelativePosixPath(entry.path)) continue;
    validTreePaths.add(entry.path);

    if (!collected.neededPaths.has(entry.path)) continue;
    const language = languageForPath(entry.path);
    if (!language) continue;
    if (entry.byteLength === null || entry.byteLength > MAX_EXTRACTION_SOURCE_BYTES) {
      continue;
    }
    totalBytes += entry.byteLength;
    targetEntries.push({
      path: entry.path,
      language,
      objectId: entry.objectId,
      byteLength: entry.byteLength
    });
  }

  if (targetEntries.length > REF_IMPACT_LIMITS.codeFactFiles || totalBytes > REF_IMPACT_LIMITS.codeFactBytes) {
    return undefined;
  }

  return { validTreePaths, targetEntries };
}

/**
 * Checkout-free historical `--ref` impact resolver (`ADR-0059` §3.1 & §5.3, #409).
 * Resolves flow-step symbol line ranges for arbitrary commits directly from `git ls-tree` +
 * `git_oid_map` + `git cat-file --batch` + `blob_facts` without requiring any live checkout match.
 */
export async function readBuiltinRefImpactFacts(
  root: string,
  base: { model: NativeContextModel; snapshot: NativeContextSnapshot },
  head: { model: NativeContextModel; snapshot: NativeContextSnapshot },
  options: ReadBuiltinRefImpactOptions = {}
): Promise<{ baseFacts?: RefImpactFacts; headFacts?: RefImpactFacts }> {
  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = options.persistToStore
      ? CodeFactsBlobStore.openWritable(dbPath)
      : CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    store = undefined;
  }

  try {
    const resolveOne = async (
      input: { model: NativeContextModel; snapshot: NativeContextSnapshot }
    ): Promise<RefImpactFacts | undefined> => {
      if (input.snapshot.source !== "ref") return undefined;
      try {
        const inspected = inspectRefSelectorTree(root, input.model, input.snapshot);
        if (!inspected) return undefined;

        const oids = [...new Set(inspected.targetEntries.map((e) => e.objectId))];
        const oidMap = store ? store.lookupGitOids(oids) : new Map();

        const needStream = inspected.targetEntries.filter((entry) => {
          const mapped = oidMap.get(entry.objectId);
          if (!mapped || !mapped.utf8Valid) return true;
          const cached = store?.readBlobFacts({
            blobSha256: mapped.blobSha256,
            language: entry.language,
            extractorVersion: EXTRACTION_VERSION
          });
          return cached === undefined;
        });

        const streamed = needStream.length > 0
          ? streamGitBlobsChunked(
              root,
              needStream.map((e) => ({ objectId: e.objectId, byteLength: e.byteLength }))
            )
          : new Map();

        if (options.persistToStore && store && !store.isReadOnly && streamed.size > 0) {
          store.putGitOidMappings(
            [...streamed.values()].map((m) => ({
              gitOid: m.gitOid,
              blobSha256: m.blobSha256,
              byteLength: m.byteLength,
              utf8Valid: m.utf8Valid
            }))
          );
        }

        const factsByPath = new Map<string, ExtractedBlobFactsV1>();
        const newlyExtracted: ExtractedBlobFactsV1[] = [];

        for (const entry of inspected.targetEntries) {
          const mapped = oidMap.get(entry.objectId);
          if (mapped && mapped.utf8Valid) {
            const cached = store?.readBlobFacts({
              blobSha256: mapped.blobSha256,
              language: entry.language,
              extractorVersion: EXTRACTION_VERSION
            });
            if (cached) {
              factsByPath.set(entry.path, cached);
              continue;
            }
          }
          const fresh = streamed.get(entry.objectId);
          if (!fresh || !fresh.utf8Valid || !fresh.bytes) continue;
          const parsed = await extractBlobFactsForLanguage(entry.language, fresh.bytes);
          factsByPath.set(entry.path, parsed);
          newlyExtracted.push(parsed);
        }

        if (options.persistToStore && store && !store.isReadOnly && newlyExtracted.length > 0) {
          store.upsertBlobFactsBatch(newlyExtracted);
        }

        return bindSelectorsFromBlobFacts(input.model, input.snapshot, factsByPath, inspected.validTreePaths);
      } catch {
        return undefined;
      }
    };

    const baseFacts = await resolveOne(base);
    const headFacts = await resolveOne(head);
    return {
      ...(baseFacts ? { baseFacts } : {}),
      ...(headFacts ? { headFacts } : {})
    };
  } finally {
    store?.close();
  }
}

/**
 * Synchronous counterpart to `readBuiltinRefImpactFacts` for synchronous `readRefImpact` callers:
 * reads cached `code-facts.sqlite` blobs read-only and falls back to synchronous WASM parsing when
 * grammars have been preloaded via `preloadCodeFactsGrammars()`.
 */
export function readBuiltinRefImpactFactsSync(
  root: string,
  base: { model: NativeContextModel; snapshot: NativeContextSnapshot },
  head: { model: NativeContextModel; snapshot: NativeContextSnapshot },
  options: { databasePath?: string } = {}
): { baseFacts?: RefImpactFacts; headFacts?: RefImpactFacts } {
  const dbPath = options.databasePath ?? defaultCodeFactsStorePath(root);
  let store: CodeFactsBlobStore | undefined;
  try {
    store = CodeFactsBlobStore.openReadOnly(dbPath);
  } catch {
    store = undefined;
  }

  try {
    const resolveOne = (
      input: { model: NativeContextModel; snapshot: NativeContextSnapshot }
    ): RefImpactFacts | undefined => {
      if (input.snapshot.source !== "ref") return undefined;
      try {
        const inspected = inspectRefSelectorTree(root, input.model, input.snapshot);
        if (!inspected) return undefined;

        const oids = [...new Set(inspected.targetEntries.map((e) => e.objectId))];
        const oidMap = store ? store.lookupGitOids(oids) : new Map();

        const needStream = inspected.targetEntries.filter((entry) => {
          const mapped = oidMap.get(entry.objectId);
          if (!mapped || !mapped.utf8Valid) return true;
          return !store?.readBlobFacts({
            blobSha256: mapped.blobSha256,
            language: entry.language,
            extractorVersion: EXTRACTION_VERSION
          });
        });

        for (const missing of needStream) {
          if (!isCodeFactsGrammarLoaded(missing.language)) return undefined;
        }

        const streamed = needStream.length > 0
          ? streamGitBlobsChunked(
              root,
              needStream.map((e) => ({ objectId: e.objectId, byteLength: e.byteLength }))
            )
          : new Map();

        const factsByPath = new Map<string, ExtractedBlobFactsV1>();
        for (const entry of inspected.targetEntries) {
          const mapped = oidMap.get(entry.objectId);
          if (mapped && mapped.utf8Valid) {
            const cached = store?.readBlobFacts({
              blobSha256: mapped.blobSha256,
              language: entry.language,
              extractorVersion: EXTRACTION_VERSION
            });
            if (cached) {
              factsByPath.set(entry.path, cached);
              continue;
            }
          }
          const fresh = streamed.get(entry.objectId);
          if (!fresh || !fresh.utf8Valid || !fresh.bytes) continue;
          factsByPath.set(entry.path, extractBlobFactsForLanguageSync(entry.language, fresh.bytes));
        }

        return bindSelectorsFromBlobFacts(input.model, input.snapshot, factsByPath, inspected.validTreePaths);
      } catch {
        return undefined;
      }
    };

    const baseFacts = resolveOne(base);
    const headFacts = resolveOne(head);
    return {
      ...(baseFacts ? { baseFacts } : {}),
      ...(headFacts ? { headFacts } : {})
    };
  } finally {
    store?.close();
  }
}

export { preloadCodeFactsGrammars };
