import { StringEnum } from "./schema-kit";

/**
 * Closed, alphabetically sorted vocabularies and content-addressed L1 blob DTOs for the built-in
 * code facts engine (ADR-0059 Slice S1).
 */
export const CODE_FACTS_PROVIDERS = ["builtin", "codegraph"] as const;
export type CodeFactsProviderIdV1 = typeof CODE_FACTS_PROVIDERS[number];
export const CodeFactsProviderSchema = StringEnum(CODE_FACTS_PROVIDERS);

export const CODE_FACTS_LANGUAGES = [
  "go",
  "javascript",
  "python",
  "rust",
  "tsx",
  "typescript"
] as const;
export type CodeFactsLanguageV1 = typeof CODE_FACTS_LANGUAGES[number];
export const CodeFactsLanguageSchema = StringEnum(CODE_FACTS_LANGUAGES);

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
export const CodeFactsDeclarationKindSchema = StringEnum(CODE_FACTS_DECLARATION_KINDS);

export const CODE_FACTS_OCCURRENCE_KINDS = ["calls", "references"] as const;
export type CodeFactsOccurrenceKindV1 = typeof CODE_FACTS_OCCURRENCE_KINDS[number];
export const CodeFactsOccurrenceKindSchema = StringEnum(CODE_FACTS_OCCURRENCE_KINDS);

export interface GitOidMappingV1 {
  gitOid: string;
  blobSha256: string;
  byteLength: number;
  utf8Valid: boolean;
}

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
