import type {
  CodeFactsDeclarationKindV1,
  CodeFactsLanguageV1,
  CodeFactsOccurrenceKindV1,
  ExtractedBlobFactsV1,
  ExtractedDeclarationFactV1,
  ExtractedImportFactV1,
  ExtractedOccurrenceFactV1
} from "@archcontext/contracts";

export type {
  CodeFactsDeclarationKindV1,
  CodeFactsLanguageV1,
  CodeFactsOccurrenceKindV1,
  ExtractedBlobFactsV1,
  ExtractedDeclarationFactV1,
  ExtractedImportFactV1,
  ExtractedOccurrenceFactV1
};

export const CODE_FACTS_LANGUAGES = [
  "go",
  "javascript",
  "python",
  "rust",
  "tsx",
  "typescript"
] as const satisfies readonly CodeFactsLanguageV1[];

export const CODE_FACTS_DECLARATION_KINDS = [
  "class",
  "constant",
  "enum",
  "function",
  "impl",
  "interface",
  "method",
  "module",
  "namespace",
  "struct",
  "trait",
  "type_alias",
  "variable"
] as const satisfies readonly CodeFactsDeclarationKindV1[];

export const CODE_FACTS_OCCURRENCE_KINDS = [
  "calls",
  "references"
] as const satisfies readonly CodeFactsOccurrenceKindV1[];

export const EXTRACTION_VERSION = 4 as const;

/** ADR-0059 §3.1: blobs larger than 1 MiB receive an `oversize` stamp without parsing. */
export const MAX_EXTRACTION_SOURCE_BYTES = 1024 * 1024;

export interface SourceHashMeasurementV1 {
  readonly byteLength: number;
  readonly lineCount: number;
  readonly oversize: boolean;
  readonly blobSha256: string;
  readonly utf8Text: string | null;
}
