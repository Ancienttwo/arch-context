import { extractGoFacts, extractPythonFacts, extractRustFacts } from "./extractors/other-langs";
import { extractTsJsFacts, type RawExtractedTreeFacts } from "./extractors/ts-js";
import { countSourceLines, languageForPath, measureSourceBlob, oversizeSourceStamp, supportsPath } from "./language-router";
import {
  CODE_FACTS_DECLARATION_KINDS,
  CODE_FACTS_LANGUAGES,
  CODE_FACTS_OCCURRENCE_KINDS,
  EXTRACTION_VERSION,
  MAX_EXTRACTION_SOURCE_BYTES,
  type CodeFactsDeclarationKindV1,
  type CodeFactsLanguageV1,
  type CodeFactsOccurrenceKindV1,
  type ExtractedBlobFactsV1,
  type ExtractedDeclarationFactV1,
  type ExtractedImportFactV1,
  type ExtractedOccurrenceFactV1,
  type SourceHashMeasurementV1
} from "./types";
import {
  countSyntaxErrors,
  isCodeFactsGrammarLoaded as isWasmGrammarLoaded,
  PINNED_WASM_ARTIFACT_DIGESTS,
  preloadCodeFactsGrammars as preloadWasmGrammars,
  TreeSitterWasmIntegrityError,
  withParsedSyntaxTree,
  withParsedSyntaxTreeSync,
  type SyntaxNode
} from "./wasm-runtime";
import {
  activeCodeFactsExtractorEngine,
  ARCHCONTEXT_EXTRACTOR_ENGINE_ENV,
  ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV,
  EXPECTED_NATIVE_KERNEL_ABI,
  evaluateNativeKernelAbi,
  inspectNativeKernelStatus,
  isNativeKernelAvailable,
  nativeExtractBlobFacts,
  nativeIndexBlobsToSqlite,
  nativeQueryCallees,
  nativeQuerySelectorEvidence,
  nativeQueryStructuralFacts,
  type NativeCalleesRequest,
  type NativeCalleesResult,
  type NativeIndexBlobItem,
  type NativeIndexBlobsRequest,
  type NativeIndexBlobsResult,
  type NativeKernelHealthStatus,
  type NativeKernelLoadSource,
  type NativeKernelStatus,
  type NativeManifestEntryInput,
  type NativeModuleIndexInput,
  type NativeSelectorEvidenceRequest,
  type NativeSelectorEvidenceResult,
  type NativeSelectorQueryInput,
  type NativeStructuralFactsRequest,
  type NativeStructuralFactsResult
} from "./native-kernel";

export async function preloadCodeFactsGrammars(
  languages: readonly CodeFactsLanguageV1[] = CODE_FACTS_LANGUAGES
): Promise<void> {
  if (isNativeKernelAvailable()) return;
  await preloadWasmGrammars(languages);
}

export function isCodeFactsGrammarLoaded(language: CodeFactsLanguageV1): boolean {
  if (isNativeKernelAvailable()) return true;
  return isWasmGrammarLoaded(language);
}

export {
  ARCHCONTEXT_EXTRACTOR_ENGINE_ENV,
  ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV,
  CODE_FACTS_DECLARATION_KINDS,
  CODE_FACTS_LANGUAGES,
  CODE_FACTS_OCCURRENCE_KINDS,
  EXPECTED_NATIVE_KERNEL_ABI,
  EXTRACTION_VERSION,
  MAX_EXTRACTION_SOURCE_BYTES,
  PINNED_WASM_ARTIFACT_DIGESTS,
  TreeSitterWasmIntegrityError,
  activeCodeFactsExtractorEngine,
  countSourceLines,
  evaluateNativeKernelAbi,
  inspectNativeKernelStatus,
  isNativeKernelAvailable,
  languageForPath,
  measureSourceBlob,
  nativeIndexBlobsToSqlite,
  nativeQueryCallees,
  nativeQuerySelectorEvidence,
  nativeQueryStructuralFacts,
  oversizeSourceStamp,
  supportsPath,
  type CodeFactsDeclarationKindV1,
  type CodeFactsLanguageV1,
  type CodeFactsOccurrenceKindV1,
  type ExtractedBlobFactsV1,
  type ExtractedDeclarationFactV1,
  type ExtractedImportFactV1,
  type ExtractedOccurrenceFactV1,
  type NativeCalleesRequest,
  type NativeCalleesResult,
  type NativeIndexBlobItem,
  type NativeIndexBlobsRequest,
  type NativeIndexBlobsResult,
  type NativeKernelHealthStatus,
  type NativeKernelLoadSource,
  type NativeKernelStatus,
  type NativeManifestEntryInput,
  type NativeModuleIndexInput,
  type NativeSelectorEvidenceRequest,
  type NativeSelectorEvidenceResult,
  type NativeSelectorQueryInput,
  type NativeStructuralFactsRequest,
  type NativeStructuralFactsResult,
  type SourceHashMeasurementV1
};

function dispatchLanguageExtractor(language: CodeFactsLanguageV1, root: SyntaxNode): RawExtractedTreeFacts {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      return extractTsJsFacts(root);
    case "python":
      return extractPythonFacts(root);
    case "go":
      return extractGoFacts(root);
    case "rust":
      return extractRustFacts(root);
  }
}

function buildOversizeBlobFacts(
  language: CodeFactsLanguageV1,
  measured: SourceHashMeasurementV1
): ExtractedBlobFactsV1 {
  return {
    blobSha256: measured.blobSha256,
    language,
    extractorVersion: EXTRACTION_VERSION,
    byteLength: measured.byteLength,
    lineCount: measured.lineCount,
    oversize: true,
    parseErrors: 0,
    declarations: [],
    imports: [],
    occurrences: []
  };
}

function buildParsedBlobFacts(
  language: CodeFactsLanguageV1,
  measured: SourceHashMeasurementV1,
  root: SyntaxNode
): ExtractedBlobFactsV1 {
  const parseErrors = countSyntaxErrors(root);
  const extracted = dispatchLanguageExtractor(language, root);
  return {
    blobSha256: measured.blobSha256,
    language,
    extractorVersion: EXTRACTION_VERSION,
    byteLength: measured.byteLength,
    lineCount: measured.lineCount,
    oversize: false,
    parseErrors,
    declarations: extracted.declarations,
    imports: extracted.imports,
    occurrences: extracted.occurrences
  };
}

/**
 * Extracts deterministic content-addressed L1 code facts for `(language, source)` using the pinned
 * `web-tree-sitter` WASM grammar bundle (ADR-0059 §4).
 *
 * - Sources exceeding `MAX_EXTRACTION_SOURCE_BYTES` (1 MiB) return an `oversize: true` record with
 *   empty arrays and the deterministic `oversize:<byteLength>` SHA-256 stamp without parsing.
 * - Invalid UTF-8 byte inputs fail closed by throwing `TypeError`.
 */
export async function extractBlobFactsForLanguage(
  language: CodeFactsLanguageV1,
  source: string | Uint8Array
): Promise<ExtractedBlobFactsV1> {
  const native = nativeExtractBlobFacts(language, source);
  if (native !== null) return native;
  const measured = measureSourceBlob(source);
  if (measured.oversize || measured.utf8Text === null) {
    return buildOversizeBlobFacts(language, measured);
  }
  const utf8Text = measured.utf8Text;
  return withParsedSyntaxTree(language, utf8Text, (root) => buildParsedBlobFacts(language, measured, root));
}

/**
 * Synchronous extraction for preloaded grammars (`preloadCodeFactsGrammars`).
 */
export function extractBlobFactsForLanguageSync(
  language: CodeFactsLanguageV1,
  source: string | Uint8Array
): ExtractedBlobFactsV1 {
  const native = nativeExtractBlobFacts(language, source);
  if (native !== null) return native;
  const measured = measureSourceBlob(source);
  if (measured.oversize || measured.utf8Text === null) {
    return buildOversizeBlobFacts(language, measured);
  }
  return withParsedSyntaxTreeSync(language, measured.utf8Text, (root) => buildParsedBlobFacts(language, measured, root));
}

/**
 * Stateless single-file extraction (`ADR-0059` §4.1): resolves `filePath` to a supported grammar
 * and extracts full `ExtractedBlobFactsV1` in memory without opening any SQLite store.
 * Returns `undefined` when `filePath`'s extension is unsupported.
 */
export async function extractFactsFromSource(
  filePath: string,
  source: string | Uint8Array
): Promise<ExtractedBlobFactsV1 | undefined> {
  const language = languageForPath(filePath);
  if (!language) return undefined;
  return extractBlobFactsForLanguage(language, source);
}

export function extractFactsFromSourceSync(
  filePath: string,
  source: string | Uint8Array
): ExtractedBlobFactsV1 | undefined {
  const language = languageForPath(filePath);
  if (!language) return undefined;
  return extractBlobFactsForLanguageSync(language, source);
}

/**
 * Stateless declaration-only helper matching `BuiltinSymbolReader.declarationsInSource` (#298).
 * Returns `undefined` when `filePath` is unsupported or `oversize`.
 */
export async function extractDeclarationsInSource(
  filePath: string,
  source: string | Uint8Array
): Promise<ExtractedDeclarationFactV1[] | undefined> {
  const facts = await extractFactsFromSource(filePath, source);
  if (!facts || facts.oversize) return undefined;
  return facts.declarations;
}

export function extractDeclarationsInSourceSync(
  filePath: string,
  source: string | Uint8Array
): ExtractedDeclarationFactV1[] | undefined {
  const facts = extractFactsFromSourceSync(filePath, source);
  if (!facts || facts.oversize) return undefined;
  return facts.declarations;
}
