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
  decodeWithSchema,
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

export const DRIFT_LIGHTS = ["green", "yellow", "red"] as const;
export type DriftLight = (typeof DRIFT_LIGHTS)[number];

export const DRIFT_FINDING_KINDS = [
  "intent-forbidden-runtime-import",
  "layer-direction",
  "new-cycle",
  "flow-contract-break",
  "projection-stale",
  "model-parse-failure"
] as const;
export type DriftFindingKind = (typeof DRIFT_FINDING_KINDS)[number];

export const DRIFT_VISUAL_LENS_KINDS = ["topology", "layers", "sequence"] as const;
export type DriftVisualLensKind = (typeof DRIFT_VISUAL_LENS_KINDS)[number];

export const DRIFT_COMPARISON_SCOPES = [
  "base-to-worktree",
  "head-to-worktree",
  "changed-paths",
  "repository"
] as const;
export type DriftComparisonScope = (typeof DRIFT_COMPARISON_SCOPES)[number];

export const INTENT_PROFILE_ID_PATTERN = "^[a-z][a-z0-9-]*(?:[.-][a-z0-9-]+)*$";
const IntentProfileIdSchema = Type.String({ pattern: INTENT_PROFILE_ID_PATTERN });
const DriftFindingIdSchema = Type.String({ pattern: "^drift_[a-f0-9]{16}$" });

export const IntentInvariantSchema = StrictObject({
  id: BoundedStringSchema,
  kind: StringEnum(INTENT_INVARIANT_KINDS),
  severity: StringEnum(INTENT_SEVERITIES),
  title: BoundedStringSchema,
  description: BoundedStringSchema,
  parameters: Type.Optional(RecordOf(JsonValueSchema))
});
export type IntentInvariantV1 = Static<typeof IntentInvariantSchema>;

export const IntentProfileRemediationOverrideSchema = StrictObject({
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

export const IntentProfileV1Schema = SchemaDocument({
  $id: "https://archcontext.dev/schemas/repo/intent-profile.schema.json",
  title: "IntentProfileV1",
  description: "Declarative architectural intent profile compiled into structural invariants and agent/human guidance.",
  schema: StrictObject({
    schemaVersion: Const(INTENT_PROFILE_SCHEMA_VERSION),
    id: IntentProfileIdSchema,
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
      agent: StrictObject({
        directive: BoundedStringSchema,
        verificationCommand: BoundedStringSchema
      }),
      human: StrictObject({
        summary: BoundedStringSchema,
        rationale: BoundedStringSchema,
        tradeOff: BoundedStringSchema
      }),
      byInvariant: Type.Optional(RecordOf(IntentProfileRemediationOverrideSchema))
    })
  })
});
export type IntentProfileV1 = Static<typeof IntentProfileV1Schema>;

export const ActiveIntentSummarySchema = StrictObject({
  id: IntentProfileIdSchema,
  title: BoundedStringSchema
});
export type ActiveIntentSummaryV1 = Static<typeof ActiveIntentSummarySchema>;

export const ContractDriftFindingSchema = StrictObject({
  id: DriftFindingIdSchema,
  kind: StringEnum(DRIFT_FINDING_KINDS),
  visualLens: StringEnum(DRIFT_VISUAL_LENS_KINDS),
  affectedNodes: UniqueStringArray(NonEmptyStringSchema),
  diffAttribution: StrictObject({
    file: RepoPathSchema,
    addedLines: Type.Array(PositiveIntSchema),
    offendingSpecifier: NullableType("string", { minLength: 1, maxLength: 1024 })
  }),
  blastRadius: StrictObject({
    upstreamCallers: UniqueStringArray(NonEmptyStringSchema),
    downstreamTargets: UniqueStringArray(NonEmptyStringSchema)
  }),
  humanSummary: BoundedStringSchema,
  agentRepairDirective: StrictObject({
    why: BoundedStringSchema,
    howToFix: BoundedStringSchema,
    verifyCommand: BoundedStringSchema
  }),
  profileId: Type.Optional(IntentProfileIdSchema),
  invariantId: Type.Optional(BoundedStringSchema),
  severity: Type.Optional(StringEnum(INTENT_SEVERITIES))
});
export type ContractDriftFindingV1 = Static<typeof ContractDriftFindingSchema>;

export const ContractDriftPacketV1Schema = SchemaDocument({
  $id: "https://archcontext.dev/schemas/runtime/contract-drift-packet.schema.json",
  title: "ContractDriftPacketV1",
  description: "Incremental diff-attributed contract drift diagnostic packet with visual lens, blast radius, and agent/human repair directives.",
  schema: StrictObject({
    schemaVersion: Const(CONTRACT_DRIFT_PACKET_SCHEMA_VERSION),
    repositoryId: NonEmptyStringSchema,
    worktreePath: NonEmptyStringSchema,
    baseSha: NonEmptyStringSchema,
    headSha: NonEmptyStringSchema,
    measurement: StringEnum(["evaluated", "unconfigured", "unavailable"] as const),
    light: StringEnum(DRIFT_LIGHTS),
    autoExtinguishReady: Type.Boolean(),
    activeIntents: Type.Array(ActiveIntentSummarySchema),
    blockers: Type.Array(ContractDriftFindingSchema),
    advisories: Type.Array(ContractDriftFindingSchema),
    provenance: StrictObject({
      comparisonScope: StringEnum(DRIFT_COMPARISON_SCOPES),
      projectionFresh: Type.Boolean(),
      filesEvaluated: CountSchema,
      hunksEvaluated: CountSchema
    }),
    packetDigest: Sha256DigestSchema
  })
});
export type ContractDriftPacketV1 = Static<typeof ContractDriftPacketV1Schema>;

export function contractDriftFindingId(parts: {
  profileId: string;
  invariantId: string;
  kind: DriftFindingKind;
  file: string;
  addedLines: readonly number[];
  offendingSpecifier: string | null;
}): string {
  const hash = digestJson(parts as unknown as Json).replace(/^sha256:/, "").slice(0, 16);
  return `drift_${hash}`;
}

export function contractDriftPacketDigest(packet: Omit<ContractDriftPacketV1, "packetDigest">): string {
  return digestJson(packet as unknown as Json);
}

export function contractDriftVerdict(
  evidence: Pick<ContractDriftPacketV1, "activeIntents" | "blockers" | "advisories" | "provenance">
): Pick<ContractDriftPacketV1, "measurement" | "light" | "autoExtinguishReady"> {
  const { activeIntents, blockers, advisories, provenance } = evidence;
  const measurement = blockers.some(item => item.kind === "model-parse-failure")
    ? "unavailable"
    : activeIntents.length === 0 ? "unconfigured" : "evaluated";
  const autoExtinguishReady = measurement === "evaluated" && blockers.length === 0 && provenance.projectionFresh;
  const light = blockers.length > 0 ? "red" : !autoExtinguishReady || advisories.length > 0 ? "yellow" : "green";
  return { measurement, light, autoExtinguishReady };
}

export function contractDriftPacketIssues(packet: ContractDriftPacketV1): string[] {
  const issues: string[] = [];
  if (packet.schemaVersion !== CONTRACT_DRIFT_PACKET_SCHEMA_VERSION) {
    issues.push(`unsupported schemaVersion ${String(packet.schemaVersion)}`);
  }
  const { packetDigest, ...body } = packet;
  if (packetDigest !== contractDriftPacketDigest(body)) {
    issues.push("packetDigest must bind ContractDriftPacketV1 body");
  }
  const expected = contractDriftVerdict(packet);
  if (packet.measurement !== expected.measurement) {
    issues.push(`measurement must equal ${expected.measurement}, received ${packet.measurement}`);
  }
  if (packet.light !== expected.light) {
    issues.push(`light must equal ${expected.light}, received ${packet.light}`);
  }
  if (packet.autoExtinguishReady !== expected.autoExtinguishReady) {
    issues.push(`autoExtinguishReady must equal ${String(expected.autoExtinguishReady)}`);
  }
  const checkSortedUnique = (label: string, values: readonly string[]) => {
    for (let index = 1; index < values.length; index += 1) {
      if (values[index]! <= values[index - 1]!) {
        issues.push(`${label} must be sorted and unique`);
        break;
      }
    }
  };
  checkSortedUnique(
    "activeIntents",
    packet.activeIntents.map((intent) => intent.id)
  );
  checkSortedUnique(
    "blockers",
    packet.blockers.map((item) => item.id)
  );
  checkSortedUnique(
    "advisories",
    packet.advisories.map((item) => item.id)
  );
  const checkFinding = (group: string, item: ContractDriftFindingV1) => {
    checkSortedUnique(`${group}.${item.id}.affectedNodes`, item.affectedNodes);
    checkSortedUnique(`${group}.${item.id}.blastRadius.upstreamCallers`, item.blastRadius.upstreamCallers);
    checkSortedUnique(`${group}.${item.id}.blastRadius.downstreamTargets`, item.blastRadius.downstreamTargets);
    for (let i = 1; i < item.diffAttribution.addedLines.length; i += 1) {
      if (item.diffAttribution.addedLines[i]! <= item.diffAttribution.addedLines[i - 1]!) {
        issues.push(`${group}.${item.id}.diffAttribution.addedLines must be strictly increasing`);
        break;
      }
    }
  };
  for (const item of packet.blockers) checkFinding("blockers", item);
  for (const item of packet.advisories) checkFinding("advisories", item);
  return issues;
}


export function decodeIntentProfile(value: unknown): IntentProfileV1 {
  return decodeWithSchema(IntentProfileV1Schema, value, "IntentProfileV1");
}

export function decodeContractDriftPacket(value: unknown): ContractDriftPacketV1 {
  return decodeWithSchema(ContractDriftPacketV1Schema, value, "ContractDriftPacketV1", contractDriftPacketIssues);
}
