import {
  ArchContextErrorSchema, ARCHCONTEXT_PRODUCT_VERSION, ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH,
  ModelSnapshotSchema, isModelSnapshotOwnerBatch, modelSnapshotInputDigest, modelDigestFromFileDigests,
  type ModelSnapshotV1,
  ERROR_CATALOG,
  NATIVE_CONTEXT_LIMITS,
  NATIVE_CONTEXT_PROFILE,
  NATIVE_CONTEXT_SCHEMA_VERSION,
  nativeContextInputDigest,
  nativeContextSchemaResolver,
  validateJsonSchema,
  type Json,
  type NativeContextExportV2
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
  | { status: "available"; value: NativeContextExportV2 }
  | { status: "unavailable"; reason: "transport" | "backend" | "invalid-response" | "invalid-selector"; code?: string; reasonCode?: string };

type Schema = Parameters<typeof validateJsonSchema>[0];
const resolver = nativeContextSchemaResolver({ node: nodeSchema as Schema, relation: relationSchema as Schema, flow: flowSchema as Schema });

function isImmutableSelector(selector: NativeContextSelector): boolean {
  return selector.source === "worktree" || (selector.source === "ref" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(selector.ref));
}

/** A canonical stateless CLI request; the trusted host controls execution, cwd and deadline. */
export interface StatelessReadRequest { readonly args: readonly string[]; readonly stdin?: string }
export interface StatelessReadTransportSync {
  run(request: StatelessReadRequest): { stdout: string; exitCode: number };
}

export function nativeContextReadRequest(selector: NativeContextSelector): StatelessReadRequest {
  if (!isImmutableSelector(selector)) throw new Error("Invalid immutable selector");
  return { args: ["export", "native", "--profile", NATIVE_CONTEXT_PROFILE, "--json",
    ...(selector.source === "worktree" ? ["--worktree"] : ["--ref", selector.ref])] };
}

export function modelSnapshotReadRequest(selector: NativeContextSelector, paths: readonly string[]): StatelessReadRequest {
  if (!isImmutableSelector(selector) || !isModelSnapshotOwnerBatch(paths)) throw new Error("Invalid bounded ownership selector");
  return { args: ["model", "snapshot", "--json",
    ...(selector.source === "worktree" ? ["--worktree"] : ["--ref", selector.ref]), "--paths-from", "-"],
    stdin: paths.join("\n") + "\n" };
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
  const value = envelope.data as unknown as NativeContextExportV2;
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

/** Same stateless native receipt decoder, with a synchronous transport supplied by the host. */
export function readNativeContextSync(transport: StatelessReadTransportSync, selector: NativeContextSelector): NativeReadResult {
  if (!isImmutableSelector(selector)) return { status: "unavailable", reason: "invalid-selector" };
  let response: { stdout: string; exitCode: number };
  try { response = transport.run(nativeContextReadRequest(selector)); }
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

/** Explicit complete validation/ownership read, separate from the native profile. */
export interface ModelSnapshotTransport {
  readModelSnapshot(selector: NativeContextSelector, paths: readonly string[]): Promise<{ stdout: string; exitCode: number }>;
}
export type ModelSnapshotReadResult =
  | { status: "observed"; value: ModelSnapshotV1 }
  | Extract<NativeReadResult, {status: "unavailable"}>;

export async function readModelSnapshot(transport: ModelSnapshotTransport, selector: NativeContextSelector, paths: readonly string[] = []): Promise<ModelSnapshotReadResult> {
  if (!isImmutableSelector(selector) || !isModelSnapshotOwnerBatch(paths)) return { status: "unavailable", reason: "invalid-selector" };
  let response: Awaited<ReturnType<ModelSnapshotTransport["readModelSnapshot"]>>;
  try { response = await transport.readModelSnapshot(selector, paths); }
  catch { return { status: "unavailable", reason: "transport" }; }
  return decodeModelSnapshotRead(selector, paths, response);
}

/** Same canonical model validation and ownership decoder for synchronous and asynchronous reads. */
export function decodeModelSnapshotRead(
  selector: NativeContextSelector,
  paths: readonly string[],
  response: { stdout: string; exitCode: number }
): ModelSnapshotReadResult {
  const invalid: ModelSnapshotReadResult = { status: "unavailable", reason: "invalid-response" };
  if (!isImmutableSelector(selector) || !isModelSnapshotOwnerBatch(paths)) return { status: "unavailable", reason: "invalid-selector" };
  try {
    if (Buffer.byteLength(response.stdout, "utf8") > NATIVE_CONTEXT_LIMITS.responseBytes) return invalid;
    const envelope = JSON.parse(response.stdout);
    if (envelope?.schemaVersion !== "archcontext.envelope/v1" || envelope.requestId !== "model.snapshot") return invalid;
    const error = envelope.error;
    if (envelope.ok === false && envelope.data === undefined && response.exitCode === 1 && error && typeof error.code === "string"
      && Object.hasOwn(ERROR_CATALOG, error.code) && validateJsonSchema(ArchContextErrorSchema as Schema, error).valid)
      return { status: "unavailable", reason: "backend", code: error.code, ...(typeof error.reasonCode === "string" ? { reasonCode: error.reasonCode } : {}) };
    if (envelope.ok !== true || envelope.error !== undefined || response.exitCode !== 0
      || !validateJsonSchema(ModelSnapshotSchema as unknown as Schema, envelope.data).valid) return invalid;
    const value = envelope.data as ModelSnapshotV1;
    if (value.producerVersion !== ARCHCONTEXT_PRODUCT_VERSION || value.snapshot.source !== selector.source
      || (selector.source === "ref" && value.snapshot.source === "ref" && value.snapshot.commitSha.toLowerCase() !== selector.ref.toLowerCase())) return invalid;
    const profile = value.inputs.filter(input => input.kind === "projection-profile");
    const model = value.inputs.filter(input => input.kind === "model-file");
    if (profile.length !== 1 || profile[0]!.path !== ARCHITECTURE_DOCS_PROJECTION_MANIFEST_PATH
      || profile[0]!.modelFileDigest !== null || ((profile[0]!.contentDigest === null) !== (profile[0]!.presence === "missing"))
      || (profile[0]!.presence === "missing" && value.validationProfile !== "default")
      || model.some(input => input.presence !== "present" || input.contentDigest === null || input.modelFileDigest === null)
      || value.inputs.some((input, i) => i > 0 && value.inputs[i-1]!.path >= input.path)) return invalid;
    if (modelDigestFromFileDigests(model.map(input => ({ path: input.path, digest: input.modelFileDigest! }))) !== value.modelDigest
      || modelSnapshotInputDigest(value) !== value.inputDigest) return invalid;
    if (value.valid !== (value.modelValid && value.graphValid === true)
      || value.modelValid !== (value.graphValid !== null)
      || (value.valid ? value.issueCount !== 0 : value.issueCount === 0)
      || (value.valid ? value.resolutions.length !== paths.length || value.resolutions.some((item, index) => item.path !== paths[index]) : value.resolutions.length !== 0)) return invalid;
    return { status: "observed", value };
  } catch { return invalid; }
}

/** A stateless synchronous read; the supplied transport owns process lifetime and authorization. */
export function readModelSnapshotSync(transport: StatelessReadTransportSync, selector: NativeContextSelector, paths: readonly string[] = []): ModelSnapshotReadResult {
  if (!isImmutableSelector(selector) || !isModelSnapshotOwnerBatch(paths)) return { status: "unavailable", reason: "invalid-selector" };
  let response: { stdout: string; exitCode: number };
  try { response = transport.run(modelSnapshotReadRequest(selector, paths)); }
  catch { return { status: "unavailable", reason: "transport" }; }
  return decodeModelSnapshotRead(selector, paths, response);
}

/** Current complete accepted observation only, from the same trusted project transport.
 * Rejected and unavailable are never equivalent to a prior acceptable observation.
 * Equality concerns only model/source/version identity, not query paths or ownership result sets.
 * Cache ownership results separately by exact ordered requested paths; do not reuse one query for another.
 */
export function sameModelObservation(a: ModelSnapshotReadResult, b: ModelSnapshotReadResult): boolean {
  return a.status === "observed" && b.status === "observed" && a.value.valid && b.value.valid
    && a.value.inputDigest === b.value.inputDigest;
}
