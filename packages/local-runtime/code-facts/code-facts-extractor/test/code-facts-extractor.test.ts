import { describe, expect, test } from "bun:test";
import { ARCHCONTEXT_CODE_FACTS_EXTRACTION_VERSION } from "@archcontext/contracts";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ARCHCONTEXT_EXTRACTOR_ENGINE_ENV,
  ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV,
  CODE_FACTS_DECLARATION_KINDS,
  CODE_FACTS_LANGUAGES,
  CODE_FACTS_OCCURRENCE_KINDS,
  EXPECTED_NATIVE_KERNEL_ABI,
  EXTRACTION_VERSION,
  MAX_EXTRACTION_SOURCE_BYTES,
  PINNED_WASM_ARTIFACT_DIGESTS,
  activeCodeFactsExtractorEngine,
  evaluateNativeKernelAbi,
  extractDeclarationsInSource,
  extractFactsFromSource,
  inspectNativeKernelStatus,
  isNativeKernelAvailable,
  languageForPath,
  measureSourceBlob,
  nativeIndexBlobsToSqlite,
  oversizeSourceStamp,
  supportsPath
} from "../src/index";

describe("ADR-0059 Slice S2 web-tree-sitter multi-language extractor", () => {
  test("vocabularies, extension routing, and WASM integrity manifest are deterministic", () => {
    for (const vocab of [CODE_FACTS_LANGUAGES, CODE_FACTS_DECLARATION_KINDS, CODE_FACTS_OCCURRENCE_KINDS]) {
      expect([...vocab]).toEqual([...new Set(vocab)].sort());
    }
    expect(EXTRACTION_VERSION).toBe(5);
    // #676: the product version manifest reports the extraction version; bump both together.
    expect(EXTRACTION_VERSION).toBe(ARCHCONTEXT_CODE_FACTS_EXTRACTION_VERSION);
    expect(Object.keys(PINNED_WASM_ARTIFACT_DIGESTS).sort()).toEqual([
      "tree-sitter-go.wasm",
      "tree-sitter-javascript.wasm",
      "tree-sitter-python.wasm",
      "tree-sitter-rust.wasm",
      "tree-sitter-tsx.wasm",
      "tree-sitter-typescript.wasm",
      "tree-sitter.wasm"
    ]);

    expect(languageForPath("src/server.ts")).toBe("typescript");
    expect(languageForPath("src/ui/App.tsx")).toBe("tsx");
    expect(languageForPath("scripts/check.mjs")).toBe("javascript");
    expect(languageForPath("pkg/worker.py")).toBe("python");
    expect(languageForPath("cmd/main.go")).toBe("go");
    expect(languageForPath("crates/core/lib.rs")).toBe("rust");
    expect(languageForPath("README.md")).toBeUndefined();
    expect(supportsPath("src/index.cts")).toBe(true);
    expect(supportsPath("docs/spec.md")).toBe(false);
  });

  test("extracts TypeScript, TSX, and JavaScript declarations, imports, re-exports, and occurrences", async () => {
    const tsSource = [
      'import type { WorkspaceRef } from "@archcontext/contracts";',
      'import { helper as runHelper } from "./helper";',
      'import * as pathMod from "node:path";',
      'export { publicApi as aliasedApi } from "./public-api";',
      'export * from "./barrel";',
      "",
      "export interface ServiceOptions {",
      "  workspace: WorkspaceRef;",
      "}",
      "",
      "export class ControlService {",
      "  execute(opts: ServiceOptions): string {",
      '    const joined = pathMod.join("a", "b");',
      "    return runHelper(joined);",
      "  }",
      "}",
      "",
      "const buildArrow = (x: number): number => runHelper(String(x)).length;",
      "function internalOnly(): void {}",
      "export { buildArrow };"
    ].join("\n");

    const tsFacts = (await extractFactsFromSource("packages/core/service.ts", tsSource))!;
    expect(tsFacts.language).toBe("typescript");
    expect(tsFacts.parseErrors).toBe(0);
    expect(tsFacts.oversize).toBe(false);

    expect(
      tsFacts.declarations.map((d) => ({
        ord: d.declOrd,
        parent: d.parentDeclOrd,
        qname: d.qualifiedName,
        kind: d.kind,
        exported: d.isExported,
        lines: [d.startLine, d.endLine]
      }))
    ).toEqual([
      { ord: 0, parent: null, qname: "ServiceOptions", kind: "interface", exported: true, lines: [7, 9] },
      { ord: 1, parent: null, qname: "ControlService", kind: "class", exported: true, lines: [11, 16] },
      { ord: 2, parent: 1, qname: "ControlService.execute", kind: "method", exported: false, lines: [12, 15] },
      { ord: 3, parent: null, qname: "buildArrow", kind: "function", exported: true, lines: [18, 18] },
      { ord: 4, parent: null, qname: "internalOnly", kind: "function", exported: false, lines: [19, 19] }
    ]);

    expect(tsFacts.imports).toEqual([
      {
        impOrd: 0,
        specifier: "@archcontext/contracts",
        importedName: "WorkspaceRef",
        localName: "WorkspaceRef",
        isReexport: false,
        isNamespace: false,
        isTypeOnly: true,
        line: 1
      },
      {
        impOrd: 1,
        specifier: "./helper",
        importedName: "helper",
        localName: "runHelper",
        isReexport: false,
        isNamespace: false,
        isTypeOnly: false,
        line: 2
      },
      {
        impOrd: 2,
        specifier: "node:path",
        importedName: "*",
        localName: "pathMod",
        isReexport: false,
        isNamespace: true,
        isTypeOnly: false,
        line: 3
      },
      {
        impOrd: 3,
        specifier: "./public-api",
        importedName: "publicApi",
        localName: "aliasedApi",
        isReexport: true,
        isNamespace: false,
        isTypeOnly: false,
        line: 4
      },
      {
        impOrd: 4,
        specifier: "./barrel",
        importedName: "*",
        localName: null,
        isReexport: true,
        isNamespace: false,
        isTypeOnly: false,
        line: 5
      }
    ]);

    expect(
      tsFacts.occurrences.map((o) => `${o.enclosingDeclOrd}:${o.kind}:${o.receiverName ?? ""}.${o.calleeName}`)
    ).toEqual([
      "0:references:.WorkspaceRef",
      "2:references:.ServiceOptions",
      "2:calls:pathMod.join",
      "2:calls:.runHelper",
      "3:calls:.runHelper",
      "3:calls:.String"
    ]);

    const tsxFacts = (await extractFactsFromSource(
      "src/View.tsx",
      'import { Badge } from "./Badge";\nexport function Card() { return <Badge label={formatTitle("ok")} />; }\n'
    ))!;
    expect(tsxFacts.language).toBe("tsx");
    expect(tsxFacts.declarations.map((d) => d.qualifiedName)).toEqual(["Card"]);
    expect(tsxFacts.occurrences.some((o) => o.calleeName === "formatTitle" && o.kind === "calls")).toBe(true);
  });

  test("extracts Python declarations, __all__ export visibility, relative imports, and calls", async () => {
    const pySource = [
      '__all__ = ["PublicWorker", "MAX_RETRIES"]',
      "import os.path as osp",
      "from ..shared.auth import verify_token as check_token",
      "",
      "MAX_RETRIES = 3",
      "_INTERNAL_FLAG = True",
      "",
      "class PublicWorker:",
      "    def run(self, path: str) -> bool:",
      "        norm = osp.normpath(path)",
      "        return check_token(norm)",
      "",
      "def unlisted_helper() -> None:",
      "    pass"
    ].join("\n");

    const pyFacts = (await extractFactsFromSource("service/worker.py", pySource))!;
    expect(pyFacts.language).toBe("python");
    expect(pyFacts.parseErrors).toBe(0);
    expect(
      pyFacts.declarations.map((d) => [d.qualifiedName, d.kind, d.isExported, d.parentDeclOrd])
    ).toEqual([
      ["MAX_RETRIES", "constant", true, null],
      ["_INTERNAL_FLAG", "constant", false, null],
      ["PublicWorker", "class", true, null],
      ["PublicWorker.run", "method", true, 2],
      ["unlisted_helper", "function", false, null]
    ]);
    expect(pyFacts.imports.map((i) => [i.specifier, i.importedName, i.localName])).toEqual([
      ["os.path", "*", "osp"],
      ["..shared.auth", "verify_token", "check_token"]
    ]);
    expect(pyFacts.occurrences.map((o) => [o.enclosingDeclOrd, o.receiverName, o.calleeName])).toEqual([
      [3, "osp", "normpath"],
      [3, null, "check_token"]
    ]);
  });

  test("extracts Go structs, interfaces, pointer-receiver methods, imports, and calls", async () => {
    const goSource = [
      "package engine",
      "",
      "import (",
      '\t"fmt"',
      '\tstore "example.com/arch/internal/store"',
      ")",
      "",
      "const DefaultLimit = 64",
      "",
      "type Engine struct {",
      "\tdb store.Handle",
      "}",
      "",
      "func (e *Engine) Run(input string) string {",
      "\tstore.Sync(e.db)",
      '\treturn fmt.Sprintf("%s", input)',
      "}",
      "",
      "func helper() {}"
    ].join("\n");

    const goFacts = (await extractFactsFromSource("internal/engine/engine.go", goSource))!;
    expect(goFacts.language).toBe("go");
    expect(goFacts.parseErrors).toBe(0);
    expect(goFacts.declarations.map((d) => [d.qualifiedName, d.kind, d.isExported])).toEqual([
      ["DefaultLimit", "constant", true],
      ["Engine", "struct", true],
      ["Engine.Run", "method", true],
      ["helper", "function", false]
    ]);
    expect(goFacts.imports.map((i) => [i.specifier, i.localName])).toEqual([
      ["fmt", "fmt"],
      ["example.com/arch/internal/store", "store"]
    ]);
    expect(goFacts.occurrences.map((o) => `${o.kind}:${o.receiverName ?? ""}.${o.calleeName}`)).toEqual([
      "references:store.Handle",
      "calls:store.Sync",
      "calls:fmt.Sprintf"
    ]);
  });

  test("extracts Rust structs, traits, impl methods, nested use trees, mod edges, and calls", async () => {
    const rsSource = [
      "pub use crate::contracts::{NodeId, EdgeKind as RelationKind};",
      "mod scanner;",
      "",
      "pub struct GraphIndex {",
      "    count: usize,",
      "}",
      "",
      "impl GraphIndex {",
      "    pub fn build(seed: NodeId) -> Self {",
      "        scanner::scan_all(seed);",
      "        Self { count: 1 }",
      "    }",
      "",
      "    fn reset(&mut self) {}",
      "}"
    ].join("\n");

    const rsFacts = (await extractFactsFromSource("crates/index/src/lib.rs", rsSource))!;
    expect(rsFacts.language).toBe("rust");
    expect(rsFacts.parseErrors).toBe(0);
    expect(rsFacts.declarations.map((d) => [d.qualifiedName, d.kind, d.isExported, d.parentDeclOrd])).toEqual([
      ["scanner", "module", false, null],
      ["GraphIndex", "struct", true, null],
      ["GraphIndex", "impl", false, null],
      ["GraphIndex::build", "method", true, 2],
      ["GraphIndex::reset", "method", false, 2]
    ]);
    expect(rsFacts.imports.map((i) => [i.specifier, i.importedName, i.localName, i.isReexport])).toEqual([
      ["crate::contracts", "NodeId", "NodeId", true],
      ["crate::contracts", "EdgeKind", "RelationKind", true],
      ["mod::scanner", "*", "scanner", false]
    ]);
    expect(rsFacts.occurrences.some((o) => o.receiverName === "scanner" && o.calleeName === "scan_all" && o.kind === "calls")).toBe(true);
  });

  test("enforces 1 MiB oversize stamp, rejects invalid UTF-8, counts syntax errors, and matches Node 22 byte-for-byte", async () => {
    expect(await extractFactsFromSource("docs/README.md", "# ignored")).toBeUndefined();

    const bigText = `export const x = "${"a".repeat(MAX_EXTRACTION_SOURCE_BYTES + 32)}";\n`;
    const oversize = (await extractFactsFromSource("src/huge.ts", bigText))!;
    expect(oversize.oversize).toBe(true);
    expect(oversize.declarations).toEqual([]);
    expect(oversize.blobSha256).toBe(measureSourceBlob(bigText).blobSha256);
    expect(oversizeSourceStamp(oversize.byteLength)).toBe(`oversize:${oversize.byteLength}`);
    expect(await extractDeclarationsInSource("src/huge.ts", bigText)).toBeUndefined();

    // Invalid UTF-8 byte sequence fails closed.
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    await expect(extractFactsFromSource("src/broken.ts", invalidUtf8)).rejects.toThrow();

    // Syntax errors increment `parseErrors` without throwing.
    const broken = (await extractFactsFromSource("src/syntax-err.ts", "export function broken( { return 1;"))!;
    expect(broken.parseErrors).toBeGreaterThan(0);

    // Cross-runtime determinism: run under Node 22 and compare JSON output with Bun 1.5.0.
    const sampleTs = 'import { a } from "./a";\nexport function run(): number { return a(); }\n';
    const bunResult = await extractFactsFromSource("src/run.ts", sampleTs);
    // Bundle to a file next to the package (so the external WASM runtime resolves) instead of inlining
    // the bundle into `node -e`: inlined, the bundle overflows the Windows command-line length limit.
    const parityBundle = join(import.meta.dir, "../.node-parity-bundle.mjs");
    try {
      execFileSync(
        "bun",
        [
          "build",
          join(import.meta.dir, "../src/index.ts"),
          "--target=node",
          "--format=esm",
          "--outfile",
          parityBundle,
          "--external=@vscode/tree-sitter-wasm/wasm/tree-sitter.js"
        ],
        { stdio: "pipe" }
      );
      const nodeJson = execFileSync(
        "node",
        [
          "--no-warnings",
          "--input-type=module",
          "-e",
          `
            const { extractFactsFromSource } = await import(${JSON.stringify(pathToFileURL(parityBundle).href)});
            const result = await extractFactsFromSource("src/run.ts", ${JSON.stringify(sampleTs)});
            process.stdout.write(JSON.stringify(result));
          `
        ],
        { encoding: "utf8" }
      );
      expect(nodeJson).toBe(JSON.stringify(bunResult));
    } finally {
      rmSync(parityBundle, { force: true });
    }
    expect(bunResult?.declarations[0]?.qualifiedName).toBe("run");
  });

  test("extracts nested arrow functions, object/class arrow methods, interface method signatures, and static receiver types", async () => {
    const source = [
      'import { ModelReader } from "./model-reader";',
      'import type { ReviewerRunner } from "./runner-port";',
      "",
      "export interface PortApi {",
      "  settleCompanion(id: string): void;",
      "}",
      "",
      "const defaults = { local: () => 1 };",
      "export type ReviewEffects = ReviewerRunner & Partial<typeof defaults>;",
      "",
      "export function startLoop(fallback?: () => void) {",
      "  const setTimer = fallback ?? (() => {});",
      "  const gap = () => 10;",
      "  const cycle = () => {",
      "    const current = () => true;",
      "    const work = (async () => {})().then(() => gap());",
      "    return current() ? work : setTimer();",
      "  };",
      "  return cycle;",
      "}",
      "",
      "export const runner = {",
      "  send: (id: string) => id.trim(),",
      "  settle: () => 1",
      "};",
      "",
      "export class Handler {",
      "  onEvent = (id: string) => id;",
      "}",
      "",
      "export function runTyped(effects: ReviewEffects) {",
      "  const reader = new ModelReader();",
      "  reader.list();",
      "  const client = { ...defaults, ...effects };",
      "  client.recoverCompanions();",
      "  const commitInbox = () => client.settleCompanion();",
      "  {",
      "    const reader = 42;",
      "    reader.toString();",
      "  }",
      "  return commitInbox();",
      "}"
    ].join("\n");

    const facts = (await extractFactsFromSource("src/sample.ts", source))!;
    expect(facts.parseErrors).toBe(0);
    const declSummary = facts.declarations.map((d) => [d.qualifiedName, d.kind, d.parentDeclOrd]);
    expect(declSummary).toContainEqual(["PortApi.settleCompanion", "method", 0]);
    expect(declSummary).toContainEqual(["startLoop.gap", "function", expect.any(Number)]);
    expect(declSummary).toContainEqual(["startLoop.cycle", "function", expect.any(Number)]);
    expect(declSummary).toContainEqual(["startLoop.cycle.current", "function", expect.any(Number)]);
    expect(facts.declarations.some((d) => d.name === "setTimer" || d.name === "work")).toBe(false);
    expect(declSummary).toContainEqual(["runner.send", "method", expect.any(Number)]);
    expect(declSummary).toContainEqual(["runner.settle", "method", expect.any(Number)]);
    expect(declSummary).toContainEqual(["Handler.onEvent", "method", expect.any(Number)]);
    expect(declSummary).toContainEqual(["runTyped.commitInbox", "function", expect.any(Number)]);

    const callEdges = facts.occurrences
      .filter((o) => o.kind === "calls")
      .map((o) => `${facts.declarations[o.enclosingDeclOrd!]?.qualifiedName ?? ""}:${o.receiverName ?? ""}.${o.calleeName}`);
    expect(callEdges).toContain("runTyped:ModelReader.list");
    expect(callEdges).toContain("runTyped:ReviewerRunner.recoverCompanions");
    expect(callEdges).toContain("runTyped.commitInbox:ReviewerRunner.settleCompanion");
    // Shadowed inner `const reader = 42` must not inherit outer `ModelReader` receiver type.
    expect(callEdges).toContain("runTyped:reader.toString");
    expect(callEdges).not.toContain("runTyped:ModelReader.toString");
  });

  test("bundled ESM extractor executes identically under Node 22 without Bun", async () => {
    const samplePy = "from .core import start\nclass App:\n    def boot(self):\n        return start()\n";
    const sampleRs = "pub fn entry() { crate::boot::run(); }\n";
    const bunPy = await extractFactsFromSource("app/main.py", samplePy);
    const bunRs = await extractFactsFromSource("src/lib.rs", sampleRs);

    const outBundle = join(import.meta.dir, "../.node-smoke-bundle.mjs");
    try {
      execFileSync(
        "bun",
        [
          "build",
          join(import.meta.dir, "../src/index.ts"),
          "--target=node",
          "--format=esm",
          "--outfile",
          outBundle,
          "--external=@vscode/tree-sitter-wasm/wasm/tree-sitter.js"
        ],
        { stdio: "pipe" }
      );
      const nodeParsed = JSON.parse(
        execFileSync(
          "node",
          [
            "--no-warnings",
            "--input-type=module",
            "-e",
            `
              import { extractFactsFromSource } from ${JSON.stringify(`file://${outBundle}`)};
              const py = await extractFactsFromSource("app/main.py", ${JSON.stringify(samplePy)});
              const rs = await extractFactsFromSource("src/lib.rs", ${JSON.stringify(sampleRs)});
              console.log(JSON.stringify({ py, rs }));
            `
          ],
          { encoding: "utf8" }
        )
      );
      expect(nodeParsed.py).toEqual(bunPy);
      expect(nodeParsed.rs).toEqual(bunRs);
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(outBundle, { force: true });
    }
  });

  test("native Rust kernel matches WASM byte-for-byte across all 6 languages and UTF-16 coordinates", async () => {
    const prevEngine = process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV];
    try {
      delete process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV];
      if (!isNativeKernelAvailable()) return;
      expect(activeCodeFactsExtractorEngine()).toBe("native-rust");

      const samples: readonly [string, string][] = [
        ["src/app.ts", "import { foo as bar } from './dep';\n// 中文注释 with emoji 🚀\nexport function run(x: Foo): void { bar(x); }\n"],
        ["src/view.tsx", "export const View = () => <div onClick={handleClick} />;\n"],
        ["src/mod.js", "const lib = require('./lib');\nexport function go() { return lib.start(); }\n"],
        ["pkg/main.py", "__all__ = ['serve']\nfrom .core import run\ndef serve():\n    return run()\n"],
        ["pkg/svc.go", "package svc\nimport \"example.com/app/core\"\ntype Svc struct{}\nfunc (s *Svc) Run() { core.Start() }\n"],
        ["src/lib.rs", "pub mod child;\nuse crate::core::{run, Helper as H};\npub struct App;\nimpl App { pub fn start(&self) { run(); } }\n"]
      ];

      for (const [path, source] of samples) {
        process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
        const nativeFacts = await extractFactsFromSource(path, source);
        process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "wasm";
        const wasmFacts = await extractFactsFromSource(path, source);
        expect(JSON.stringify(nativeFacts)).toBe(JSON.stringify(wasmFacts));
      }

      process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
      await expect(extractFactsFromSource("bad.ts", new Uint8Array([0xff, 0xfe]))).rejects.toThrow(TypeError);

      // BOM parity: Uint8Array strips leading UTF-8 BOM while preserving raw byteLength; string preserves U+FEFF.
      const bomString = "\uFEFFexport function greet(x: string): string { return x; }\n";
      const bomBytes = Buffer.from(bomString, "utf8");
      for (const input of [bomBytes, bomString] as const) {
        process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
        const nativeBom = await extractFactsFromSource("src/bom.ts", input);
        process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "wasm";
        const wasmBom = await extractFactsFromSource("src/bom.ts", input);
        expect(JSON.stringify(nativeBom)).toBe(JSON.stringify(wasmBom));
      }

      // Canonical identity verification in native batch indexing must fail closed on digest/oversize mismatch.
      const { mkdtempSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const scratch = mkdtempSync(join(tmpdir(), "archctx-native-id-check-"));
      try {
        process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
        const bogusDb = join(scratch, "nonexistent.sqlite");
        expect(() =>
          nativeIndexBlobsToSqlite({
            databasePath: bogusDb,
            nowMs: Date.now(),
            items: [
              {
                language: "typescript",
                blobSha256: "0".repeat(64),
                byteLength: bomBytes.byteLength,
                oversize: false,
                bytesBase64: bomBytes.toString("base64")
              }
            ]
          })
        ).toThrow(/blob identity mismatch/);
        expect(() =>
          nativeIndexBlobsToSqlite({
            databasePath: bogusDb,
            nowMs: Date.now(),
            items: [
              {
                language: "typescript",
                blobSha256: "0".repeat(64),
                byteLength: 10,
                oversize: true
              }
            ]
          })
        ).toThrow(/oversize blob identity mismatch/);
        expect(() =>
          nativeIndexBlobsToSqlite({
            databasePath: bogusDb,
            nowMs: Date.now(),
            items: [
              {
                language: "typescript",
                blobSha256: "0".repeat(64),
                byteLength: MAX_EXTRACTION_SOURCE_BYTES + 128,
                oversize: true
              }
            ]
          })
        ).toThrow(/oversize blob stamp mismatch/);

        // Older v1 ABI binaries must be refused with abi-mismatch instead of silently loaded.
        expect(EXPECTED_NATIVE_KERNEL_ABI).toBe("archctx-kernel-v2");
        expect(evaluateNativeKernelAbi("archctx-kernel-v2", "/tmp/lib.dylib")).toEqual({ compatible: true });
        const staleAbi = evaluateNativeKernelAbi("archctx-kernel-v1", "/tmp/old.dylib");
        expect(staleAbi.compatible).toBe(false);
        if (!staleAbi.compatible) {
          expect(staleAbi.status).toBe("abi-mismatch");
          expect(staleAbi.error).toContain("expected archctx-kernel-v2, got archctx-kernel-v1");
        }

        // Broken explicit native kernel artifact must report load-failed and fail closed in native mode.
        const corruptLib = join(scratch, "corrupt.dylib");
        writeFileSync(corruptLib, Buffer.from("not-a-valid-binary"));
        const prevPath = process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV];
        try {
          process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV] = corruptLib;
          process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "auto";
          const status = inspectNativeKernelStatus();
          expect(status.engine).toBe("wasm");
          expect(status.source).toBe("env");
          expect(status.status).toBe("load-failed");
          expect(status.error).toBeTruthy();

          process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
          expect(() => activeCodeFactsExtractorEngine()).toThrow(/native kernel failed/);
        } finally {
          if (prevPath === undefined) delete process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV];
          else process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV] = prevPath;
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    } finally {
      if (prevEngine === undefined) delete process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV];
      else process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = prevEngine;
    }
  });
});
