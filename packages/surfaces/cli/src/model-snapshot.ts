import { readSync } from "node:fs";
import {
  NativeContextError, NATIVE_CONTEXT_LIMITS, assertNativeContextLimit,
  isModelSnapshotOwnerQuery, isModelSnapshotOwnerBatch, nativeContextErrorEnvelope, okEnvelope, toEnvelope, type Json, type JsonEnvelope
} from "@archcontext/contracts";
import { readModelSnapshot, type NativeContextSelector } from "@archcontext/local-runtime/model-store-yaml";

/** Stateless source observation. No runtime handle, project session, cache, or write operation. */
export function runModelSnapshotCommand(args: string[], cwd: string): JsonEnvelope {
  try {
    if (args.includes("--help") || args.includes("-h")) return okEnvelope("model.snapshot", {
      usage: "archctx model snapshot --worktree|--ref <full commit SHA> [--path <repo-relative path>]... | --paths-from - (stdin) --json",
      source: "Complete canonical model inputs and profile, captured once per observation; two stable worktree observations or immutable commit.",
      availability: "A completed rejected model has valid=false; unreadable or unstable input produces an error envelope. No daemon is started."
    });
    let selector: NativeContextSelector | undefined;
    let json = false;
    let batch = false;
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
      if (flag === "--paths-from" && !batch && paths.length === 0 && args[++i] === "-") { batch = true; continue; }
      if (flag === "--path" && !batch) {
        const path = args[++i];
        if (!path || path.startsWith("-")) throw new NativeContextError("native-context-arguments-invalid", { category: "missing-path" });
        if (!isModelSnapshotOwnerQuery(path)) throw new NativeContextError("native-context-arguments-invalid", { category: "ownership-query-path" });
        paths.push(path);
        assertNativeContextLimit("inputFiles", paths.length);
        continue;
      }
      throw new NativeContextError("native-context-arguments-invalid", { category: "unknown-or-duplicate-flag" });
    }
    if (!selector) throw new NativeContextError("native-context-arguments-invalid", { category: "exactly-one-selector-required" });
    const requested = batch ? readOwnerPathsFromStdin() : paths;
    const value = readModelSnapshot(cwd, selector, requested);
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

/** The established newline batch convention: trim surrounding whitespace and ignore blank lines.
 * Only stdin, never an arbitrary local path; cap bytes during read, before parsing or model work.
 */
function readOwnerPathsFromStdin(): string[] {
  const chunks: Buffer[] = [];
  let total = 0;
  const buffer = Buffer.alloc(64 * 1024);
  for (;;) {
    const count = readSync(0, buffer, 0, Math.min(buffer.length, NATIVE_CONTEXT_LIMITS.fileBytes - total + 1), null);
    if (count === 0) break;
    total += count;
    assertNativeContextLimit("fileBytes", total);
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new NativeContextError("native-context-arguments-invalid", { category: "ownership-query-encoding" }); }
  const paths = text.split("\n").map(line => line.trim()).filter(Boolean);
  if (!isModelSnapshotOwnerBatch(paths)) throw new NativeContextError("native-context-arguments-invalid", { category: "ownership-query-batch" });
  return paths;
}
