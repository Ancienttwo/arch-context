import { digestJson, isRepoRelativePosixPath, type Json } from "./schema";
import { NATIVE_CONTEXT_LIMITS } from "./native-context";
import { NativeContextSnapshotSchema } from "./ref-impact";
import { ResolvePathResultSchema } from "./cli-read";
import { Const, NullableType, OneOf, RawEnum, RepoPathSchema, SchemaDocument, Sha256DigestSchema, StrictObject, StrictSemverSchema, Type, type Static } from "./schema-kit";

export const MODEL_SNAPSHOT_SCHEMA_VERSION = "archcontext.model-snapshot/v1" as const;
const InputSchema = StrictObject({
  path: RepoPathSchema,
  kind: RawEnum(["model-file", "projection-profile"] as const),
  presence: RawEnum(["present", "missing"] as const),
  contentDigest: OneOf([Type.Null(), Sha256DigestSchema]),
  modelFileDigest: OneOf([Type.Null(), Sha256DigestSchema])
});

export const ModelSnapshotSchema = SchemaDocument({
  $id: "https://archctx.repoharness.com/schemas/runtime/model-snapshot.schema.json",
  title: "ModelSnapshotV1",
  description: "One complete stable or immutable model validation and ownership observation; rejected is distinct from unavailable.",
  schema: StrictObject({
    schemaVersion: Const(MODEL_SNAPSHOT_SCHEMA_VERSION),
    producerVersion: StrictSemverSchema,
    snapshot: NativeContextSnapshotSchema,
    completeness: Const("complete"),
    modelDigest: Sha256DigestSchema,
    inputDigest: Sha256DigestSchema,
    inputs: Type.Array(InputSchema),
    validationProfile: RawEnum(["default", "repo-harness/v1"] as const),
    modelValid: Type.Boolean(),
    graphValid: NullableType("boolean"),
    valid: Type.Boolean(),
    issueCount: Type.Integer({ minimum: 0 }),
    resolutions: Type.Array(ResolvePathResultSchema)
  })
});
export type ModelSnapshotV1 = Static<typeof ModelSnapshotSchema>;
export type ModelSnapshotInput = Static<typeof InputSchema>;

/** Canonical historical model digest; UTF-16 path order, as the original validator orders files. */
export function modelDigestFromFileDigests(files: readonly {path: string; digest: string}[]): string {
  return digestJson([...files].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(({path, digest}) => ({path, digest})));
}

/** Identifies the broader validation observation, including source and producer version. */
export function modelSnapshotInputDigest(value: Pick<ModelSnapshotV1, "producerVersion" | "snapshot" | "modelDigest" | "inputs" | "validationProfile">): string {
  return digestJson({ protocol: MODEL_SNAPSHOT_SCHEMA_VERSION, producerVersion: value.producerVersion,
    snapshot: value.snapshot as unknown as Json, modelDigest: value.modelDigest, inputs: value.inputs as unknown as Json, validationProfile: value.validationProfile });
}

/** Ownership queries are lexical, not filesystem reads: the old resolver accepts directory paths
 * ending in a slash. Newline-delimited batch transport excludes control characters and surrounding
 * whitespace from wire entries; no actual filesystem-path validation is relaxed.
 */
export function isModelSnapshotOwnerQuery(path: string): boolean {
  return isRepoRelativePosixPath(path) && !/[\u0000-\u001f\u007f]/.test(path);
}

export function isModelSnapshotOwnerBatch(paths: readonly string[]): boolean {
  if (paths.length > NATIVE_CONTEXT_LIMITS.inputFiles) return false;
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const path of paths) {
    if (!isModelSnapshotOwnerQuery(path) || path.trim() !== path) return false;
    bytes += encoder.encode(path).byteLength + 1;
    if (bytes > NATIVE_CONTEXT_LIMITS.fileBytes) return false;
  }
  return true;
}
