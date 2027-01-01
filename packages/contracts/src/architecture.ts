import { isCanonicalRepoRelativePosixPath } from "./schema";
import {
  Const,
  CountSchema,
  NonEmptyStringSchema,
  PositiveIntSchema,
  RawEnum,
  SchemaDocument,
  StrictObject,
  Type,
  UniqueStringArray,
  type Static
} from "./schema-kit";

export interface ArchitectureSinkSelectorV2 {
  id: string;
  path: string;
  symbol: string;
}

export interface ArchitectureEntrypointSymbolV2 {
  name: string;
  sinks: ArchitectureSinkSelectorV2[];
}

export interface ArchitectureEntrypointV2 {
  id: string;
  path: string;
  symbols: ArchitectureEntrypointSymbolV2[];
}

/** Generated outputs and producers are literal paths, not arbitrary ignored-tree selectors. */
export function isGeneratedModulePath(path: unknown): path is string {
  return typeof path === "string" && isCanonicalRepoRelativePosixPath(path) && !/[:*?\[\]{}!<>|"]/.test(path) && !/[. ](?:\/|$)/.test(path)
    && !path.split("/").some(part => part.startsWith(".") || part === "node_modules");
}

export interface ArchitectureNodeSourceV2 {
  include?: string[];
  exclude?: string[];
  entrypoints?: ArchitectureEntrypointV2[];
  /** Exact generated runtime module and tracked build producer; not source inventory. */
  generatedModules?: Array<{ output: string; producer: string }>;
}

export interface ArchitectureFlowEvidenceSelectorV1 {
  entrypointId: string;
  sourceSymbol: string;
  sinkId: string;
}

export interface ArchitectureFlowParticipantV1 {
  id: string;
  nodeId: string;
}

export interface ArchitectureFlowStepV1 {
  id: string;
  from: string;
  to: string;
  label: string;
  evidence: ArchitectureFlowEvidenceSelectorV1;
}

export interface ArchitectureFlowOutcomeV1 {
  id: string;
  kind: "success" | "error";
  label: string;
  steps: ArchitectureFlowStepV1[];
  terminal: {
    participant: string;
    label: string;
  };
}

export type ArchitectureFlowV1 = ArchitectureRequiredFlowV1 | ArchitectureNotApplicableFlowV1;

interface ArchitectureFlowBaseV1 {
  schemaVersion: "archcontext.flow/v1";
  id: string;
  capabilityId: string;
  name: string;
}

export interface ArchitectureRequiredFlowV1 extends ArchitectureFlowBaseV1 {
  applicability: "required";
  participants: ArchitectureFlowParticipantV1[];
  steps: ArchitectureFlowStepV1[];
  outcomes: ArchitectureFlowOutcomeV1[];
}

export interface ArchitectureNotApplicableFlowV1 extends ArchitectureFlowBaseV1 {
  applicability: "not-applicable";
  rationale: string;
}

/**
 * A `forbid-dependency` constraint (`archcontext.constraint/v1`), narrowed to the fields the
 * dependency gate evaluates. A scoped file cannot import into a forbidden target subtree
 * unless every target file owner belongs to an explicitly allowed descendant subtree.
 */
export interface DependencyConstraintV1 {
  id: string;
  severity: "error" | "warning";
  scope: { nodes: string[] };
  rule: { type: "forbid-dependency"; targets: string[]; allowedTargets?: string[] } | { type: "layer-direction"; layers: string[] };
  rationale: string;
}

export const DEPENDENCY_CONSTRAINT_STATUSES = ["not-applicable", "pass", "undetermined", "violated"] as const;
export type DependencyConstraintStatus = (typeof DEPENDENCY_CONSTRAINT_STATUSES)[number];

/**
 * Why a dependency result is not a complete observation: no index answered, the index attested
 * to a different worktree, the index holds more import nodes than the configured read limit
 * (`code-facts-import-limit`), the read came back shorter than the population the index reported
 * (`code-facts-truncated`), a constrained file carries a repository-local import that resolved to
 * no file, or the workspace package map could not be read, so no bare workspace specifier could
 * be resolved. `forbid-target-unowned` means an import subject to a `forbid-dependency` rule
 * with `allowedTargets` resolved to a file without an owner.
 */
export const DEPENDENCY_CONSTRAINT_REASON_CODES = [
  "code-facts-import-limit",
  "code-facts-stale",
  "code-facts-truncated",
  "code-facts-unavailable",
  "unresolved-import",
  "layer-endpoint-unclassified",
  "forbid-target-unowned",
  "workspace-resolution-failed"
] as const;
export type DependencyConstraintReasonCode = (typeof DEPENDENCY_CONSTRAINT_REASON_CODES)[number];

export interface DependencyConstraintViolationV1 {
  constraintId: string;
  fromPath: string;
  toPath: string;
  fromNode: string;
  toNode: string;
  fromLayer?: string;
  toLayer?: string;
  severity: "error" | "warning";
}

/**
 * Resolved imports between two layers of one `layer-direction` constraint. An import counts only
 * when every owner of each endpoint carries one shared layer listed in `rule.layers`.
 */
export interface DependencyLayerEdgeV1 {
  constraintId: string;
  fromLayer: string;
  toLayer: string;
  imports: number;
}

export interface GeneratedModuleBuildObservationV1 {
  schemaVersion: "archcontext.generated-module-build/v1";
  output: string;
  producer: string;
  sourceDigest: string;
  outputDigest: string;
}

export interface DependencyConstraintEvaluationV1 {
  schemaVersion: "archcontext.dependency-constraint-evaluation/v1";
  status: DependencyConstraintStatus;
  /** `complete` only when an index attested to the evaluated worktree and was not truncated. */
  coverage: "complete" | "partial" | "unknown";
  reasonCodes: DependencyConstraintReasonCode[];
  constraintIds: string[];
  /** Import observations the evaluation read; zero when the index did not attest to this tree. */
  importEdgeCount: number;
  /** Repository-local specifiers from constrained files that resolved to no file. */
  unresolvedImports: { from: string; specifier: string }[];
  violations: DependencyConstraintViolationV1[];
  /**
   * Present only with a `layer-direction` constraint, status `pass` or `violated`, and `complete`
   * coverage; one row per `(constraintId, fromLayer, toLayer)`, sorted by those keys.
   */
  layerEdges?: DependencyLayerEdgeV1[];
  /** Locally verified build observations used to resolve exact ignored module imports. */
  generatedModuleObservations?: GeneratedModuleBuildObservationV1[];
}

/**
 * The closed `failOn` vocabulary of `.archcontext/policies/review.yaml`. A review finding in one
 * of these categories blocks only when its category is listed; findings outside the vocabulary
 * are never affected by the policy.
 */
export const REVIEW_FAIL_ON_CATEGORIES = [
  "incomplete-intervention",
  "invalid-schema",
  "prohibited-dependency",
  "stale-context",
  "unjustified-compatibility"
] as const;
export type ReviewFailOnCategory = (typeof REVIEW_FAIL_ON_CATEGORIES)[number];

/**
 * The effective review policy. An error in a category missing from `failOn` is downgraded to a
 * warning, with one exception: the task-snapshot HEAD-mismatch `stale-context` finding always stays
 * an error, because a stale snapshot skips every other review gate.
 */
export interface ReviewPolicyV1 {
  failOn: ReviewFailOnCategory[];
  /** `default` when the policy file is missing or invalid in any way: every category blocks. */
  source: "policy-file" | "default";
}

export const DependencyConstraintEvaluationBodySchema = StrictObject(
  {
    schemaVersion: Const("archcontext.dependency-constraint-evaluation/v1"),
    status: RawEnum(DEPENDENCY_CONSTRAINT_STATUSES),
    coverage: RawEnum(["complete", "partial", "unknown"] as const, {
      description: "`complete` only when an index attested to the evaluated worktree and was not truncated."
    }),
    reasonCodes: UniqueStringArray(RawEnum(DEPENDENCY_CONSTRAINT_REASON_CODES), {
      description: "Why a result is not a complete observation, sorted."
    }),
    constraintIds: Type.Array(NonEmptyStringSchema, {
      description: "The constraints this evaluation covered, in declaration order."
    }),
    importEdgeCount: Type.Integer({
      minimum: 0,
      description: "Import observations the evaluation read; zero when the index did not attest to this tree."
    }),
    unresolvedImports: Type.Array(
      StrictObject({
        from: NonEmptyStringSchema,
        specifier: NonEmptyStringSchema
      }),
      {
        description: "Repository-local specifiers from constrained files that resolved to no file."
      }
    ),
    violations: Type.Array(
      StrictObject({
        constraintId: NonEmptyStringSchema,
        fromPath: NonEmptyStringSchema,
        toPath: NonEmptyStringSchema,
        fromNode: NonEmptyStringSchema,
        toNode: NonEmptyStringSchema,
        fromLayer: Type.Optional(NonEmptyStringSchema),
        toLayer: Type.Optional(NonEmptyStringSchema),
        severity: RawEnum(["error", "warning"] as const)
      }),
      {
        description: "One record per (constraint, from path, to path), sorted by those keys."
      }
    ),
    layerEdges: Type.Optional(
      Type.Array(
        StrictObject({
          constraintId: NonEmptyStringSchema,
          fromLayer: NonEmptyStringSchema,
          toLayer: NonEmptyStringSchema,
          imports: PositiveIntSchema
        }),
        {
          description:
            "Resolved imports between two layers of one `layer-direction` constraint. An import counts only when every owner of each endpoint carries one shared layer listed in the rule. Present only with a `layer-direction` constraint, `status` `pass` or `violated`, and `coverage` `complete`; otherwise absent. When present it may be an empty list, and it is sorted by `(constraintId, fromLayer, toLayer)`."
        }
      )
    ),
    generatedModuleObservations: Type.Optional(Type.Array(StrictObject({
      schemaVersion: Const("archcontext.generated-module-build/v1"),
      output: NonEmptyStringSchema,
      producer: NonEmptyStringSchema,
      sourceDigest: Type.String({ pattern: "^sha256:[a-f0-9]{64}$" }),
      outputDigest: Type.String({ pattern: "^sha256:[a-f0-9]{64}$" })
    }), { description: "Verified local build observations used to resolve exact generated module imports; not source index facts or signed build attestations." })),
    warnings: Type.Array(NonEmptyStringSchema, {
      description:
        "Declaration-reader warnings, such as an unsupported rule. Every unevaluated constraint type produces one, because a validated constraint is not proof that its rule was evaluated."
    })
  },
  {
    allOf: [
      {
        description: "The layer edges are an observation, so they exist only for a settled verdict over complete coverage.",
        if: { required: ["layerEdges"] },
        then: {
          properties: {
            status: { enum: ["pass", "violated"] },
            coverage: { const: "complete" }
          }
        }
      }
    ]
  }
);

export const DependencyConstraintEvaluationSchema = SchemaDocument({
  $id: "https://archcontext.dev/schemas/runtime/dependency-constraint-evaluation.schema.json",
  title: "DependencyConstraintEvaluationV1",
  description:
    "The data of `archctx constraints check`: a read-only evaluation of the model's dependency constraints against observed import edges. `warnings` is added by the constraints-check command from the declaration reader, so it is not part of the evaluator's own type. Without code facts that attest to the measured tree, the evaluation still answers, but `coverage` is not `complete` and the import observations are dropped rather than reported as facts about some other tree.",
  schema: DependencyConstraintEvaluationBodySchema
});

export type DependencyConstraintEvaluationReportV1 = Static<typeof DependencyConstraintEvaluationSchema>;

