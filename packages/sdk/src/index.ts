import {
  ArchContextErrorSchema,
  ERROR_CATALOG,
  NATIVE_CONTEXT_LIMITS,
  NATIVE_CONTEXT_PROFILE,
  NATIVE_CONTEXT_SCHEMA_VERSION,
  nativeContextInputDigest,
  nativeContextSchemaResolver,
  validateJsonSchema,
  type Json,
  type NativeContextExportV1
} from "@archcontext/contracts";
import nativeSchema from "@archcontext/contracts/schemas/runtime/native-context-export.schema.json";
import nodeSchema from "@archcontext/contracts/schemas/repo/architecture-node.schema.json";
import relationSchema from "@archcontext/contracts/schemas/repo/architecture-relation.schema.json";
import flowSchema from "@archcontext/contracts/schemas/repo/architecture-flow.schema.json";

/** Ref selectors must be resolved to a full immutable Git commit SHA by the trusted caller. */
export type NativeContextSelector = { source: "worktree" } | { source: "ref"; ref: string };

export interface NativeReadTransport {
  /** Read only the existing stateless native export; no daemon or automatic fallback. */
  readNativeContext(selector: NativeContextSelector): Promise<{ stdout: string; exitCode: number }>;
}

export type NativeReadResult =
  | { status: "available"; value: NativeContextExportV1 }
  | { status: "unavailable"; reason: "transport" | "backend" | "invalid-response" | "invalid-selector"; code?: string; reasonCode?: string };

type Schema = Parameters<typeof validateJsonSchema>[0];
const resolver = nativeContextSchemaResolver({ node: nodeSchema as Schema, relation: relationSchema as Schema, flow: flowSchema as Schema });

function isImmutableSelector(selector: NativeContextSelector): boolean {
  return selector.source === "worktree" || (selector.source === "ref" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(selector.ref));
}

/** This checks the published native profile, not the broader model validation authority. */
export function decodeNativeRead(
  selector: NativeContextSelector,
  response: { stdout: string; exitCode: number }
): NativeReadResult {
  if (!isImmutableSelector(selector)) return { status: "unavailable", reason: "invalid-selector" };
  const invalid: NativeReadResult = { status: "unavailable", reason: "invalid-response" };
  if (Buffer.byteLength(response.stdout, "utf8") > NATIVE_CONTEXT_LIMITS.responseBytes) return invalid;
  let parsed: Json;
  try { parsed = JSON.parse(response.stdout); } catch { return invalid; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return invalid;
  const envelope = parsed;
  if (envelope.schemaVersion !== "archcontext.envelope/v1" || envelope.requestId !== "export.native") return invalid;
  const error = envelope.error;
  if (envelope.ok === false && error !== null && typeof error === "object" && !Array.isArray(error) && typeof error.code === "string" && Object.hasOwn(ERROR_CATALOG, error.code) && response.exitCode === 1 && envelope.data === undefined && validateJsonSchema(ArchContextErrorSchema as Schema, error).valid) {
    return { status: "unavailable", reason: "backend", code: error.code,
      ...(typeof error.reasonCode === "string" ? { reasonCode: error.reasonCode } : {}) };
  }
  if (response.exitCode !== 0 || envelope.ok !== true || envelope.error !== undefined || envelope.data === undefined) return invalid;
  const checked = validateJsonSchema(nativeSchema as unknown as Schema, envelope.data as Json, { resolveSchema: resolver });
  if (!checked.valid) return invalid;
  const value = envelope.data as unknown as NativeContextExportV1;
  if (value.schemaVersion !== NATIVE_CONTEXT_SCHEMA_VERSION || value.profile !== NATIVE_CONTEXT_PROFILE || value.snapshot.source !== selector.source) return invalid;
  if (selector.source === "ref" && value.snapshot.source === "ref"
    && value.snapshot.commitSha.toLowerCase() !== selector.ref.toLowerCase()) return invalid;
  if (value.inputDigest !== nativeContextInputDigest(value.inputs)) return invalid;
  return { status: "available", value };
}

/** No cached success, implicit retry, runtime start, or mutation. */
export async function readNativeContext(transport: NativeReadTransport, selector: NativeContextSelector): Promise<NativeReadResult> {
  if (!isImmutableSelector(selector)) return { status: "unavailable", reason: "invalid-selector" };
  let response: Awaited<ReturnType<NativeReadTransport["readNativeContext"]>>;
  try { response = await transport.readNativeContext(selector); }
  catch { return { status: "unavailable", reason: "transport" }; }
  try { return decodeNativeRead(selector, response); }
  catch { return { status: "unavailable", reason: "invalid-response" }; }
}

/** Compare two successful native-profile observations, never an unavailable observation with a cached value.
 * A caller must supply a fresh observation through the same trusted, project-bound transport.
 * This is profile equality only, not authority proof: it does not lock the filesystem or attest
 * installed producer version, full model validation, repository registration, or the model bytes themselves.
 */
export function sameNativeObservation(left: NativeReadResult, right: NativeReadResult): boolean {
  if (left.status !== "available" || right.status !== "available") return false;
  const a = left.value, b = right.value;
  return a.schemaVersion === b.schemaVersion && a.profile === b.profile && a.inputDigest === b.inputDigest
    && a.snapshot.source === b.snapshot.source
    && (a.snapshot.source === "ref" && b.snapshot.source === "ref"
      ? a.snapshot.commitSha === b.snapshot.commitSha && a.snapshot.treeOid === b.snapshot.treeOid
      : a.snapshot.source === "worktree" && b.snapshot.source === "worktree"
        && a.snapshot.headSha === b.snapshot.headSha && a.snapshot.headTreeOid === b.snapshot.headTreeOid);
}
