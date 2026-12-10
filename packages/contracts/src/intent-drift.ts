import { digestJson, type Json } from "./schema";
import {
  BoundedStringSchema,
  Const,
  CountSchema,
  JsonValueSchema,
  NonEmptyStringSchema,
  NullableType,
  PositiveIntSchema,
  RecordOf,
  RepoPathSchema,
  SchemaDocument,
  Sha256DigestSchema,
  StrictObject,
  StringEnum,
  Type,
  UniqueStringArray,
  type Static
} from "./schema-kit";

export const INTENT_PROFILE_SCHEMA_VERSION = "archcontext.intent-profile/v1" as const;
export const CONTRACT_DRIFT_PACKET_SCHEMA_VERSION = "archcontext.contract-drift-packet/v1" as const;

export const INTENT_SOURCE_KINDS = ["builtin", "repo-custom"] as const;
export type IntentSourceKind = (typeof INTENT_SOURCE_KINDS)[number];

export const INTENT_INVARIANT_KINDS = [
  "layer_direction",
  "forbid_cross_capability_internal_import",
  "require_explicit_entrypoint",
  "forbid_io_in_pure_core",
  "require_contract_schema_update"
] as const;
export type IntentInvariantKind = (typeof INTENT_INVARIANT_KINDS)[number];

export const INTENT_SEVERITIES = ["notice", "warning", "error", "critical"] as const;
export type IntentSeverity = (typeof INTENT_SEVERITIES)[number];

export const DRIFT_VERDICTS = ["clean", "drift_detected"] as const;
export type DriftVerdict = (typeof DRIFT_VERDICTS)[number];

export const DRIFT_LIGHTS = ["green", "yellow", "red"] as const;
export type DriftLight = (typeof DRIFT_LIGHTS)[number];

export const DRIFT_VISUAL_LENS_KINDS = ["mermaid_flow", "ast_relation"] as const;
export type DriftVisualLensKind = (typeof DRIFT_VISUAL_LENS_KINDS)[number];

export const INTENT_PROFILE_ID_PATTERN = "^[a-z][a-z0-9-]*(?:\\.[a-z][a-z0-9-]*)+$";
export const DRIFT_ID_PATTERN = "^drift\\.[a-f0-9]{16}$";

export const IntentInvariantSchema = StrictObject({
  id: BoundedStringSchema,
  kind: StringEnum(INTENT_INVARIANT_KINDS),
  severity: StringEnum(INTENT_SEVERITIES),
  title: BoundedStringSchema,
  description: BoundedStringSchema,
  parameters: Type.Optional(RecordOf(JsonValueSchema))
});
export type IntentInvariantV1 = Static<typeof IntentInvariantSchema>;

export const IntentAgentTemplateSchema = StrictObject({
  directive: BoundedStringSchema,
  verificationCommand: BoundedStringSchema
});

export const IntentHumanTemplateSchema = StrictObject({
  summary: BoundedStringSchema,
  rationale: BoundedStringSchema,
  tradeOff: BoundedStringSchema
});

export const IntentRemediationOverrideSchema = StrictObject({
  agent: Type.Optional(
    StrictObject({
      directive: Type.Optional(BoundedStringSchema),
      verificationCommand: Type.Optional(BoundedStringSchema)
    })
  ),
  human: Type.Optional(
    StrictObject({
      summary: Type.Optional(BoundedStringSchema),
      rationale: Type.Optional(BoundedStringSchema),
      tradeOff: Type.Optional(BoundedStringSchema)
    })
  )
});

export const IntentProfileBodySchema = StrictObject({
  schemaVersion: Const(INTENT_PROFILE_SCHEMA_VERSION),
  id: Type.String({ pattern: INTENT_PROFILE_ID_PATTERN }),
  title: BoundedStringSchema,
  description: BoundedStringSchema,
  sourceKind: StringEnum(INTENT_SOURCE_KINDS),
  appliesTo: StrictObject({
    nodeKinds: UniqueStringArray(NonEmptyStringSchema),
    layers: UniqueStringArray(NonEmptyStringSchema),
    pathGlobs: UniqueStringArray(RepoPathSchema),
    negativePathGlobs: Type.Optional(UniqueStringArray(RepoPathSchema))
  }),
  invariants: Type.Array(IntentInvariantSchema, { minItems: 1 }),
  remediationTemplates: StrictObject({
    agent: IntentAgentTemplateSchema,
    human: IntentHumanTemplateSchema,
    byInvariant: Type.Optional(RecordOf(IntentRemediationOverrideSchema))
  })
});

export const IntentProfileV1Schema = SchemaDocument({
  $id: "https://archcontext.dev/schemas/repo/intent-profile.schema.json",
  title: "IntentProfileV1",
  description: "Declarative architectural intent profile compiled into structural invariants and agent/human guidance.",
  schema: IntentProfileBodySchema
});
export type IntentProfileV1 = Static<typeof IntentProfileV1Schema>;

export const ContractDriftLocationSchema = StrictObject({
  file: RepoPathSchema,
  lineStart: PositiveIntSchema,
  lineEnd: PositiveIntSchema,
  hunkHeader: BoundedStringSchema,
  symbol: Type.Optional(BoundedStringSchema)
});
export type ContractDriftLocationV1 = Static<typeof ContractDriftLocationSchema>;

export const ContractDriftDiffSliceSchema = StrictObject({
  hunkHeader: BoundedStringSchema,
  addedLines: Type.Array(PositiveIntSchema),
  removedLines: Type.Array(PositiveIntSchema),
  offendingSpecifiers: UniqueStringArray(BoundedStringSchema),
  offendingSymbols: UniqueStringArray(BoundedStringSchema),
  changeSummary: BoundedStringSchema
});
export type ContractDriftDiffSliceV1 = Static<typeof ContractDriftDiffSliceSchema>;

export const ContractDriftViolatedIntentSchema = StrictObject({
  profileId: Type.String({ pattern: INTENT_PROFILE_ID_PATTERN }),
  rule: BoundedStringSchema,
  description: BoundedStringSchema
});

export const ContractDriftAgentPayloadSchema = StrictObject({
  directive: BoundedStringSchema,
  targetPaths: UniqueStringArray(RepoPathSchema),
  verificationCommand: BoundedStringSchema
});

export const ContractDriftHumanPayloadSchema = StrictObject({
  summary: BoundedStringSchema,
  rationale: BoundedStringSchema,
  tradeOff: BoundedStringSchema
});

export const ContractDriftVisualLensSchema = StrictObject({
  kind: StringEnum(DRIFT_VISUAL_LENS_KINDS),
  diagram: Type.String({ minLength: 1, maxLength: 4096 })
});

export const ContractDriftItemSchema = StrictObject({
  driftId: Type.String({ pattern: DRIFT_ID_PATTERN }),
  profileId: Type.String({ pattern: INTENT_PROFILE_ID_PATTERN }),
  invariantId: BoundedStringSchema,
  invariantKind: StringEnum(INTENT_INVARIANT_KINDS),
  severity: StringEnum(INTENT_SEVERITIES),
  blocking: Type.Boolean(),
  affectedNodeIds: UniqueStringArray(NonEmptyStringSchema),
  location: ContractDriftLocationSchema,
  diffSlice: ContractDriftDiffSliceSchema,
  violatedIntent: ContractDriftViolatedIntentSchema,
  forAgent: ContractDriftAgentPayloadSchema,
  forHuman: ContractDriftHumanPayloadSchema,
  visualLens: ContractDriftVisualLensSchema
});
export type ContractDriftItemV1 = Static<typeof ContractDriftItemSchema>;

export const ContractDriftSummarySchema = StrictObject({
  total: CountSchema,
  blocking: CountSchema,
  warning: CountSchema,
  notice: CountSchema,
  filesEvaluated: CountSchema,
  hunksEvaluated: CountSchema
});

export const ContractDriftScopeSchema = StrictObject({
  kind: StringEnum(["changed-paths", "diff", "repository"] as const),
  paths: UniqueStringArray(RepoPathSchema),
  baseRef: NullableType("string", { minLength: 1 }),
  comparisonMode: StringEnum(["head-to-worktree", "base-to-worktree", "changed-paths"] as const)
});

export const ContractDriftPacketBodySchema = StrictObject({
  schemaVersion: Const(CONTRACT_DRIFT_PACKET_SCHEMA_VERSION),
  scope: ContractDriftScopeSchema,
  profilesApplied: UniqueStringArray(Type.String({ pattern: INTENT_PROFILE_ID_PATTERN })),
  verdict: StringEnum(DRIFT_VERDICTS),
  light: StringEnum(DRIFT_LIGHTS),
  summary: ContractDriftSummarySchema,
  items: Type.Array(ContractDriftItemSchema),
  packetDigest: Sha256DigestSchema
});

export const ContractDriftPacketV1Schema = SchemaDocument({
  $id: "https://archcontext.dev/schemas/runtime/contract-drift-packet.schema.json",
  title: "ContractDriftPacketV1",
  description: "Incremental diff-attributed contract drift diagnostic packet with agent/human remediation and Mermaid visual lens.",
  schema: ContractDriftPacketBodySchema
});
export type ContractDriftPacketV1 = Static<typeof ContractDriftPacketV1Schema>;

export function contractDriftItemId(input: {
  profileId: string;
  invariantId: string;
  file: string;
  lineStart: number;
  lineEnd: number;
  offendingSpecifiers: readonly string[];
  offendingSymbols: readonly string[];
}): string {
  const digest = digestJson({
    profileId: input.profileId,
    invariantId: input.invariantId,
    file: input.file,
    lineStart: input.lineStart,
    lineEnd: input.lineEnd,
    offendingSpecifiers: [...input.offendingSpecifiers].sort(),
    offendingSymbols: [...input.offendingSymbols].sort()
  } as unknown as Json);
  return `drift.${digest.slice("sha256:".length, "sha256:".length + 16)}`;
}

export function contractDriftPacketDigest(packet: Omit<ContractDriftPacketV1, "packetDigest">): string {
  return digestJson(packet as unknown as Json);
}

export function contractDriftPacketIssues(packet: ContractDriftPacketV1): string[] {
  const issues: string[] = [];
  if (packet.schemaVersion !== CONTRACT_DRIFT_PACKET_SCHEMA_VERSION) {
    issues.push("unsupported schemaVersion");
  }
  const { packetDigest, ...body } = packet;
  if (packetDigest !== contractDriftPacketDigest(body)) {
    issues.push("packetDigest must bind the packet body");
  }
  const blocking = packet.items.filter((item) => item.blocking).length;
  const warning = packet.items.filter((item) => !item.blocking && item.severity === "warning").length;
  const notice = packet.items.filter((item) => !item.blocking && item.severity === "notice").length;
  if (packet.summary.total !== packet.items.length || packet.summary.blocking !== blocking || packet.summary.warning !== warning || packet.summary.notice !== notice) {
    issues.push("summary counts must match items");
  }
  const expectedVerdict: DriftVerdict = packet.items.length === 0 ? "clean" : "drift_detected";
  if (packet.verdict !== expectedVerdict) {
    issues.push("verdict must reflect item count");
  }
  const expectedLight: DriftLight = blocking > 0 ? "red" : packet.items.length > 0 ? "yellow" : "green";
  if (packet.light !== expectedLight) {
    issues.push("light must reflect blocking and advisory items");
  }
  const seenIds = new Set<string>();
  for (const item of packet.items) {
    if (seenIds.has(item.driftId)) issues.push(`duplicate driftId ${item.driftId}`);
    seenIds.add(item.driftId);
    const serialized = JSON.stringify({ diffSlice: item.diffSlice, visualLens: item.visualLens, forAgent: item.forAgent, forHuman: item.forHuman });
    if (serialized.includes("diff --git") || serialized.includes("--- a/") || serialized.includes("+++ b/")) {
      issues.push(`item ${item.driftId} must not contain raw diff headers`);
    }
  }
  return issues;
}
