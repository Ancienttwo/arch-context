import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FailureError,
  INTENT_PROFILE_SCHEMA_VERSION,
  IntentProfileV1Schema,
  digestJson,
  validateJsonSchema,
  type IntentInvariantKind,
  type IntentProfileV1,
  type IntentSeverity,
  type Json
} from "@archcontext/contracts";
import { parseJsonOrStableYaml } from "@archcontext/core/architecture-domain";

function isJsonRecord(value: unknown): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const BUILTIN_INTENT_PROFILE_ASSETS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../assets/intent-profiles"
);
export const INTENT_DIRECTORY = ".archcontext/intents" as const;

const PROTECTED_INVARIANT_KINDS = new Set<IntentInvariantKind>([
  "forbid_io_in_pure_core",
  "layer_direction",
  "forbid_cross_capability_internal_import"
]);

const SEVERITY_RANK: Readonly<Record<IntentSeverity, number>> = {
  notice: 0,
  warning: 1,
  error: 2,
  critical: 3
};

const FORBIDDEN_INTENT_KEYS = new Set([
  "command",
  "commands",
  "exec",
  "shell",
  "script",
  "network",
  "http",
  "https",
  "url",
  "webhook",
  "hook",
  "hooks",
  "provider",
  "llm"
]);

export interface CompileIntentProfilesOptions {
  builtInDir?: string;
  includeRepoIntents?: boolean;
}

export interface CompiledForbiddenImportRule {
  profileId: string;
  invariantId: string;
  severity: IntentSeverity;
  pathGlobs: string[];
  negativePathGlobs: string[];
  specifiers: string[];
}

export interface CompiledLayerRule {
  profileId: string;
  invariantId: string;
  severity: IntentSeverity;
  pathGlobs: string[];
  negativePathGlobs: string[];
}

export interface CompiledTopologyConstraint {
  profileId: string;
  invariantId: string;
  kind: "forbid_cross_capability_internal_import" | "require_explicit_entrypoint";
  severity: IntentSeverity;
  pathGlobs: string[];
  negativePathGlobs: string[];
  requireDeclaredRelation: boolean;
}

export interface CompiledContractRule {
  profileId: string;
  invariantId: string;
  severity: IntentSeverity;
  surfacePathGlobs: string[];
  contractPathGlobs: string[];
}

export interface CompiledIntentCatalog {
  schemaVersion: "archcontext.compiled-intent-catalog/v1";
  configured: boolean;
  catalogDigest: string;
  availableBuiltinProfiles: IntentProfileV1[];
  repoProfiles: IntentProfileV1[];
  activeProfiles: IntentProfileV1[];
  forbiddenImports: CompiledForbiddenImportRule[];
  layerRules: CompiledLayerRule[];
  topologyConstraints: CompiledTopologyConstraint[];
  contractRules: CompiledContractRule[];
  prepareGuidanceBullets: string[];
}

export class IntentCatalogLoadError extends FailureError {
  constructor(
    code: "AC_SCHEMA_INVALID" | "AC_POLICY_VIOLATION",
    reasonCode: "intent-profile-unknown" | "intent-profile-invalid" | "intent-override-forbidden",
    details: Record<string, Json> = {}
  ) {
    super(code, reasonCode, details);
    this.name = "IntentCatalogLoadError";
  }
}

/**
 * Returns true when the repository explicitly configures `intent` in `.archcontext/manifest.yaml`
 * or provides custom profile declarations under `.archcontext/intents/`.
 */
export function hasIntentConfiguration(root: string): boolean {
  const intentsDir = resolve(root, INTENT_DIRECTORY);
  if (existsSync(intentsDir)) {
    try {
      const stat = lstatSync(intentsDir);
      if (stat.isDirectory() && readdirSync(intentsDir).some((name) => /\.(ya?ml|json)$/.test(name))) {
        return true;
      }
    } catch {
      return true;
    }
  }
  const manifestPath = resolve(root, ".archcontext/manifest.yaml");
  if (!existsSync(manifestPath)) return false;
  try {
    const manifest = parseJsonOrStableYaml(readFileSync(manifestPath, "utf8"), ".archcontext/manifest.yaml");
    return isJsonRecord(manifest) && manifest.intent !== undefined;
  } catch {
    return false;
  }
}

const builtinIntentProfilesCache = new Map<string, IntentProfileV1[]>();

function readCachedBuiltinIntentProfiles(builtInDir = BUILTIN_INTENT_PROFILE_ASSETS_DIR): readonly IntentProfileV1[] {
  const key = resolve(builtInDir);
  const cached = builtinIntentProfilesCache.get(key);
  if (cached !== undefined) return cached;
  const files = listSafeYamlFiles(key, key);
  const profiles: IntentProfileV1[] = [];
  const seenIds = new Set<string>();
  for (const fullPath of files) {
    const parsed = parseProfileFile(fullPath, relative(key, fullPath).split(sep).join("/"));
    if (parsed.sourceKind !== "builtin") {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", {});
    }
    if (seenIds.has(parsed.id)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", {});
    }
    seenIds.add(parsed.id);
    profiles.push(parsed);
  }
  profiles.sort((left, right) => left.id.localeCompare(right.id));
  builtinIntentProfilesCache.set(key, profiles);
  return profiles;
}

export function loadBuiltinIntentProfiles(builtInDir = BUILTIN_INTENT_PROFILE_ASSETS_DIR): IntentProfileV1[] {
  return readCachedBuiltinIntentProfiles(builtInDir).map((profile) => structuredClone(profile));
}

export function compileIntentProfiles(
  root: string,
  options: CompileIntentProfilesOptions = {}
): CompiledIntentCatalog {
  const repoRoot = resolve(root);
  const builtin = [...readCachedBuiltinIntentProfiles(options.builtInDir)];
  const repoProfiles = options.includeRepoIntents === false ? [] : loadRepoIntentProfiles(repoRoot, builtin);
  const allById = new Map<string, IntentProfileV1>();
  for (const profile of builtin) allById.set(profile.id, profile);
  for (const profile of repoProfiles) allById.set(profile.id, profile);

  const manifestIntent = readManifestIntentConfig(repoRoot);
  const configured = manifestIntent.present || repoProfiles.length > 0;

  let selectedIds: string[];
  if (manifestIntent.profiles !== undefined) {
    selectedIds = [...new Set(manifestIntent.profiles)];
    for (const id of selectedIds) {
      if (!allById.has(id)) {
        throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-unknown", { profileId: id });
      }
    }
  } else if (repoProfiles.length > 0) {
    selectedIds = repoProfiles.map((profile) => profile.id);
  } else {
    selectedIds = [];
  }

  const overrides = manifestIntent.overrides ?? {};
  for (const overrideProfileId of Object.keys(overrides)) {
    if (!allById.has(overrideProfileId)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-unknown", { profileId: overrideProfileId });
    }
  }

  const activeProfiles = selectedIds
    .sort((left, right) => left.localeCompare(right))
    .map((id) => applyProfileOverride(allById.get(id)!, overrides[id]));

  const forbiddenImports: CompiledForbiddenImportRule[] = [];
  const layerRules: CompiledLayerRule[] = [];
  const topologyConstraints: CompiledTopologyConstraint[] = [];
  const contractRules: CompiledContractRule[] = [];
  const prepareGuidanceBullets: string[] = [];

  for (const profile of activeProfiles) {
    const pathGlobs = profile.appliesTo.pathGlobs;
    const negativePathGlobs = profile.appliesTo.negativePathGlobs ?? [];
    for (const invariant of profile.invariants) {
      const params = isJsonRecord(invariant.parameters) ? invariant.parameters : {};
      if (invariant.kind === "forbid_io_in_pure_core") {
        const coreGlobs = stringArrayParam(params.corePathGlobs) ?? pathGlobs;
        const specifiers = stringArrayParam(params.forbiddenSpecifiers) ?? [];
        forbiddenImports.push({
          profileId: profile.id,
          invariantId: invariant.id,
          severity: invariant.severity,
          pathGlobs: coreGlobs,
          negativePathGlobs,
          specifiers
        });
      } else if (invariant.kind === "layer_direction") {
        layerRules.push({
          profileId: profile.id,
          invariantId: invariant.id,
          severity: invariant.severity,
          pathGlobs,
          negativePathGlobs
        });
      } else if (
        invariant.kind === "forbid_cross_capability_internal_import" ||
        invariant.kind === "require_explicit_entrypoint"
      ) {
        topologyConstraints.push({
          profileId: profile.id,
          invariantId: invariant.id,
          kind: invariant.kind,
          severity: invariant.severity,
          pathGlobs,
          negativePathGlobs,
          requireDeclaredRelation: params.requireDeclaredRelation === true
        });
      } else if (invariant.kind === "require_contract_schema_update") {
        contractRules.push({
          profileId: profile.id,
          invariantId: invariant.id,
          severity: invariant.severity,
          surfacePathGlobs: stringArrayParam(params.surfacePathGlobs) ?? pathGlobs,
          contractPathGlobs: stringArrayParam(params.contractPathGlobs) ?? ["packages/contracts/**", "schemas/**"]
        });
      }
      prepareGuidanceBullets.push(
        `[intent:${profile.id}/${invariant.severity}] ${invariant.title}: ${profile.remediationTemplates.agent.directive}`
      );
    }
  }

  const withoutDigest = {
    schemaVersion: "archcontext.compiled-intent-catalog/v1" as const,
    configured,
    availableBuiltinProfiles: builtin,
    repoProfiles,
    activeProfiles,
    forbiddenImports,
    layerRules,
    topologyConstraints,
    contractRules,
    prepareGuidanceBullets
  };
  return {
    ...withoutDigest,
    catalogDigest: digestJson(withoutDigest as unknown as Json)
  };
}

function loadRepoIntentProfiles(root: string, builtin: readonly IntentProfileV1[]): IntentProfileV1[] {
  const intentsDir = resolve(root, INTENT_DIRECTORY);
  if (!existsSync(intentsDir)) return [];
  const stat = lstatSync(intentsDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: INTENT_DIRECTORY });
  }
  const builtinIds = new Set(builtin.map((profile) => profile.id));
  const files = listSafeYamlFiles(intentsDir, root);
  const profiles: IntentProfileV1[] = [];
  const seenIds = new Set<string>();
  for (const fullPath of files) {
    const relPath = relative(root, fullPath).split(sep).join("/");
    const parsed = parseProfileFile(fullPath, relPath);
    if (parsed.sourceKind !== "repo-custom") {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: relPath });
    }
    if (builtinIds.has(parsed.id) || seenIds.has(parsed.id)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: relPath });
    }
    seenIds.add(parsed.id);
    profiles.push(parsed);
  }
  return profiles.sort((left, right) => left.id.localeCompare(right.id));
}

function parseProfileFile(fullPath: string, displayPath: string): IntentProfileV1 {
  let raw: Json;
  try {
    raw = parseJsonOrStableYaml(readFileSync(fullPath, "utf8"), displayPath);
  } catch {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", safeRepoDetails(displayPath));
  }
  if (containsForbiddenIntentKey(raw)) {
    throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", {
      profileId: isJsonRecord(raw) && typeof raw.id === "string" ? raw.id : "unknown"
    });
  }
  const checked = validateJsonSchema(IntentProfileV1Schema as any, raw);
  if (!checked.valid) {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", safeRepoDetails(displayPath));
  }
  const profile = raw as unknown as IntentProfileV1;
  if (profile.schemaVersion !== INTENT_PROFILE_SCHEMA_VERSION) {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", safeRepoDetails(displayPath));
  }
  return profile;
}

interface ManifestIntentConfig {
  present: boolean;
  profiles?: string[];
  overrides?: Record<string, Json>;
}

function readManifestIntentConfig(root: string): ManifestIntentConfig {
  const manifestPath = resolve(root, ".archcontext/manifest.yaml");
  if (!existsSync(manifestPath)) return { present: false };
  const stat = lstatSync(manifestPath);
  if (stat.isSymbolicLink()) {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
  }
  let manifest: Json;
  try {
    manifest = parseJsonOrStableYaml(readFileSync(manifestPath, "utf8"), ".archcontext/manifest.yaml");
  } catch {
    return { present: false };
  }
  if (!isJsonRecord(manifest) || manifest.intent === undefined) {
    return { present: false };
  }
  const intent = manifest.intent;
  if (!isJsonRecord(intent)) {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
  }
  if (containsForbiddenIntentKey(intent)) {
    throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", { profileId: "manifest.intent" });
  }
  const allowedTopKeys = new Set(["profiles", "overrides"]);
  for (const key of Object.keys(intent)) {
    if (!allowedTopKeys.has(key)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
    }
  }
  let profiles: string[] | undefined;
  if (intent.profiles !== undefined) {
    if (!Array.isArray(intent.profiles) || intent.profiles.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
    }
    profiles = intent.profiles as string[];
  }
  let overrides: Record<string, Json> | undefined;
  if (intent.overrides !== undefined) {
    if (!isJsonRecord(intent.overrides)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
    }
    overrides = intent.overrides;
  }
  return { present: true, profiles, overrides };
}

function applyProfileOverride(base: IntentProfileV1, rawOverride: Json | undefined): IntentProfileV1 {
  if (rawOverride === undefined) return base;
  if (!isJsonRecord(rawOverride) || containsForbiddenIntentKey(rawOverride)) {
    throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", { profileId: base.id });
  }
  const allowedKeys = new Set(["appliesTo", "invariants"]);
  for (const key of Object.keys(rawOverride)) {
    if (!allowedKeys.has(key)) {
      throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", { profileId: base.id });
    }
  }

  let appliesTo = base.appliesTo;
  if (rawOverride.appliesTo !== undefined) {
    if (!isJsonRecord(rawOverride.appliesTo)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { profileId: base.id } as any);
    }
    appliesTo = {
      nodeKinds: stringArrayParam(rawOverride.appliesTo.nodeKinds) ?? base.appliesTo.nodeKinds,
      layers: stringArrayParam(rawOverride.appliesTo.layers) ?? base.appliesTo.layers,
      pathGlobs: stringArrayParam(rawOverride.appliesTo.pathGlobs) ?? base.appliesTo.pathGlobs,
      ...(base.appliesTo.negativePathGlobs || rawOverride.appliesTo.negativePathGlobs
        ? {
            negativePathGlobs: uniqueSorted([
              ...(base.appliesTo.negativePathGlobs ?? []),
              ...(stringArrayParam(rawOverride.appliesTo.negativePathGlobs) ?? [])
            ])
          }
        : {})
    };
  }

  let invariants = base.invariants;
  if (rawOverride.invariants !== undefined) {
    if (!isJsonRecord(rawOverride.invariants)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
    }
    const invariantById = new Map(base.invariants.map((inv) => [inv.id, inv]));
    for (const [key, patch] of Object.entries(rawOverride.invariants)) {
      const target = invariantById.get(key) ?? base.invariants.find((inv) => inv.kind === key);
      if (!target || !isJsonRecord(patch)) {
        throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", { profileId: base.id });
      }
      if (patch.enabled === false || patch.disabled === true) {
        if (PROTECTED_INVARIANT_KINDS.has(target.kind)) {
          throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", { profileId: base.id });
        }
      }
      let nextSeverity = target.severity;
      if (patch.severity !== undefined) {
        if (typeof patch.severity !== "string" || !Object.hasOwn(SEVERITY_RANK, patch.severity)) {
          throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
        }
        const requested = patch.severity as IntentSeverity;
        if (PROTECTED_INVARIANT_KINDS.has(target.kind) && SEVERITY_RANK[requested] < SEVERITY_RANK[target.severity]) {
          throw new IntentCatalogLoadError("AC_POLICY_VIOLATION", "intent-override-forbidden", { profileId: base.id });
        }
        nextSeverity = requested;
      }
      let nextParams = target.parameters;
      if (patch.parameters !== undefined) {
        if (!isJsonRecord(patch.parameters)) {
          throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
        }
        const mergedParams: Record<string, Json> = { ...(target.parameters ?? {}) };
        for (const [paramKey, paramVal] of Object.entries(patch.parameters)) {
          const baseArr = stringArrayParam(mergedParams[paramKey]);
          const extraArr = stringArrayParam(paramVal);
          if (baseArr && extraArr) {
            mergedParams[paramKey] = uniqueSorted([...baseArr, ...extraArr]);
          } else {
            mergedParams[paramKey] = paramVal;
          }
        }
        nextParams = mergedParams;
      }
      invariantById.set(target.id, {
        ...target,
        severity: nextSeverity,
        ...(nextParams ? { parameters: nextParams } : {})
      });
    }
    invariants = base.invariants.map((inv) => invariantById.get(inv.id)!);
  }

  const updated: IntentProfileV1 = { ...base, appliesTo, invariants };
  const checked = validateJsonSchema(IntentProfileV1Schema as any, updated as unknown as Json);
  if (!checked.valid) {
    throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", { path: ".archcontext/manifest.yaml" });
  }
  return updated;
}

function listSafeYamlFiles(dir: string, allowedRoot: string): string[] {
  if (!existsSync(dir)) return [];
  const rootReal = safeRealpath(allowedRoot);
  const out: string[] = [];
  const walk = (current: string) => {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", safeRepoDetails(relative(allowedRoot, current).split(sep).join("/")));
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        walk(resolve(current, entry.name));
      }
      return;
    }
    if (!/\.(ya?ml|json)$/.test(current)) return;
    const real = safeRealpath(current);
    if (!isRealChild(rootReal, real)) {
      throw new IntentCatalogLoadError("AC_SCHEMA_INVALID", "intent-profile-invalid", safeRepoDetails(relative(allowedRoot, current).split(sep).join("/")));
    }
    out.push(current);
  };
  walk(dir);
  return out.sort();
}

function safeRealpath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

function isRealChild(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`) && !resolve(rel).startsWith(".."));
}

function containsForbiddenIntentKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsForbiddenIntentKey);
  if (!isJsonRecord(value)) return false;
  return Object.entries(value).some(
    ([key, child]) => FORBIDDEN_INTENT_KEYS.has(key.toLowerCase()) || containsForbiddenIntentKey(child)
  );
}

function stringArrayParam(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    return undefined;
  }
  return uniqueSorted(value as string[]);
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function safeRepoDetails(displayPath: string): Record<string, Json> {
  if (!displayPath || displayPath.startsWith("/") || displayPath.includes("\\") || displayPath.split("/").includes("..")) {
    return {};
  }
  return { path: displayPath };
}
