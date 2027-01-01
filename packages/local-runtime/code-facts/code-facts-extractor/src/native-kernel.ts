import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CodeFactsLanguageV1,
  ExtractedBlobFactsV1
} from "./types";

export const EXPECTED_NATIVE_KERNEL_ABI = "archctx-kernel-v2";

export function evaluateNativeKernelAbi(
  reportedVersion: string,
  candidatePath: string
): { readonly compatible: true } | { readonly compatible: false; readonly status: "abi-mismatch"; readonly error: string } {
  if (reportedVersion === EXPECTED_NATIVE_KERNEL_ABI) {
    return { compatible: true };
  }
  return {
    compatible: false,
    status: "abi-mismatch",
    error: `native kernel ABI mismatch at ${candidatePath}: expected ${EXPECTED_NATIVE_KERNEL_ABI}, got ${reportedVersion}`
  };
}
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
  readonly extractBlob: (lang: string, bytes: Uint8Array, len: number, stripBom: number) => unknown;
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

export type NativeKernelLoadSource = "env" | "package" | "workspace" | "none";
export type NativeKernelHealthStatus =
  | "loaded"
  | "forced-wasm"
  | "not-present"
  | "unsupported-platform"
  | "koffi-unavailable"
  | "load-failed"
  | "abi-mismatch";

export interface NativeKernelStatus {
  readonly engine: "native-rust" | "wasm";
  readonly requestedMode: "auto" | "native" | "wasm";
  readonly source: NativeKernelLoadSource;
  readonly status: NativeKernelHealthStatus;
  readonly platformTag: string;
  readonly candidatePath: string | null;
  readonly abiVersion: string | null;
  readonly error: string | null;
}

interface CandidateDescriptor {
  readonly source: "env" | "package" | "workspace";
  readonly path: string;
}

interface RuntimeOrigin {
  readonly installedPackageRoot: string | null;
  readonly workspaceRoot: string | null;
}

function detectRuntimeOrigin(): RuntimeOrigin {
  let dir = dirname(fileURLToPath(import.meta.url));
  let installedPackageRoot: string | null = null;
  let workspaceRoot: string | null = null;
  for (let depth = 0; depth < 8; depth += 1) {
    const cargoPath = resolve(dir, "native/archctx-kernel/Cargo.toml");
    const pkgPath = resolve(dir, "package.json");
    if (existsSync(cargoPath)) {
      workspaceRoot = dir;
      break;
    }
    if (installedPackageRoot === null && existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
        if (parsed.name === "archctx") {
          installedPackageRoot = dir;
          break;
        }
      } catch {
        // Ignore unreadable package.json while walking up.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { installedPackageRoot, workspaceRoot };
}

function rustTargetTripleForHost(): string | null {
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  return null;
}

function resolveCandidateDescriptors(): {
  readonly candidates: readonly CandidateDescriptor[];
  readonly installedPackage: boolean;
} {
  const explicit = process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV]?.trim();
  if (explicit) {
    return {
      candidates: [{ source: "env", path: resolve(explicit) }],
      installedPackage: false
    };
  }

  const libName = nativeLibraryFilename();
  const platformTag = nativeKernelPlatformTag();
  const origin = detectRuntimeOrigin();

  if (origin.installedPackageRoot) {
    // Installed npm package must load only its own platform-scoped artifact; never scan ancestor source trees.
    return {
      candidates: [{ source: "package", path: resolve(origin.installedPackageRoot, "native", platformTag, libName) }],
      installedPackage: true
    };
  }

  const candidates: CandidateDescriptor[] = [];
  if (origin.workspaceRoot) {
    candidates.push({
      source: "workspace",
      path: resolve(origin.workspaceRoot, "native", platformTag, libName)
    });
    const triple = rustTargetTripleForHost();
    if (triple) {
      candidates.push({
        source: "workspace",
        path: resolve(origin.workspaceRoot, "native/archctx-kernel/target", triple, "release", libName)
      });
    }
    candidates.push({
      source: "workspace",
      path: resolve(origin.workspaceRoot, "native/archctx-kernel/target/release", libName)
    });
  } else {
    // Standalone test bundle outside both package.json and workspace root: check only bundle-local staged path.
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidates.push({
      source: "package",
      path: resolve(moduleDir, "native", platformTag, libName)
    });
    candidates.push({
      source: "package",
      path: resolve(moduleDir, "..", "native", platformTag, libName)
    });
  }
  return { candidates, installedPackage: false };
}

let cachedKernel: LoadedNativeKernel | null | undefined;
let cachedStatus: NativeKernelStatus | undefined;
let cachedEnvKey: string | undefined;

function currentEnvKey(): string {
  return `${process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] ?? ""}|${process.env[ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV] ?? ""}`;
}

function parseRequestedMode(): "auto" | "native" | "wasm" {
  const raw = (process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] ?? "auto").trim().toLowerCase();
  if (raw === "wasm" || raw === "native") return raw;
  return "auto";
}

function probeNativeKernel(): { kernel: LoadedNativeKernel | null; status: NativeKernelStatus } {
  const envKey = currentEnvKey();
  if (cachedKernel !== undefined && cachedStatus !== undefined && cachedEnvKey === envKey) {
    return { kernel: cachedKernel, status: cachedStatus };
  }
  cachedEnvKey = envKey;

  const requestedMode = parseRequestedMode();
  const platformTag = nativeKernelPlatformTag();
  if (requestedMode === "wasm") {
    const status: NativeKernelStatus = {
      engine: "wasm",
      requestedMode,
      source: "none",
      status: "forced-wasm",
      platformTag,
      candidatePath: null,
      abiVersion: null,
      error: null
    };
    cachedKernel = null;
    cachedStatus = status;
    return { kernel: null, status };
  }

  const { candidates, installedPackage } = resolveCandidateDescriptors();
  const existing = candidates.filter((candidate) => existsSync(candidate.path));
  if (existing.length === 0) {
    const first = candidates[0] ?? null;
    const isExplicitEnv = first?.source === "env";
    const status: NativeKernelStatus = {
      engine: "wasm",
      requestedMode,
      source: first ? first.source : "none",
      status: installedPackage ? "unsupported-platform" : "not-present",
      platformTag,
      candidatePath: first?.path ?? null,
      abiVersion: null,
      error: isExplicitEnv
        ? `${ARCHCONTEXT_NATIVE_KERNEL_PATH_ENV} does not exist: ${first.path}`
        : null
    };
    cachedKernel = null;
    cachedStatus = status;
    return { kernel: null, status };
  }

  const koffi = loadKoffi();
  if (!koffi) {
    const first = existing[0]!;
    const status: NativeKernelStatus = {
      engine: "wasm",
      requestedMode,
      source: first.source,
      status: "koffi-unavailable",
      platformTag,
      candidatePath: first.path,
      abiVersion: null,
      error: "koffi FFI module could not be loaded"
    };
    cachedKernel = null;
    cachedStatus = status;
    return { kernel: null, status };
  }

  let lastFailure: NativeKernelStatus | null = null;
  for (const candidate of existing) {
    try {
      const lib = koffi.load(candidate.path);
      const versionFn = lib.func("const char *archctx_kernel_version()");
      const version = String(versionFn());
      const abiCheck = evaluateNativeKernelAbi(version, candidate.path);
      if (!abiCheck.compatible) {
        lastFailure = {
          engine: "wasm",
          requestedMode,
          source: candidate.source,
          status: abiCheck.status,
          platformTag,
          candidatePath: candidate.path,
          abiVersion: version,
          error: abiCheck.error
        };
        continue;
      }
      const loaded: LoadedNativeKernel = {
        path: candidate.path,
        decodeCString: (ptr) => koffi.decode(ptr, "char", -1) as string,
        freeString: lib.func("void archctx_kernel_free_string(void *ptr)"),
        extractBlob: lib.func("void *archctx_kernel_extract_blob(const char *lang, const uint8_t *src, size_t len, uint8_t strip_bom)"),
        indexBlobsSqlite: lib.func("void *archctx_kernel_index_blobs_sqlite(const char *req_json)"),
        queryL2: lib.func("void *archctx_kernel_query_l2(const char *req_json)")
      };
      const status: NativeKernelStatus = {
        engine: "native-rust",
        requestedMode,
        source: candidate.source,
        status: "loaded",
        platformTag,
        candidatePath: candidate.path,
        abiVersion: version,
        error: null
      };
      cachedKernel = loaded;
      cachedStatus = status;
      return { kernel: loaded, status };
    } catch (err) {
      lastFailure = {
        engine: "wasm",
        requestedMode,
        source: candidate.source,
        status: "load-failed",
        platformTag,
        candidatePath: candidate.path,
        abiVersion: null,
        error: err instanceof Error ? err.message : String(err)
      };
      continue;
    }
  }

  const failureStatus: NativeKernelStatus = lastFailure ?? {
    engine: "wasm",
    requestedMode,
    source: "none",
    status: "load-failed",
    platformTag,
    candidatePath: existing[0]?.path ?? null,
    abiVersion: null,
    error: `failed to load ${nativeLibraryFilename()}`
  };
  cachedKernel = null;
  cachedStatus = failureStatus;
  return { kernel: null, status: failureStatus };
}

function loadNativeKernel(): LoadedNativeKernel | null {
  const { kernel, status } = probeNativeKernel();
  if (!kernel && status.requestedMode === "native") {
    throw new Error(
      status.error
        ? `ARCHCONTEXT_EXTRACTOR_ENGINE=native was requested, but native kernel failed (${status.status}): ${status.error}`
        : `ARCHCONTEXT_EXTRACTOR_ENGINE=native was requested, but ${nativeLibraryFilename()} is unavailable (${status.status}) for ${status.platformTag}.`
    );
  }
  return kernel;
}

export function inspectNativeKernelStatus(): NativeKernelStatus {
  return probeNativeKernel().status;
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
  const isString = typeof source === "string";
  const bytes = isString ? Buffer.from(source, "utf8") : source;
  const ptr = kernel.extractBlob(language, bytes, bytes.byteLength, isString ? 0 : 1);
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
