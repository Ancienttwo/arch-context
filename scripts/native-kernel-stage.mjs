import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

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
  return platform === "darwin" && arch === "arm64";
}

export function resolveBuiltNativeKernelPath(root, platform = process.platform) {
  return join(root, "native", "archctx-kernel", "target", "release", nativeKernelLibName(platform));
}

export function ensureBuiltNativeKernel(
  root,
  {
    buildIfMissing = false,
    requireOnPilotHost = false,
    platform = process.platform,
    arch = process.arch
  } = {}
) {
  const libName = nativeKernelLibName(platform);
  const platformTag = nativeKernelPlatformTag(platform, arch);
  const packagePath = nativeKernelPackageRelativePath(platform, arch);
  const sourcePath = resolveBuiltNativeKernelPath(root, platform);
  const pilotHost = isNativeKernelPilotHost(platform, arch);

  if (!existsSync(sourcePath) && buildIfMissing) {
    const manifestPath = join(root, "native", "archctx-kernel", "Cargo.toml");
    const result = spawnSync(
      "cargo",
      ["build", "--release", "--locked", "--manifest-path", manifestPath],
      { cwd: root, encoding: "utf8", shell: false }
    );
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || result.error?.message || "unknown error").trim();
      throw new Error(`failed to build native kernel for ${platformTag}: ${detail}`);
    }
  }

  const exists = existsSync(sourcePath);
  if (!exists && requireOnPilotHost && pilotHost) {
    throw new Error(
      `missing required native kernel artifact for pilot target ${platformTag}: ${sourcePath}`
    );
  }

  return {
    exists,
    pilotHost,
    platformTag,
    libName,
    packagePath,
    sourcePath
  };
}

export function stageNativeKernelArtifact(root, stageDir, options = {}) {
  const artifact = ensureBuiltNativeKernel(root, options);
  if (!artifact.exists) {
    return { ...artifact, staged: false, stagedPath: null };
  }
  const stagedPath = join(stageDir, artifact.packagePath);
  mkdirSync(dirname(stagedPath), { recursive: true });
  cpSync(artifact.sourcePath, stagedPath);
  return { ...artifact, staged: true, stagedPath };
}
