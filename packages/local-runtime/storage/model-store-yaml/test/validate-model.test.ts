import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_FAIL_ON_CATEGORIES, digestJson, stableYaml, type Json } from "@archcontext/contracts";
import { ChangeSetEngine, changeSetBaseModelBlockingErrors, type ChangeSetDraft } from "@archcontext/core/changeset-engine";
import { CONSTRAINT_RULE_TYPES, readDependencyConstraints, readReviewPolicy } from "@archcontext/core/architecture-domain";
import { loadStateMachinesFromArchContext } from "@archcontext/core/state-machine-engine";
import { initializeArchContextModel, listModelFiles, planGeneratedProjection, validateModelFiles, YamlModelStore } from "../src/index";

const NODE_PATH = ".archcontext/model/nodes/module.api.yaml";
const NODE_BODY = "schemaVersion: archcontext.node/v2\nid: module.api\nkind: module\nname: API\nstatus: active\nparent: capability.architecture.context\nsummary: Serves API requests.\n";
const ADR_PATH = "docs/adr/ADR-0001-api-boundary.md";
const digest = `sha256:${"a".repeat(64)}`;

function modelRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "archctx-validate-"));
  initializeArchContextModel(root, "Validate Test");
  writeFileSync(join(root, NODE_PATH), NODE_BODY, "utf8");
  return root;
}

function writeAdr(root: string, appliesTo: string[]): void {
  mkdirSync(join(root, "docs/adr"), { recursive: true });
  writeFileSync(join(root, ADR_PATH), [
    "---",
    "schemaVersion: archcontext.adr/v1",
    "id: adr.0001.api-boundary",
    "title: API Boundary",
    "status: accepted",
    "decidedAt: 2026-09-25",
    "appliesTo:",
    ...appliesTo.map((id) => `  - ${id}`),
    "supersedes: []",
    "---",
    "",
    "# API Boundary",
    ""
  ].join("\n"), "utf8");
}

function validate(root: string) {
  return new YamlModelStore().validateModel({ root, repositoryId: "repo.test", headSha: "abc" });
}

describe("validateModelFiles required files and file order (#576)", () => {
  test("a model without its product file fails with a missing-file diagnostic", async () => {
    const root = modelRoot();
    try {
      rmSync(join(root, ".archcontext/product.yaml"));
      expect(await validate(root)).toMatchObject({
        valid: false,
        errors: ["missing .archcontext/product.yaml"],
        diagnostics: [{ path: ".archcontext/product.yaml", code: "missing-file", error: "missing .archcontext/product.yaml" }]
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("validateModelFiles orders its input, so the caller's order changes neither errors nor digest", () => {
    const root = modelRoot();
    try {
      for (const name of ["a", "B"]) writeFileSync(join(root, `.archcontext/model/nodes/${name}.yaml`), "id: broken\n", "utf8");
      const files = listModelFiles(root);
      const result = validateModelFiles(files);
      expect(result.errors[0]).toStartWith(".archcontext/model/nodes/B.yaml: ");
      expect(validateModelFiles([...files].sort((left, right) => right.path.localeCompare(left.path)))).toEqual(result);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("validateModel applies the committed projection profile (#726)", () => {
  const PLACEHOLDER = ".archcontext/model/nodes/capability.architecture.context.yaml";
  const commitProfile = (root: string, body: string) => {
    mkdirSync(join(root, "docs/architecture"), { recursive: true });
    writeFileSync(join(root, "docs/architecture/.projection-manifest.json"), body, "utf8");
  };

  test("a capability without contractFiles is invalid under repo-harness/v1 only, and its own update can repair it", async () => {
    const root = modelRoot();
    try {
      const { modelDigest } = await validate(root);
      for (const body of ['{"profile":"default"}', "not json"]) {
        commitProfile(root, body);
        expect(await validate(root)).toEqual({ valid: true, errors: [], modelDigest });
      }

      commitProfile(root, '{"profile":"repo-harness/v1"}');
      const result = await validate(root);
      const error = `${PLACEHOLDER}: extensions.contractFiles.agents: projection-layout-path-invalid: required by projection profile repo-harness/v1`;
      expect(result).toEqual({ valid: false, errors: [error], nodeSchemaErrors: [{ path: PLACEHOLDER, error }], modelDigest });
      const draft = (path: string) => ({ operations: [{ op: "update_entity_fields", path }] }) as unknown as ChangeSetDraft;
      expect(changeSetBaseModelBlockingErrors(result, draft(PLACEHOLDER))).toEqual([]);
      expect(changeSetBaseModelBlockingErrors(result, draft(NODE_PATH))).toEqual([error]);

      writeFileSync(join(root, PLACEHOLDER), `${readFileSync(join(root, PLACEHOLDER), "utf8")}extensions:\n  contractFiles:\n    agents: "AGENTS.md"\n    claude: "CLAUDE.md"\n`, "utf8");
      expect((await validate(root)).valid).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a model-only init satisfies repo-harness/v1; with instruction projection the placeholder claims no root file", async () => {
    for (const modelOnly of [true, false]) {
      const root = mkdtempSync(join(tmpdir(), "archctx-validate-"));
      try {
        initializeArchContextModel(root, "Profile Test", { infer: true, modelOnly });
        commitProfile(root, '{"profile":"repo-harness/v1"}');
        expect((await validate(root)).valid).toBe(modelOnly);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

describe("YamlModelStore flow mapping schema versions", () => {
  test.each([",", ", ", ",\n"])("accepts supported flow mappings separated by %j", async separator => {
    const root = modelRoot();
    const path = ".archcontext/model/flows/flow.demo.optional.yaml";
    try {
      mkdirSync(join(root, ".archcontext/model/flows"), { recursive: true });
      const fields = ["schemaVersion: archcontext.flow/v1", "id: flow.demo.optional", "capabilityId: capability.architecture.context", "name: Optional flow", "applicability: not-applicable", "rationale: No corresponding flow."];
      writeFileSync(join(root, path), `{${fields.join(separator)}}`, "utf8");
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
      expect(listModelFiles(root).find(file => file.path === path)?.schemaVersion).toBe("archcontext.flow/v1");
      writeFileSync(join(root, path), `{${fields.join(separator).replace("archcontext.flow/v1", "archcontext.flow/v9")}}`, "utf8");
      const invalid = await validate(root);
      expect(invalid.valid).toBe(false);
      expect(invalid.errors).toContain(`${path}: expected archcontext.flow/v1, got archcontext.flow/v9`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("YamlModelStore core node validation (#370)", () => {
  test.each([
    ["missing summary", NODE_BODY.replace("summary: Serves API requests.\n", ""), "$.summary: required"],
    ["invalid status", NODE_BODY.replace("status: active", "status: unknown"), "$.status"],
    ["duplicate YAML key", `${NODE_BODY}summary: duplicate\n`, "duplicate object key"],
    ["malformed YAML", `${NODE_BODY}invalid line\n`, "expected key/value entry"],
    ["non-object node", "[]", "expected type object"]
  ])("rejects %s", async (_label, body, diagnostic) => {
    const root = modelRoot();
    try {
      writeFileSync(join(root, NODE_PATH), body, "utf8");
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors.some(error => error.includes(NODE_PATH) && error.includes(diagnostic))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects duplicate keys in a relation file", async () => {
    const root = modelRoot();
    const path = ".archcontext/model/relations/relation.api.yaml";
    try {
      mkdirSync(join(root, ".archcontext/model/relations"), { recursive: true });
      writeFileSync(join(root, path), "schemaVersion: archcontext.relation/v1\nid: relation.api\nid: relation.other\n", "utf8");
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors.some(error => error.includes(path) && error.includes("duplicate object key"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("YamlModelStore runtime topology integrity (ADR-0049)", () => {
  const topology = JSON.parse(readFileSync(join(import.meta.dir, "../../../../contracts/fixtures/model/valid/runtime-topology.json"), "utf8")) as { nodes: Json[]; relations: Json[] };
  function writeTopology(root: string): void {
    mkdirSync(join(root, ".archcontext/model/relations"), { recursive: true });
    for (const [directory, records] of [["nodes", topology.nodes], ["relations", topology.relations]] as const) {
      for (const record of records) writeFileSync(join(root, `.archcontext/model/${directory}/${(record as { id: string }).id}.yaml`), stableYaml(record), "utf8");
    }
  }

  test("a valid topology model validates", async () => {
    const root = modelRoot();
    try {
      writeTopology(root);
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a runs-in relation whose target is not a namespace fails with its file path", async () => {
    const root = modelRoot();
    const path = ".archcontext/model/relations/relation.shop.api-runs-in-container.yaml";
    try {
      writeTopology(root);
      const relation = topology.relations.find((entry) => (entry as { id: string }).id === "relation.shop.api-runs-in-container") as Record<string, Json>;
      writeFileSync(join(root, path), stableYaml({ ...relation, target: "component.shop.api" }), "utf8");
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain(`${path}: target: topology-relation-target-kind-invalid`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a mount without a target path fails node schema validation", async () => {
    const root = modelRoot();
    const path = ".archcontext/model/nodes/mount.shop.tmp.yaml";
    try {
      writeTopology(root);
      writeFileSync(join(root, path), stableYaml({ schemaVersion: "archcontext.node/v2", id: "mount.shop.tmp", kind: "mount", name: "Scratch", status: "active", summary: "Scratch.", mount: { mode: "rw", order: 0 } }), "utf8");
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain(`${path}: $.mount.target: required`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("YamlModelStore state machines (#510)", () => {
  const path = ".archcontext/model/state-machines/state-machine.checkout.order.yaml";
  function machine(): any {
    const value = JSON.parse(readFileSync(join(import.meta.dir, "../../../../contracts/fixtures/valid/architecture-state-machine.json"), "utf8"));
    return { ...value, capabilityId: "capability.architecture.context" };
  }
  async function validateMachine(value: Json) {
    const root = modelRoot();
    try {
      mkdirSync(join(root, ".archcontext/model/state-machines"), { recursive: true });
      writeFileSync(join(root, path), stableYaml(value), "utf8");
      return await validate(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("a valid state machine validates", async () => {
    expect(await validateMachine(machine())).toMatchObject({ valid: true, errors: [] });
  });

  test("a schema violation names the file and the field", async () => {
    expect((await validateMachine({ ...machine(), rules: [{ id: "one", label: "One", final: { order: ["shipped"], payment: ["unpaid"] } }] })).errors)
      .toEqual([`${path}: $.rules[0].final: expected at most 1 properties`]);
  });

  test("a model YAML file in a subdirectory fails validation next to a direct-child machine, and the loader still skips it (#571)", async () => {
    const nested = (name: string) => `.archcontext/model/state-machines/${name}`;
    const misplaced = (name: string) => `${nested(name)}: state-machine-path-nested: a state machine must be a direct child of .archcontext/model/state-machines/`;
    const cases: Array<{ name: string; body: string; errors: string[] }> = [
      { name: "sub/x.yaml", body: stableYaml({ ...machine(), id: "state-machine.checkout.nested" }), errors: [misplaced("sub/x.yaml")] },
      { name: "sub/deeper/y.yml", body: "schemaVersion: archcontext.state-machine/v1\n", errors: [misplaced("sub/deeper/y.yml")] },
      { name: "sub/no-version.yaml", body: "id: state-machine.nested\n", errors: [`${nested("sub/no-version.yaml")}: missing schemaVersion`] },
      { name: "sub/broken.yaml", body: "schemaVersion: [\n", errors: [expect.stringMatching(/^\.archcontext\/model\/state-machines\/sub\/broken\.yaml: invalid model YAML: /) as unknown as string] }
    ];
    for (const { name, body, errors } of cases) {
      const root = modelRoot();
      try {
        mkdirSync(join(root, nested(name), ".."), { recursive: true });
        writeFileSync(join(root, path), stableYaml(machine()), "utf8");
        writeFileSync(join(root, nested(name)), body, "utf8");
        expect({ name, ...(await validate(root)) }).toMatchObject({ name, valid: false, errors });
        expect(loadStateMachinesFromArchContext(root, [{ id: "capability.architecture.context", kind: "capability" }]).map((entry) => entry.id)).toEqual([machine().id]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("each issue names its own file when two machines share an id", async () => {
    const root = modelRoot();
    try {
      const first = machine();
      first.regions[0].initial = "closed";
      const second = machine();
      second.rules[1].id = "paid-before-shipped";
      mkdirSync(join(root, ".archcontext/model/state-machines"), { recursive: true });
      writeFileSync(join(root, ".archcontext/model/state-machines/a.yaml"), stableYaml(first), "utf8");
      writeFileSync(join(root, ".archcontext/model/state-machines/b.yaml"), stableYaml(second), "utf8");
      expect((await validate(root)).errors).toEqual([
        ".archcontext/model/state-machines/a.yaml: regions[0].initial: state-machine-initial-unknown",
        ".archcontext/model/state-machines/b.yaml: id: state-machine-id-duplicate",
        ".archcontext/model/state-machines/b.yaml: rules[1].id: state-machine-id-duplicate"
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const cases: Array<[string, (value: any) => void, string]> = [
    ["state-machine-id-duplicate", (value) => { value.rules[1].id = "paid-before-shipped"; }, "rules[1].id"],
    ["state-machine-capability-missing", (value) => { value.capabilityId = "capability.missing"; }, "capabilityId"],
    ["state-machine-initial-unknown", (value) => { value.regions[0].initial = "closed"; }, "regions[0].initial"],
    ["state-machine-region-unknown", (value) => { value.rules[0].never = { order: ["shipped"], billing: ["unpaid"] }; }, "rules[0].never.billing"],
    ["state-machine-state-unknown", (value) => { value.events[1].steps[0].then = { order: "delivered" }; }, "events[1].steps[0].then.order"],
    ["state-machine-step-source-missing", (value) => { value.events[1].steps[0].when = { payment: ["captured"] }; }, "events[1].steps[0].then.order"],
    ["state-machine-product-too-large", (value) => {
      value.regions.push({ id: "audit", label: "Audit", initial: "s0", states: Array.from({ length: 11_112 }, (_, index) => ({ id: `s${index}`, label: "S" })) });
    }, "regions"]
  ];
  for (const [invariant, mutate, field] of cases) {
    test(`${invariant} is listed as path, field and invariant`, async () => {
      const value = machine();
      mutate(value);
      expect((await validateMachine(value)).errors).toEqual([`${path}: ${field}: ${invariant}`]);
    });
  }
});

describe("YamlModelStore ADR appliesTo integrity (#163)", () => {
  test("ADR appliesTo ids that resolve to model nodes validate", async () => {
    const root = modelRoot();
    try {
      writeAdr(root, ["module.api", "capability.architecture.context"]);
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unknown appliesTo id fails validation and names the ADR file", async () => {
    const root = modelRoot();
    try {
      writeAdr(root, ["module.api", "package.bogus"]);
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([`${ADR_PATH}: ADR appliesTo references unknown node package.bogus`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a repository without an ADR directory still validates", async () => {
    const root = modelRoot();
    try {
      expect(existsSync(join(root, "docs/adr"))).toBe(false);
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a ChangeSet deleting a node that an ADR references rolls back", async () => {
    const root = modelRoot();
    try {
      writeAdr(root, ["module.api"]);
      expect((await validate(root)).valid).toBe(true);
      const engine = new ChangeSetEngine({ modelStore: new YamlModelStore(), projection: { planGeneratedProjection } });
      const draft = engine.approve(engine.plan({
        id: "changeset.delete-referenced-node",
        base: { headSha: "abc", worktreeDigest: digest, modelDigest: digest },
        reason: { taskSessionId: "task.test" },
        operations: [{ op: "delete_entity", path: NODE_PATH, expectedHash: digestJson({ body: NODE_BODY }) }]
      }));

      await expect(engine.apply(root, draft)).rejects.toThrow(
        `ChangeSet model validation failed after apply: ${ADR_PATH}: ADR appliesTo references unknown node module.api`
      );
      expect(readFileSync(join(root, NODE_PATH), "utf8")).toBe(NODE_BODY);
      expect((await validate(root)).valid).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a ChangeSet restoring a hand-deleted referenced node is not blocked by the dangling reference", async () => {
    const root = modelRoot();
    try {
      writeAdr(root, ["module.api"]);
      rmSync(join(root, NODE_PATH));
      const broken = await validate(root);
      const dangling = `${ADR_PATH}: ADR appliesTo references unknown node module.api`;
      expect(broken).toMatchObject({ valid: false, errors: [dangling], referenceErrors: [dangling] });

      const engine = new ChangeSetEngine({ modelStore: new YamlModelStore(), projection: { planGeneratedProjection } });
      const unrelated = engine.approve(engine.plan({
        id: "changeset.unrelated-write",
        base: { headSha: "abc", worktreeDigest: digest, modelDigest: digest },
        reason: { taskSessionId: "task.test" },
        operations: [{ op: "write_policy", path: ".archcontext/policies/extra.yaml", expectedHash: "missing", body: "schemaVersion: archcontext.policy/v1\nid: policy.extra\n" }]
      }));
      // A change that leaves the reference dangling is still rejected on the after-apply model.
      await expect(engine.apply(root, unrelated)).rejects.toThrow(`ChangeSet model validation failed after apply: ${dangling}`);
      expect(existsSync(join(root, ".archcontext/policies/extra.yaml"))).toBe(false);

      const restore = engine.approve(engine.plan({
        id: "changeset.restore-referenced-node",
        base: { headSha: "abc", worktreeDigest: digest, modelDigest: digest },
        reason: { taskSessionId: "task.test" },
        operations: [{ op: "create_entity", path: NODE_PATH, expectedHash: "missing", body: NODE_BODY }]
      }));
      expect((await engine.apply(root, restore)).status).toBe("applied");
      expect(readFileSync(join(root, NODE_PATH), "utf8")).toBe(NODE_BODY);
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
      expect((await validate(root)).referenceErrors).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a ChangeSet on a base model with a malformed ADR appliesTo is rejected before apply", async () => {
    const root = modelRoot();
    try {
      mkdirSync(join(root, "docs/adr"), { recursive: true });
      writeFileSync(join(root, ADR_PATH), "---\nschemaVersion: archcontext.adr/v1\nid: adr.0001.api-boundary\nappliesTo: |\n  module.api\n---\n", "utf8");
      const malformed = `${ADR_PATH}: ADR appliesTo must be a list of node ids`;
      const result = await validate(root);
      expect(result).toMatchObject({ valid: false, errors: [malformed] });
      expect(result.referenceErrors).toBeUndefined();

      const engine = new ChangeSetEngine({ modelStore: new YamlModelStore(), projection: { planGeneratedProjection } });
      const draft = engine.approve(engine.plan({
        id: "changeset.on-malformed-adr",
        base: { headSha: "abc", worktreeDigest: digest, modelDigest: digest },
        reason: { taskSessionId: "task.test" },
        operations: [{ op: "write_policy", path: ".archcontext/policies/extra.yaml", expectedHash: "missing", body: "schemaVersion: archcontext.policy/v1\nid: policy.extra\n" }]
      }));
      await expect(engine.apply(root, draft)).rejects.toThrow(`ChangeSet model validation failed before apply: ${malformed}`);
      expect(existsSync(join(root, ".archcontext/policies/extra.yaml"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a ChangeSet on a base model with non-reference errors is still rejected before apply", async () => {
    const root = modelRoot();
    try {
      writeFileSync(join(root, ".archcontext/model/nodes/broken.yaml"), "id: broken\n", "utf8");
      const engine = new ChangeSetEngine({ modelStore: new YamlModelStore(), projection: { planGeneratedProjection } });
      const draft = engine.approve(engine.plan({
        id: "changeset.on-broken-base",
        base: { headSha: "abc", worktreeDigest: digest, modelDigest: digest },
        reason: { taskSessionId: "task.test" },
        operations: [{ op: "write_policy", path: ".archcontext/policies/extra.yaml", expectedHash: "missing", body: "schemaVersion: archcontext.policy/v1\nid: policy.extra\n" }]
      }));
      await expect(engine.apply(root, draft)).rejects.toThrow("ChangeSet model validation failed before apply: .archcontext/model/nodes/broken.yaml");
      expect(existsSync(join(root, ".archcontext/policies/extra.yaml"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const CONSTRAINT_PATH = ".archcontext/model/constraints/constraint.api-not-capability.yaml";

function writeConstraint(root: string, overrides: Record<string, unknown> = {}): void {
  mkdirSync(join(root, ".archcontext/model/constraints"), { recursive: true });
  writeFileSync(join(root, CONSTRAINT_PATH), `${JSON.stringify({
    schemaVersion: "archcontext.constraint/v1",
    id: "constraint.api-not-capability",
    name: "API does not reach up",
    severity: "error",
    scope: { nodes: ["module.api"] },
    rule: { type: "forbid-dependency", targets: ["capability.architecture.context"] },
    rationale: "fixture",
    ...overrides
  }, null, 2)}\n`, "utf8");
}

describe("YamlModelStore dependency constraint and review policy integrity (#163)", () => {
  test("a fresh init writes the full review policy and no manifest failOn, and validates without warnings", async () => {
    const root = modelRoot();
    try {
      expect(readFileSync(join(root, ".archcontext/manifest.yaml"), "utf8")).not.toContain("failOn");
      expect(readFileSync(join(root, ".archcontext/policies/review.yaml"), "utf8")).toContain("prohibited-dependency");
      const result = await validate(root);
      expect(result).toMatchObject({ valid: true, errors: [] });
      expect(result.warnings).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a forbid-dependency constraint over known nodes validates", async () => {
    const root = modelRoot();
    try {
      writeConstraint(root);
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("unknown scope or target nodes are reference errors", async () => {
    const root = modelRoot();
    try {
      writeConstraint(root, { scope: { nodes: ["module.ghost"] }, rule: { type: "forbid-dependency", targets: ["module.api"] } });
      const result = await validate(root);
      const error = `${CONSTRAINT_PATH}: constraint scope.nodes references unknown node module.ghost`;
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([error]);
      expect(result.referenceErrors).toEqual([error]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("empty targets are an error", async () => {
    const root = modelRoot();
    try {
      writeConstraint(root, { rule: { type: "forbid-dependency", targets: [] } });
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([`${CONSTRAINT_PATH}: rule.targets must be a non-empty list of node ids`]);
      expect(result.referenceErrors).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("allowedVia is schema-valid: it validates with a not-enforced warning and the constraint is still evaluated", async () => {
    const root = modelRoot();
    try {
      writeConstraint(root, { allowedVia: ["module.api"] });
      const result = await validate(root);
      expect(result).toMatchObject({ valid: true, errors: [] });
      expect(result.warnings).toEqual([
        `${CONSTRAINT_PATH}: constraint constraint.api-not-capability allowedVia is not enforced yet; the constraint is evaluated as if it were absent`
      ]);
      expect(readDependencyConstraints(listModelFiles(root)).constraints.map((constraint) => constraint.id)).toEqual(["constraint.api-not-capability"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a misspelled or missing rule.type is an error, and a known non-dependency type is not gated", async () => {
    const root = modelRoot();
    try {
      writeConstraint(root, { rule: { type: "forbid-dependecy", targets: ["module.api"] } });
      expect((await validate(root)).errors).toEqual([
        `${CONSTRAINT_PATH}: rule.type must be one of ${CONSTRAINT_RULE_TYPES.join(", ")} (got "forbid-dependecy")`
      ]);

      writeConstraint(root, { rule: { targets: ["module.api"] } });
      expect((await validate(root)).errors).toEqual([`${CONSTRAINT_PATH}: rule.type must be one of ${CONSTRAINT_RULE_TYPES.join(", ")}`]);

      writeConstraint(root, { rule: { type: "require-owner" } });
      expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
      expect(readDependencyConstraints(listModelFiles(root)).constraints).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the rule.type list mirrors constraint.schema.json exactly", () => {
    const schema = JSON.parse(readFileSync(join(import.meta.dir, "../../../../../schemas/repo/constraint.schema.json"), "utf8"));
    expect([...CONSTRAINT_RULE_TYPES]).toEqual(schema.properties.rule.properties.type.enum);
  });

  test("a policy with the wrong identity or an empty failOn is rejected and falls back to every category", async () => {
    const root = modelRoot();
    try {
      const policyPath = join(root, ".archcontext/policies/review.yaml");
      for (const [body, expected] of [
        ["schemaVersion: archcontext.policy/v0\nid: policy.review\nfailOn: []\n", [
          ".archcontext/policies/review.yaml: schemaVersion must be archcontext.policy/v1 (got \"archcontext.policy/v0\")",
          ".archcontext/policies/review.yaml: failOn must be a non-empty list of categories (incomplete-intervention, invalid-schema, prohibited-dependency, stale-context, unjustified-compatibility)"
        ]],
        ["id: policy.review\nfailOn: [\"invalid-schema\"]\n", [
          ".archcontext/policies/review.yaml: missing schemaVersion",
          ".archcontext/policies/review.yaml: schemaVersion must be archcontext.policy/v1"
        ]],
        ["schemaVersion: archcontext.policy/v1\nid: policy.other\nfailOn: [\"stale-context\"]\n", [".archcontext/policies/review.yaml: id must be policy.review (got \"policy.other\")"]]
      ] as const) {
        writeFileSync(policyPath, body, "utf8");
        const result = await validate(root);
        expect(result.valid).toBe(false);
        expect(result.errors).toEqual([...expected]);
        expect(readReviewPolicy(listModelFiles(root)).policy).toEqual({ failOn: [...REVIEW_FAIL_ON_CATEGORIES], source: "default" });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a repeated constraint id is an error naming both files", async () => {
    const root = modelRoot();
    try {
      writeConstraint(root);
      const copy = ".archcontext/model/constraints/constraint.copy.yaml";
      writeFileSync(join(root, copy), readFileSync(join(root, CONSTRAINT_PATH), "utf8"), "utf8");
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([`${copy}: duplicate constraint id constraint.api-not-capability (also declared in ${CONSTRAINT_PATH})`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("schema severities map onto the gate's two levels; anything else is an error", async () => {
    const root = modelRoot();
    try {
      for (const [declared, gate] of [["critical", "error"], ["error", "error"], ["warning", "warning"], ["notice", "warning"]] as const) {
        writeConstraint(root, { severity: declared });
        expect(await validate(root)).toMatchObject({ valid: true, errors: [] });
        const read = readDependencyConstraints(listModelFiles(root));
        expect(read.constraints.map((constraint) => constraint.severity)).toEqual([gate]);
      }
      writeConstraint(root, { severity: "fatal" });
      expect((await validate(root)).errors).toEqual([`${CONSTRAINT_PATH}: severity must be one of notice, warning, error, critical`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unknown failOn category is an error", async () => {
    const root = modelRoot();
    try {
      writeFileSync(join(root, ".archcontext/policies/review.yaml"), "schemaVersion: archcontext.policy/v1\nid: policy.review\nfailOn: [\"invalid-schema\", \"boundary-health\"]\n", "utf8");
      const result = await validate(root);
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([
        ".archcontext/policies/review.yaml: unknown failOn category boundary-health (expected one of incomplete-intervention, invalid-schema, prohibited-dependency, stale-context, unjustified-compatibility)"
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a legacy manifest review.failOn is a warning naming what the policy does not enforce", async () => {
    const root = modelRoot();
    try {
      const manifestPath = join(root, ".archcontext/manifest.yaml");
      writeFileSync(manifestPath, `${readFileSync(manifestPath, "utf8")}review:\n  failOn:\n    - "prohibited-dependency"\n    - "stale-context"\n`, "utf8");
      writeFileSync(join(root, ".archcontext/policies/review.yaml"), "schemaVersion: archcontext.policy/v1\nid: policy.review\nfailOn: [\"stale-context\"]\n", "utf8");
      const result = await validate(root);
      expect(result).toMatchObject({ valid: true, errors: [] });
      expect(result.warnings).toEqual([
        ".archcontext/manifest.yaml: review.failOn is ignored; .archcontext/policies/review.yaml failOn is the single review policy source; not enforced by the policy: prohibited-dependency"
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
