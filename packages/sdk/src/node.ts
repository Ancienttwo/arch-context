import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { NATIVE_CONTEXT_LIMITS, NATIVE_CONTEXT_PROFILE } from "@archcontext/contracts";
import type { ModelSnapshotTransport, NativeReadTransport } from "./index";

/** Use an explicitly selected installed ArchContext executable and repository directory.
 * With an explicit runtime executable (e.g. on Windows), supply the absolute ArchContext CLI
 * entrypoint instead of invoking a shell wrapper. The caller remains responsible for selecting an authorized local repository and executable.
 */
export function nativeCliTransport(options: { executable: string; cwd: string; entrypoint?: string }): NativeReadTransport & ModelSnapshotTransport {
  const { executable, cwd, entrypoint } = options;
  if (!isAbsolute(executable) || !isAbsolute(cwd) || (entrypoint !== undefined && !isAbsolute(entrypoint))) throw new Error("ArchContext executable, cwd and optional entrypoint must be absolute");
  function run(args: string[]) {
    return new Promise<{stdout: string; exitCode: number}>((resolve, reject) => {
      execFile(executable, [...(entrypoint === undefined ? [] : [entrypoint]), ...args], {
        cwd, shell: false, encoding: "utf8", timeout: 60_000, maxBuffer: NATIVE_CONTEXT_LIMITS.responseBytes
      }, (error, stdout) => {
        if (!error) resolve({ stdout, exitCode: 0 });
        else if (typeof error.code === "number" && !error.killed && !error.signal) resolve({ stdout, exitCode: error.code });
        else reject(error);
      });
    });
  }
  return {
    readNativeContext(selector) {
      const args = ["export", "native", "--profile", NATIVE_CONTEXT_PROFILE, "--json"];
      if (selector.source === "worktree") args.push("--worktree");
      else args.push("--ref", selector.ref);
      return run(args);
    },
    readModelSnapshot(selector, paths) {
      const args = ["model", "snapshot", "--json"];
      if (selector.source === "worktree") args.push("--worktree");
      else args.push("--ref", selector.ref);
      for (const path of paths) args.push("--path", path);
      return run(args);
    }
  };
}
