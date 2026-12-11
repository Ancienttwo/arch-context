import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CODE_FACTS_LANGUAGES, type CodeFactsLanguageV1 } from "./types";

export interface SyntaxPoint {
  readonly row: number;
  readonly column: number;
}

export interface SyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startPosition: SyntaxPoint;
  readonly endPosition: SyntaxPoint;
  readonly isNamed: boolean;
  readonly hasError: boolean;
  readonly isMissing: boolean;
  readonly parent: SyntaxNode | null;
  readonly children: readonly SyntaxNode[];
  readonly namedChildren: readonly SyntaxNode[];
  childForFieldName(fieldName: string): SyntaxNode | null;
  childrenForFieldName(fieldName: string): readonly SyntaxNode[];
}

interface SyntaxTree {
  readonly rootNode: SyntaxNode;
  delete(): void;
}

interface WasmParserInstance {
  setLanguage(language: unknown): void;
  parse(source: string): SyntaxTree | null;
  reset?(): void;
  delete(): void;
}

interface WasmTreeSitterModule {
  Parser: {
    init(moduleOptions?: { locateFile?(scriptName: string): string }): Promise<void>;
    new (): WasmParserInstance;
  };
  Language: {
    load(wasmBytesOrPath: Uint8Array | string): Promise<unknown>;
  };
}

/**
 * Pinned SHA-256 digests of `@vscode/tree-sitter-wasm@0.3.1` runtime and grammar artifacts
 * (ADR-0059 §4.1). Any unexpected binary change fails closed before `WebAssembly.compile`.
 */
export const PINNED_WASM_ARTIFACT_DIGESTS: Readonly<Record<string, string>> = Object.freeze({
  "tree-sitter.wasm": "sha256:3a31af706ffdf4a7116b064cdd4988df6791823298615009fc5b6bccbd42909b",
  "tree-sitter-typescript.wasm": "sha256:778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d",
  "tree-sitter-tsx.wasm": "sha256:79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8",
  "tree-sitter-javascript.wasm": "sha256:5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240",
  "tree-sitter-python.wasm": "sha256:16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47",
  "tree-sitter-go.wasm": "sha256:9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7",
  "tree-sitter-rust.wasm": "sha256:0dac14947cb04d94466e3df659f80a4e264c216a60b3eda175eae4cf12ed7a8d"
});

const LANGUAGE_TO_WASM_FILE: Readonly<Record<CodeFactsLanguageV1, string>> = Object.freeze({
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  go: "tree-sitter-go.wasm",
  rust: "tree-sitter-rust.wasm"
});

const requireFromHere = createRequire(import.meta.url);

let runtimePromise: Promise<{ module: WasmTreeSitterModule; wasmDir: string }> | undefined;
let resolvedModule: WasmTreeSitterModule | undefined;
let sharedParser: WasmParserInstance | undefined;
let sharedParserLanguage: CodeFactsLanguageV1 | undefined;
let sharedParserBusy = false;
const languageCache = new Map<CodeFactsLanguageV1, Promise<unknown>>();
const resolvedGrammars = new Map<CodeFactsLanguageV1, unknown>();

export class TreeSitterWasmIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TreeSitterWasmIntegrityError";
  }
}

function verifyAndReadArtifact(wasmDir: string, filename: string): Buffer {
  const expected = PINNED_WASM_ARTIFACT_DIGESTS[filename];
  if (!expected) {
    throw new TreeSitterWasmIntegrityError(`Unpinned WASM artifact requested: ${filename}`);
  }
  const bytes = readFileSync(join(wasmDir, filename));
  const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (actual !== expected) {
    throw new TreeSitterWasmIntegrityError(
      `WASM integrity mismatch for ${filename}: expected ${expected}, got ${actual}`
    );
  }
  return bytes;
}

async function ensureRuntime(): Promise<{ module: WasmTreeSitterModule; wasmDir: string }> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const entryPath = requireFromHere.resolve("@vscode/tree-sitter-wasm/wasm/tree-sitter.js");
      const wasmDir = dirname(entryPath);
      verifyAndReadArtifact(wasmDir, "tree-sitter.wasm");
      const mod = requireFromHere(entryPath) as WasmTreeSitterModule;
      await mod.Parser.init({
        locateFile: (scriptName: string) => join(wasmDir, scriptName)
      });
      resolvedModule = mod;
      return { module: mod, wasmDir };
    })().catch((error) => {
      runtimePromise = undefined;
      resolvedModule = undefined;
      throw error;
    });
  }
  return runtimePromise;
}

async function loadGrammar(language: CodeFactsLanguageV1): Promise<unknown> {
  let cached = languageCache.get(language);
  if (!cached) {
    cached = (async () => {
      const { module, wasmDir } = await ensureRuntime();
      const filename = LANGUAGE_TO_WASM_FILE[language];
      const wasmBytes = verifyAndReadArtifact(wasmDir, filename);
      const grammar = await module.Language.load(wasmBytes);
      resolvedGrammars.set(language, grammar);
      return grammar;
    })().catch((error) => {
      languageCache.delete(language);
      resolvedGrammars.delete(language);
      throw error;
    });
    languageCache.set(language, cached);
  }
  return cached;
}

/**
 * Preloads and SHA-256 verifies the `web-tree-sitter` runtime and requested language grammars so
 * subsequent `withParsedSyntaxTreeSync` / `extractBlobFactsForLanguageSync` calls execute
 * synchronously with zero async overhead.
 */
export async function preloadCodeFactsGrammars(
  languages: readonly CodeFactsLanguageV1[] = CODE_FACTS_LANGUAGES
): Promise<void> {
  await ensureRuntime();
  await Promise.all(languages.map((language) => loadGrammar(language)));
}

export function isCodeFactsGrammarLoaded(language: CodeFactsLanguageV1): boolean {
  return resolvedModule !== undefined && resolvedGrammars.has(language);
}

/**
 * Parses `sourceText` under the pinned WASM grammar for `language`, invokes `visit(rootNode)`, and
 * deterministically frees both the WASM `Tree` and `Parser` handles in `finally`.
 */
export async function withParsedSyntaxTree<T>(
  language: CodeFactsLanguageV1,
  sourceText: string,
  visit: (root: SyntaxNode) => T
): Promise<T> {
  const [{ module }, grammar] = await Promise.all([ensureRuntime(), loadGrammar(language)]);
  return runParserVisit(module, grammar, language, sourceText, visit);
}

/**
 * Synchronous counterpart to `withParsedSyntaxTree` once `preloadCodeFactsGrammars` (or an earlier
 * parse of `language`) has completed in the current process.
 */
export function withParsedSyntaxTreeSync<T>(
  language: CodeFactsLanguageV1,
  sourceText: string,
  visit: (root: SyntaxNode) => T
): T {
  const module = resolvedModule;
  const grammar = resolvedGrammars.get(language);
  if (!module || !grammar) {
    throw new Error(`Tree-sitter WASM grammar for ${language} is not preloaded; call preloadCodeFactsGrammars() first.`);
  }
  return runParserVisit(module, grammar, language, sourceText, visit);
}

function runParserVisit<T>(
  module: WasmTreeSitterModule,
  grammar: unknown,
  language: CodeFactsLanguageV1,
  sourceText: string,
  visit: (root: SyntaxNode) => T
): T {
  const usingShared = !sharedParserBusy;
  const parser = usingShared ? (sharedParser ??= new module.Parser()) : new module.Parser();
  if (usingShared) sharedParserBusy = true;
  let tree: SyntaxTree | null = null;
  try {
    if (!usingShared || sharedParserLanguage !== language) {
      parser.setLanguage(grammar);
      if (usingShared) sharedParserLanguage = language;
    }
    tree = parser.parse(sourceText);
    if (!tree) throw new Error(`Tree-sitter failed to return a syntax tree for ${language}`);
    return visit(tree.rootNode);
  } finally {
    tree?.delete();
    if (usingShared) {
      try { parser.reset?.(); } catch {
        try { parser.delete(); } catch {}
        sharedParser = undefined;
        sharedParserLanguage = undefined;
      }
      sharedParserBusy = false;
    } else {
      parser.delete();
    }
  }
}

export function countSyntaxErrors(root: SyntaxNode): number {
  if (!root.hasError) return 0;
  let errors = 0;
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === "ERROR" || current.isMissing) {
      errors += 1;
      continue;
    }
    if (current.hasError) {
      for (let i = current.children.length - 1; i >= 0; i -= 1) {
        stack.push(current.children[i]!);
      }
    }
  }
  return Math.max(1, errors);
}
