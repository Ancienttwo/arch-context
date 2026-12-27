import { readFileSync, statSync } from "node:fs";
import { isRepoRelativePosixPath } from "@archcontext/contracts";
import { assertPathHasNoSymlinkSegments } from "@archcontext/core/changeset-engine";

export function repositoryInputPath(cwd: string, file: string, label: string, stdinFlag: string): { absolute: string } | { problem: string } {
  if (!isRepoRelativePosixPath(file)) return { problem: `${label} must be a repository-relative POSIX path inside the repository; use ${stdinFlag} - to read stdin` };
  const absolute = assertPathHasNoSymlinkSegments(cwd, file);
  if (!statSync(absolute).isFile()) return { problem: `${label} ${file} is not a regular file` };
  return { absolute };
}

export function readRepositoryInputFile(cwd: string, label: string, file: string, stdinFlag: string): { content: string } | { problem: string } {
  try {
    const path = repositoryInputPath(cwd, file, label, stdinFlag);
    if ("problem" in path) return path;
    return { content: readFileSync(path.absolute, "utf8") };
  } catch (error) {
    return { problem: `${label} ${file} is not readable: ${error instanceof Error ? error.message : String(error)}` };
  }
}
