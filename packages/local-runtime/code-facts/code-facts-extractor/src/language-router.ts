import { createHash } from "node:crypto";
import { extname } from "node:path";
import {
  MAX_EXTRACTION_SOURCE_BYTES,
  type CodeFactsLanguageV1,
  type SourceHashMeasurementV1
} from "./types";

const EXTENSION_TO_LANGUAGE: Readonly<Record<string, CodeFactsLanguageV1>> = Object.freeze({
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust"
});

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** Resolves a repository-relative or file path to its canonical Tree-sitter grammar family. */
export function languageForPath(filePath: string): CodeFactsLanguageV1 | undefined {
  const normalized = filePath.replaceAll("\\", "/").toLowerCase();
  const ext = extname(normalized);
  return Object.prototype.hasOwnProperty.call(EXTENSION_TO_LANGUAGE, ext)
    ? EXTENSION_TO_LANGUAGE[ext]
    : undefined;
}

export function supportsPath(filePath: string): boolean {
  return languageForPath(filePath) !== undefined;
}

export function oversizeSourceStamp(byteLength: number): string {
  return `oversize:${byteLength}`;
}

export function countSourceLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

/**
 * Computes the deterministic ADR-0059 content hash and bounded UTF-8 source measurement.
 * - Sources `> 1 MiB` receive `sha256("oversize:<byteLength>")` with `oversize: true` and are not parsed.
 * - Invalid UTF-8 bytes throw a `TypeError` (fail-closed, never replacement-decoded).
 */
export function measureSourceBlob(input: string | Uint8Array): SourceHashMeasurementV1 {
  if (typeof input === "string") {
    const bytes = Buffer.from(input, "utf8");
    if (bytes.byteLength > MAX_EXTRACTION_SOURCE_BYTES) {
      return {
        blobSha256: sha256Hex(oversizeSourceStamp(bytes.byteLength)),
        byteLength: bytes.byteLength,
        lineCount: countSourceLines(input),
        oversize: true,
        utf8Text: null
      };
    }
    return {
      blobSha256: sha256Hex(input),
      byteLength: bytes.byteLength,
      lineCount: countSourceLines(input),
      oversize: false,
      utf8Text: input
    };
  }

  if (input.byteLength > MAX_EXTRACTION_SOURCE_BYTES) {
    return {
      blobSha256: sha256Hex(oversizeSourceStamp(input.byteLength)),
      byteLength: input.byteLength,
      lineCount: countNewlineBytes(input),
      oversize: true,
      utf8Text: null
    };
  }

  const utf8Text = strictUtf8Decoder.decode(input);
  return {
    blobSha256: sha256Hex(utf8Text),
    byteLength: input.byteLength,
    lineCount: countSourceLines(utf8Text),
    oversize: false,
    utf8Text
  };
}

function countNewlineBytes(bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  let lines = 1;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 10) lines += 1;
  }
  return lines;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
