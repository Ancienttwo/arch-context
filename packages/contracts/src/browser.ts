/** Browser-safe protocol values. No runtime schema, validator, Node APIs or transport. */

/**
 * `cycle` is one bidirectional module pair; `residual-cycle` is a strongly connected component that
 * survives cutting the thin direction of every pair (ADR-0046).
 */
export const REFACTOR_OBSERVATION_KINDS = [
  "co-change-coupling",
  "cycle",
  "direction-violation",
  "entrypoint-bypass",
  "evidence-gap",
  "low-cohesion-god-file",
  "ownership-ambiguous",
  "residual-cycle",
  "undeclared-footprint",
  "unowned-paths",
  "unstable-dependency"
] as const;

export const REFACTOR_DETECTOR_EXTRA_KINDS = [
  "component-cycle",
  "dead-public-export",
  "file-cycle",
  "god-file",
  "purity-violation",
  "shotgun-surgery-hotspot",
  "undeclared-dependency"
] as const;

/** The six human statuses. `open` is a machine status and is never a decision. */
export const REFACTOR_DECISION_STATUSES = ["acknowledged", "accepted", "deferred", "rejected", "resolved", "waived"] as const;

export const ALL_REFACTOR_DECISION_KINDS = [
  ...REFACTOR_OBSERVATION_KINDS,
  ...REFACTOR_DETECTOR_EXTRA_KINDS
].sort() as readonly (
  | (typeof REFACTOR_OBSERVATION_KINDS)[number]
  | (typeof REFACTOR_DETECTOR_EXTRA_KINDS)[number]
)[];

export const INTENT_SEVERITIES = ["notice", "warning", "error", "critical"] as const;

export const DRIFT_LIGHTS = ["green", "yellow", "red"] as const;

export const DRIFT_FINDING_KINDS = [
  "intent-forbidden-runtime-import",
  "layer-direction",
  "new-cycle",
  "flow-contract-break",
  "projection-stale",
  "model-parse-failure"
] as const;

export const DRIFT_VISUAL_LENS_KINDS = ["topology", "layers", "sequence"] as const;

export const DRIFT_COMPARISON_SCOPES = [
  "base-to-worktree",
  "head-to-worktree",
  "changed-paths",
  "repository"
] as const;

export const PROJECTION_WRITER_DEFAULT_BRANCH = "archctx/projection";

export const NATIVE_CONTEXT_SCHEMA_VERSION = "archcontext.native-context-export/v2" as const;

export const NATIVE_CONTEXT_PROFILE = "repo-harness/v1" as const;

export const REF_IMPACT_BATCH_UNAVAILABLE_REASONS = [
  "batch-response-bytes",
  "head-ref-unavailable",
  "base-ref-unavailable",
  "diff-limit-exceeded",
  "model-invalid",
  "path-invalid",
  "worktree-error"
] as const;

export const ARCHCTX_CAPABILITIES_SCHEMA_VERSION = "archcontext.capabilities/v1" as const;

/**
 * Multi-worktree built-in code facts store seeding contract (#641), decoupled from `archctx sync`
 * (architecture documentation projection).
 */
export const INDEX_SEED_SCHEMA_VERSION = "archcontext.index-seed/v1" as const;

export type { NativeContextExportV2, NativeContextSnapshot, NativeContextInput } from "./native-context";

export type { Json, JsonEnvelope } from "./schema";
