import {
  NativeContextError, NATIVE_CONTEXT_LIMITS, assertNativeContextLimit,
  assertNativeContextPath, nativeContextErrorEnvelope, okEnvelope, toEnvelope, type Json, type JsonEnvelope
} from "@archcontext/contracts";
import { readModelSnapshot, type NativeContextSelector } from "@archcontext/local-runtime/model-store-yaml";

/** Stateless source observation. No runtime handle, project session, cache, or write operation. */
export function runModelSnapshotCommand(args: string[], cwd: string): JsonEnvelope {
  try {
    if (args.includes("--help") || args.includes("-h")) return okEnvelope("model.snapshot", {
      usage: "archctx model snapshot --worktree|--ref <full commit SHA> [--path <repo-relative path>]... --json",
      source: "Complete canonical model inputs and profile, captured once per observation; two stable worktree observations or immutable commit.",
      availability: "A completed rejected model has valid=false; unreadable or unstable input produces an error envelope. No daemon is started."
    });
    let selector: NativeContextSelector | undefined;
    let json = false;
    const paths: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (flag === "--json" && !json) { json = true; continue; }
      if (flag === "--worktree" && !selector) { selector = { source: "worktree" }; continue; }
      if (flag === "--ref" && !selector) {
        const ref = args[++i];
        if (!ref || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) throw new NativeContextError("native-context-arguments-invalid", { category: "full-commit-required" });
        selector = { source: "ref", ref };
        continue;
      }
      if (flag === "--path") {
        const path = args[++i];
        if (!path || path.startsWith("-")) throw new NativeContextError("native-context-arguments-invalid", { category: "missing-path" });
        assertNativeContextPath(path);
        paths.push(path);
        assertNativeContextLimit("inputFiles", paths.length);
        continue;
      }
      throw new NativeContextError("native-context-arguments-invalid", { category: "unknown-or-duplicate-flag" });
    }
    if (!selector) throw new NativeContextError("native-context-arguments-invalid", { category: "exactly-one-selector-required" });
    const value = readModelSnapshot(cwd, selector, paths);
    const result = okEnvelope("model.snapshot", value as unknown as Json);
    assertNativeContextLimit("responseBytes", Buffer.byteLength(JSON.stringify(result, null, 2) + "\n", "utf8"));
    return result;
  } catch (error) {
    const envelope = error instanceof NativeContextError
      ? nativeContextErrorEnvelope(error)
      : toEnvelope("model.snapshot", error, "native-export") as JsonEnvelope;
    // Native read error vocabulary remains shared; the request identity identifies this operation.
    return { ...envelope, requestId: "model.snapshot" };
  }
}
