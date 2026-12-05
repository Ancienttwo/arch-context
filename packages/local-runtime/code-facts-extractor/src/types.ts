/**
 * Structural L1 blob fact DTOs for the built-in `web-tree-sitter` extractor (ADR-0059 Slice S2).
 * Field-for-field aligned with `@archcontext/contracts` Slice S1 so S1 and S2 develop in parallel
 * with zero merge conflicts and seamless composition in Slice S3.
 */
export const EXTRACTION_VERSION = 1 as const;
export const MAX_EXTRACTION_SOURCE_BYTES = 1_048_576 as const;

export const CODE_FACTS_LANGUAGES = [
  "go",
  "javascript",
  "python",
  "rust",
  "tsx",
  "typescript"
] as const;
export type CodeFactsLanguageV1 = typeof CODE_FACTS_LANGUAGES[number];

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
] as const;
export type CodeFactsDeclarationKindV1 = typeof CODE_FACTS_DECLARATION_KINDS[number];

export const CODE_FACTS_OCCURRENCE_KINDS = ["calls", "references"] as const;
export type CodeFactsOccurrenceKindV1 = typeof CODE_FACTS_OCCURRENCE_KINDS[number];

export interface ExtractedDeclarationFactV1 {
  declOrd: number;
  parentDeclOrd: number | null;
  name: string;
  qualifiedName: string;
  kind: CodeFactsDeclarationKindV1;
  startLine: number;
  endLine: number;
  startCol: number;
  endCol: number;
  isExported: boolean;
}

export interface ExtractedImportFactV1 {
  impOrd: number;
  specifier: string;
  importedName: string | null;
  localName: string | null;
  isReexport: boolean;
  isNamespace: boolean;
  isTypeOnly: boolean;
  line: number;
}

export interface ExtractedOccurrenceFactV1 {
  occOrd: number;
  enclosingDeclOrd: number | null;
  calleeName: string;
  receiverName: string | null;
  kind: CodeFactsOccurrenceKindV1;
  line: number;
  col: number;
}

export interface ExtractedBlobFactsV1 {
  blobSha256: string;
  language: CodeFactsLanguageV1;
  extractorVersion: number;
  byteLength: number;
  lineCount: number;
  oversize: boolean;
  parseErrors: number;
  declarations: ExtractedDeclarationFactV1[];
  imports: ExtractedImportFactV1[];
  occurrences: ExtractedOccurrenceFactV1[];
}

export interface SourceHashMeasurementV1 {
  blobSha256: string;
  byteLength: number;
  lineCount: number;
  oversize: boolean;
  utf8Text: string | null;
}
