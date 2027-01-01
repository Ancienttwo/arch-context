import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CodeFactsLanguageV1,
  ExtractedBlobFactsV1
} from "./types";

export const EXPECTED_NATIVE_KERNEL_ABI = "archctx-kernel-v1";
export const ARCHCONTEXT_EXTRACTOR_ENGINE_ENV = "ARCHCONTEXT_EXTRACTOR_ENGINE";
export const ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV = "ARCHCONTEXT_NATIVE_KERNEL_PATH";

export interface NativeIndexBlobItem {
  readonly language: CodeFactsLanguageV1;
  readonly blobSha256: string;
  readonly byteLength: number;
  readonly oversize: boolean;
  readonly diskPath?: string;
  readonly bytesBase64?: string;
}

export interface NativeIndexBlobsRequest {
  readonly databasePath: string;
  readonly nowMs: number;
  readonly items: readonly NativeIndexBlobItem[];
}

export interface NativeIndexBlobsResult {
  readonly inserted: number;
  readonly touched: number;
}

export interface NativeManifestEntryInput {
  readonly path: string;
  readonly blobSha256: string;
  readonly language: CodeFactsLanguageV1;
}

export interface NativeModuleIndexInput {
  readonly visiblePaths: readonly string[];
  readonly workspacePackages: readonly {
    readonly name: string;
    readonly root: string;
    readonly exports: Readonly<Record<string, string>>;
  }[];
  readonly goModules: readonly { readonly modulePath: string; readonly rootDir: string }[];
  readonly rustCrateRoots: readonly { readonly crateDir: string; readonly entryPath: string }[];
  readonly goFilesByDir: Readonly<Record<string, readonly string[]>>;
}

export interface NativeStructuralFactsRequest {
  readonly op: "structural_facts";
  readonly databasePath: string;
  readonly entries: readonly NativeManifestEntryInput[];
  readonly moduleIndex: NativeModuleIndexInput;
  readonly trackedPaths: readonly string[];
  readonly callEdgeLimit: number;
  readonly runtimeBuiltinCallNames: readonly string[];
}

export interface NativeStructuralFactsResult {
  readonly complete: boolean;
  readonly callEdges: readonly {
    readonly fromPath: string;
    readonly toPath: string;
    readonly fromSymbol: string;
    readonly toSymbol: string;
    readonly kind: "calls" | "references";
  }[];
  readonly callEdgeCount: number;
  readonly callEdgeLimit: number;
  readonly callEdgeLimitExceeded: boolean;
  readonly fileStructures: readonly {
    readonly path: string;
    readonly lineCount: number;
    readonly topLevelSymbols: readonly {
      readonly name: string;
      readonly qualifiedName: string;
      readonly kind: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly isExported: boolean;
    }[];
    readonly intraFileEdges: readonly { readonly from: string; readonly to: string }[];
  }[];
  readonly indexedFiles: readonly {
    readonly path: string;
    readonly contentHash: string;
    readonly nodeCount: number;
    readonly errors: number;
  }[];
}

export interface NativeSelectorQueryInput {
  readonly nodeId: string;
  readonly entrypointId: string;
  readonly sourcePath: string;
  readonly sourceSymbol: string;
  readonly sinkId: string;
  readonly sinkPath: string;
  readonly sinkSymbol: string;
}

export interface NativeSelectorEvidenceRequest {
  readonly op: "selector_evidence";
  readonly databasePath: string;
  readonly entries: readonly NativeManifestEntryInput[];
  readonly moduleIndex: NativeModuleIndexInput;
  readonly selectors: readonly NativeSelectorQueryInput[];
  readonly runtimeBuiltinCallNames: readonly string[];
}

export interface NativeSelectorEvidenceResult {
  readonly complete: boolean;
  readonly selectorEvidence: readonly {
    readonly nodeId: string;
    readonly entrypointId: string;
    readonly sourcePath: string;
    readonly sourceSymbol: string;
    readonly sinkId: string;
    readonly sinkPath: string;
    readonly sinkSymbol: string;
    readonly matched: boolean;
    readonly ambiguous: boolean;
    readonly truncated: boolean;
    readonly callSites: readonly { readonly path: string; readonly line?: number }[];
    readonly referenceSites?: readonly { readonly path: string; readonly line?: number }[];
  }[];
}

export interface NativeCalleesRequest {
  readonly op: "callees";
  readonly databasePath: string;
  readonly entries: readonly NativeManifestEntryInput[];
  readonly moduleIndex: NativeModuleIndexInput;
  readonly ids: readonly string[];
  readonly runtimeBuiltinCallNames: readonly string[];
}

export interface NativeCalleesResult {
  readonly callees: Readonly<Record<string, readonly {
    readonly id: string;
    readonly kind: string;
    readonly path: string;
    readonly name: string;
    readonly qualifiedName: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly containerKinds: readonly string[];
  }[]>>;
}
interface LoadedNativeKernel {
  readonly path: string;
  readonly decodeCString: (ptr: unknown) => string;
  readonly freeString: (ptr: unknown) => void;
  readonly extractBlob: (lang: string, bytes: Uint8Array, len: number) => unknown;
  readonly indexBlobsSqlite: (reqJson: string) => unknown;
  readonly queryL2: (reqJson: string) => unknown;
}

type KoffiModule = {
  load(path: string): {
    func(signature: string): (...args: unknown[]) => unknown;
  };
  decode(ptr: unknown, type: string, length?: number): unknown;
};

let cachedKoffi: KoffiModule | null | undefined;
function loadKoffi(): KoffiModule | null {
  if (cachedKoffi !== undefined) return cachedKoffi;
  try {
    const req = createRequire(import.meta.url);
    cachedKoffi = req("koffi") as KoffiModule;
    return cachedKoffi;
  } catch {
    cachedKoffi = null;
    return null;
  }
}

function nativeLibraryFilename(): string {
  if (process.platform === "darwin") return "libarchctx_kernel.dylib";
  if (process.platform === "win32") return "archctx_kernel.dll";
  return "libarchctx_kernel.so";
}

export function nativeKernelPlatformTag(): string {
  return `${process.platform}-${process.arch}`;
}

function candidateKernelPaths(): string[] {
  const candidates: string[] = [];
  const explicit = process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV]?.trim();
  if (explicit) candidates.push(resolve(explicit));
  const libName = nativeLibraryFilename();
  const platformTag = nativeKernelPlatformTag();
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 7; depth += 1) {
    // Packaged npm layout scopes each native binary to `<platform>-<arch>` so mismatched architectures never dlopen.
    candidates.push(resolve(dir, "native", platformTag, libName));
    // Source checkout cargo build layout.
    candidates.push(resolve(dir, "native/archctx-kernel/target/release", libName));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return candidates;
}

let cachedKernel: LoadedNativeKernel | null | undefined;
let cachedEnvKey: string | undefined;

function currentEnvKey(): string {
  return `${process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] ?? ""}|${process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV] ?? ""}`;
}

function loadNativeKernel(): LoadedNativeKernel | null {
  const envKey = currentEnvKey();
  if (cachedKernel !== undefined && cachedEnvKey === envKey) {
    return cachedKernel;
  }
  cachedEnvKey = envKey;

  const mode = (process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] ?? "auto").trim().toLowerCase();
  if (mode === "wasm") {
    cachedKernel = null;
    return null;
  }

  const koffi = loadKoffi();
  if (koffi) {
    for (const candidate of candidateKernelPaths()) {
      if (!existsSync(candidate)) continue;
      try {
        const lib = koffi.load(candidate);
        const versionFn = lib.func("const char *archctx_kernel_version()");
        const version = String(versionFn());
        if (version !== EXPECTED_NATIVE_KERNEL_ABI) {
          continue;
        }
        const loaded: LoadedNativeKernel = {
          path: candidate,
          decodeCString: (ptr) => koffi.decode(ptr, "char", -1) as string,
          freeString: lib.func("void archctx_kernel_free_string(void *ptr)"),
          extractBlob: lib.func("void *archctx_kernel_extract_blob(const char *lang, const uint8_t *src, size_t len)"),
          indexBlobsSqlite: lib.func("void *archctx_kernel_index_blobs_sqlite(const char *req_json)"),
          queryL2: lib.func("void *archctx_kernel_query_l2(const char *req_json)")
        };
        cachedKernel = loaded;
        return loaded;
      } catch {
        continue;
      }
    }
  }

  if (mode === "native") {
    throw new Error(
      `ARCHCONTEXT_EXTRACTOR_ENGINE=native was requested, but ${nativeLibraryFilename()} could not be loaded.`
    );
  }
  cachedKernel = null;
  return null;
}

function decodeKernelEnvelope<T>(kernel: LoadedNativeKernel, ptr: unknown): T {
  try {
    const raw = kernel.decodeCString(ptr);
    const envelope = JSON.parse(raw) as { ok: true; data: T } | { ok: false; error: string };
    if (!envelope.ok) {
      if (envelope.error === "invalid_utf8") {
        throw new TypeError("The encoded data was not valid for encoding utf-8");
      }
      throw new Error(`archctx native kernel error: ${envelope.error}`);
    }
    return envelope.data;
  } finally {
    kernel.freeString(ptr);
  }
}

export function isNativeKernelAvailable(): boolean {
  return loadNativeKernel() !== null;
}

export function activeCodeFactsExtractorEngine(): "native-rust" | "wasm" {
  return loadNativeKernel() !== null ? "native-rust" : "wasm";
}

export function nativeExtractBlobFacts(
  language: CodeFactsLanguageV1,
  source: string | Uint8Array
): ExtractedBlobFactsV1 | null {
  const kernel = loadNativeKernel();
  if (!kernel) return null;
  const bytes = typeof source === "string" ? Buffer.from(source, "utf8") : source;
  const ptr = kernel.extractBlob(language, bytes, bytes.byteLength);
  return decodeKernelEnvelope<ExtractedBlobFactsV1>(kernel, ptr);
}

export function nativeIndexBlobsToSqlite(
  request: NativeIndexBlobsRequest
): NativeIndexBlobsResult | null {
  const kernel = loadNativeKernel();
  if (!kernel) return null;
  const ptr = kernel.indexBlobsSqlite(JSON.stringify(request));
  return decodeKernelEnvelope<NativeIndexBlobsResult>(kernel, ptr);
}

export function nativeQueryStructuralFacts(
  request: NativeStructuralFactsRequest
): NativeStructuralFactsResult | null {
  const kernel = loadNativeKernel();
  if (!kernel) return null;
  const ptr = kernel.queryL2(JSON.stringify(request));
  return decodeKernelEnvelope<NativeStructuralFactsResult>(kernel, ptr);
}

export function nativeQuerySelectorEvidence(
  request: NativeSelectorEvidenceRequest
): NativeSelectorEvidenceResult | null {
  const kernel = loadNativeKernel();
  if (!kernel) return null;
  const ptr = kernel.queryL2(JSON.stringify(request));
  return decodeKernelEnvelope<NativeSelectorEvidenceResult>(kernel, ptr);
}

export function nativeQueryCallees(
  request: NativeCalleesRequest
): NativeCalleesResult | null {
  const kernel = loadNativeKernel();
  if (!kernel) return null;
  const ptr = kernel.queryL2(JSON.stringify(request));
  return decodeKernelEnvelope<NativeCalleesResult>(kernel, ptr);
}
