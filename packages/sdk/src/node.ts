import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { NATIVE_CONTEXT_LIMITS } from "@archcontext/contracts";
import { nativeContextReadRequest, modelSnapshotReadRequest, type ModelSnapshotTransport, type NativeReadTransport } from "./index";

/** Use an explicitly selected installed ArchContext executable and repository directory.
 * With an explicit runtime executable (e.g. on Windows), supply the absolute ArchContext CLI
 * entrypoint instead of invoking a shell wrapper. The caller remains responsible for selecting an authorized local repository and executable.
 */
export function nativeCliTransport(options: { executable: string; cwd: string; entrypoint?: string }): NativeReadTransport & ModelSnapshotTransport {
  const { executable, cwd, entrypoint } = options;
  if (!isAbsolute(executable) || !isAbsolute(cwd) || (entrypoint !== undefined && !isAbsolute(entrypoint))) throw new Error("ArchContext executable, cwd and optional entrypoint must be absolute");
  function run(args: readonly string[], stdin?: string) {
    return new Promise<{stdout: string; exitCode: number}>((resolve, reject) => {
      const child = execFile(executable, [...(entrypoint === undefined ? [] : [entrypoint]), ...args], {
        cwd, shell: false, encoding: "utf8", timeout: 60_000, maxBuffer: NATIVE_CONTEXT_LIMITS.responseBytes
      }, (error, stdout) => {
        if (!error) resolve({ stdout, exitCode: 0 });
        else if (typeof error.code === "number" && !error.killed && !error.signal) resolve({ stdout, exitCode: error.code });
        else reject(error);
      });
      if (stdin !== undefined) {
        if (!child.stdin) { child.kill(); reject(new Error("ArchContext stdin unavailable")); return; }
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE" && error.code !== "ECONNRESET" && error.code !== "EOF") reject(error);
        });
        child.stdin.end(stdin, "utf8");
      }
    });
  }
  return {
    async readNativeContext(selector) {
      const request = nativeContextReadRequest(selector);
      return run(request.args, request.stdin);
    },
    async readModelSnapshot(selector, paths) {
      const request = modelSnapshotReadRequest(selector, paths);
      return run(request.args, request.stdin);
    }
  };
}
