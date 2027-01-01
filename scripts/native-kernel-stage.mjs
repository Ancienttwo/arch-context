import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const PILOT_NATIVE_PLATFORM = "darwin";
export const PILOT_NATIVE_ARCH = "arm64";
export const PILOT_NATIVE_PLATFORM_TAG = `${PILOT_NATIVE_PLATFORM}-${PILOT_NATIVE_ARCH}`;
export const PILOT_NATIVE_RUST_TARGET = "aarch64-apple-darwin";
export const PILOT_NATIVE_LIB_NAME = "libarchctx_kernel.dylib";
export const PILOT_NATIVE_PACKAGE_PATH = `native/${PILOT_NATIVE_PLATFORM_TAG}/${PILOT_NATIVE_LIB_NAME}`;
export const PILOT_NATIVE_TARBALL_ENTRY = `package/${PILOT_NATIVE_PACKAGE_PATH}`;
export const EXPECTED_NATIVE_KERNEL_ABI = "archctx-kernel-v2";

const MACHO_MAGIC_64_LE = 0xfeedfacf;
const MACHO_CPU_TYPE_ARM64 = 0x0100000c;

export function nativeKernelLibName(platform = process.platform) {
  if (platform === "darwin") return "libarchctx_kernel.dylib";
  if (platform === "win32") return "archctx_kernel.dll";
  return "libarchctx_kernel.so";
}

export function nativeKernelPlatformTag(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function nativeKernelPackageRelativePath(platform = process.platform, arch = process.arch) {
  return `native/${nativeKernelPlatformTag(platform, arch)}/${nativeKernelLibName(platform)}`;
}

export function isNativeKernelPilotHost(platform = process.platform, arch = process.arch) {
  return platform === PILOT_NATIVE_PLATFORM && arch === PILOT_NATIVE_ARCH;
}

export function resolvePilotNativeKernelBuildPath(root) {
  return join(
    root,
    "native",
    "archctx-kernel",
    "target",
    PILOT_NATIVE_RUST_TARGET,
    "release",
    PILOT_NATIVE_LIB_NAME
  );
}

export function verifyMachoArm64Buffer(bytes, label = "native kernel artifact") {
  if (!bytes || bytes.length < 16) {
    throw new Error(`${label} is truncated (${bytes?.length ?? 0} bytes); expected Mach-O 64-bit arm64 binary`);
  }
  const magic = bytes.readUInt32LE(0);
  const cpuType = bytes.readUInt32LE(4);
  if (magic !== MACHO_MAGIC_64_LE || cpuType !== MACHO_CPU_TYPE_ARM64) {
    throw new Error(
      `${label} is not a Mach-O 64-bit arm64 binary (magic=0x${magic.toString(16)}, cputype=0x${cpuType.toString(16)})`
    );
  }
}

export function sha256Buffer(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function verifyNativeKernelAbi(root, binaryPath) {
  const req = createRequire(join(root, "packages/local-runtime/package.json"));
  const koffi = req("koffi");
  const lib = koffi.load(binaryPath);
  const versionFn = lib.func("const char *archctx_kernel_version()");
  const abiVersion = String(versionFn());
  if (abiVersion !== EXPECTED_NATIVE_KERNEL_ABI) {
    throw new Error(
      `native kernel ABI mismatch for ${binaryPath}: expected ${EXPECTED_NATIVE_KERNEL_ABI}, got ${abiVersion}`
    );
  }
  return abiVersion;
}

function readGitNativeSourceIdentity(root) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", shell: false });
  const sourceCommitSha = head.status === 0 ? head.stdout.trim() : null;
  const status = spawnSync(
    "git",
    ["status", "--porcelain", "--", "native/archctx-kernel"],
    { cwd: root, encoding: "utf8", shell: false }
  );
  const nativeTreeClean = status.status === 0 ? status.stdout.trim().length === 0 : null;
  return { sourceCommitSha, nativeTreeClean };
}

/**
 * Builds and stages the verified `darwin-arm64` pilot native kernel artifact.
 * - `skip: true` strictly produces a WASM-only stage (never copies any pre-existing file).
 * - Non-pilot hosts never stage a native binary.
 * - On the `darwin-arm64` pilot host, always runs `cargo build --release --locked --target aarch64-apple-darwin`
 *   with an explicit `--target-dir` so Cargo's verified incremental state is bound to the exact current source tree.
 */
export function stageNativeKernelArtifact(
  root,
  stageDir,
  {
    skip = false,
    requireOnPilotHost = false,
    platform = process.platform,
    arch = process.arch
  } = {}
) {
  const platformTag = nativeKernelPlatformTag(platform, arch);
  const pilotHost = isNativeKernelPilotHost(platform, arch);
  const libName = PILOT_NATIVE_LIB_NAME;
  const packagePath = PILOT_NATIVE_PACKAGE_PATH;

  if (skip) {
    return {
      staged: false,
      skipped: true,
      pilotHost,
      platformTag,
      rustTarget: pilotHost ? PILOT_NATIVE_RUST_TARGET : null,
      libName: nativeKernelLibName(platform),
      packagePath: nativeKernelPackageRelativePath(platform, arch),
      abiVersion: null,
      sha256: null,
      byteLength: 0,
      sourceCommitSha: null,
      nativeTreeClean: null,
      sourcePath: null,
      stagedPath: null
    };
  }

  if (!pilotHost) {
    return {
      staged: false,
      skipped: false,
      pilotHost: false,
      platformTag,
      rustTarget: null,
      libName: nativeKernelLibName(platform),
      packagePath: nativeKernelPackageRelativePath(platform, arch),
      abiVersion: null,
      sha256: null,
      byteLength: 0,
      sourceCommitSha: null,
      nativeTreeClean: null,
      sourcePath: null,
      stagedPath: null
    };
  }

  const manifestPath = join(root, "native", "archctx-kernel", "Cargo.toml");
  const targetDir = join(root, "native", "archctx-kernel", "target");
  const sourcePath = resolvePilotNativeKernelBuildPath(root);

  const build = spawnSync(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--target",
      PILOT_NATIVE_RUST_TARGET,
      "--target-dir",
      targetDir,
      "--manifest-path",
      manifestPath
    ],
    { cwd: root, encoding: "utf8", shell: false }
  );
  if (build.status !== 0) {
    const detail = (build.stderr || build.stdout || build.error?.message || "unknown error").trim();
    throw new Error(`failed to build native kernel for ${PILOT_NATIVE_PLATFORM_TAG} (${PILOT_NATIVE_RUST_TARGET}): ${detail}`);
  }
  if (!existsSync(sourcePath)) {
    if (requireOnPilotHost) {
      throw new Error(`missing built native kernel artifact for ${PILOT_NATIVE_PLATFORM_TAG}: ${sourcePath}`);
    }
    return {
      staged: false,
      skipped: false,
      pilotHost: true,
      platformTag,
      rustTarget: PILOT_NATIVE_RUST_TARGET,
      libName,
      packagePath,
      abiVersion: null,
      sha256: null,
      byteLength: 0,
      sourceCommitSha: null,
      nativeTreeClean: null,
      sourcePath,
      stagedPath: null
    };
  }

  const stagedPath = join(stageDir, packagePath);
  mkdirSync(dirname(stagedPath), { recursive: true });
  cpSync(sourcePath, stagedPath);

  const bytes = readFileSync(stagedPath);
  verifyMachoArm64Buffer(bytes, stagedPath);
  const abiVersion = verifyNativeKernelAbi(root, stagedPath);
  const sha256 = sha256Buffer(bytes);
  const { sourceCommitSha, nativeTreeClean } = readGitNativeSourceIdentity(root);

  return {
    staged: true,
    skipped: false,
    pilotHost: true,
    platformTag: PILOT_NATIVE_PLATFORM_TAG,
    rustTarget: PILOT_NATIVE_RUST_TARGET,
    libName,
    packagePath,
    abiVersion,
    sha256,
    byteLength: bytes.byteLength,
    sourceCommitSha,
    nativeTreeClean,
    sourcePath,
    stagedPath
  };
}

/**
 * Verifies that an immutable `archctx` release tarball contains only the expected
 * `darwin-arm64` pilot Mach-O arm64 binary (refusing WASM-only or wrongly-tagged tarballs
 * unless `allowWasmOnly: true`).
 */
export function verifyTarballNativeKernelArtifact(tarballPath, { allowWasmOnly = false } = {}) {
  const listed = spawnSync("tar", ["-tzf", tarballPath], { encoding: "utf8", shell: false });
  if (listed.status !== 0) {
    return {
      ok: false,
      error: `failed to inspect tarball entries: ${(listed.stderr || listed.stdout || listed.error?.message || "unknown error").trim()}`,
      nativeEntries: [],
      expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
      sha256: null,
      byteLength: 0
    };
  }
  const entries = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const nativeEntries = entries.filter((entry) => entry.startsWith("package/native/"));
  const unexpectedEntries = nativeEntries.filter((entry) => entry !== PILOT_NATIVE_TARBALL_ENTRY);
  if (unexpectedEntries.length > 0) {
    return {
      ok: false,
      error: `tarball contains unexpected native artifact path(s): ${unexpectedEntries.join(", ")} (pilot allows only ${PILOT_NATIVE_TARBALL_ENTRY})`,
      nativeEntries,
      expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
      sha256: null,
      byteLength: 0
    };
  }
  if (nativeEntries.length === 0) {
    if (allowWasmOnly) {
      return {
        ok: true,
        wasmOnly: true,
        error: null,
        nativeEntries,
        expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
        sha256: null,
        byteLength: 0
      };
    }
    return {
      ok: false,
      wasmOnly: true,
      error: `tarball is WASM-only and missing required darwin-arm64 pilot artifact ${PILOT_NATIVE_TARBALL_ENTRY}`,
      nativeEntries,
      expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
      sha256: null,
      byteLength: 0
    };
  }

  const extracted = spawnSync("tar", ["-xOf", tarballPath, PILOT_NATIVE_TARBALL_ENTRY], {
    maxBuffer: 64 * 1024 * 1024,
    shell: false
  });
  if (extracted.status !== 0 || !Buffer.isBuffer(extracted.stdout)) {
    return {
      ok: false,
      error: `failed to extract ${PILOT_NATIVE_TARBALL_ENTRY} from tarball`,
      nativeEntries,
      expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
      sha256: null,
      byteLength: 0
    };
  }
  try {
    verifyMachoArm64Buffer(extracted.stdout, PILOT_NATIVE_TARBALL_ENTRY);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      nativeEntries,
      expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
      sha256: null,
      byteLength: extracted.stdout.byteLength
    };
  }
  return {
    ok: true,
    wasmOnly: false,
    error: null,
    nativeEntries,
    expectedEntry: PILOT_NATIVE_TARBALL_ENTRY,
    sha256: sha256Buffer(extracted.stdout),
    byteLength: extracted.stdout.byteLength
  };
}
