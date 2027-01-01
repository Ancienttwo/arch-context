import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { errorEnvelope, stableYaml } from "@archcontext/contracts";
import { createNativeFixture, fixtureModel, MODULE_DOCUMENT, writeFixtureFile } from "../../local-runtime/storage/model-store-yaml/test/fixtures/native-context/fixture";
import { nativeCliTransport } from "../src/node";
import { readNativeContext, sameNativeObservation, type NativeReadTransport, type NativeReadResult } from "../src/index";

test("existing CLI native export is a stateless SDK read; same-HEAD valid and invalid edits cannot reuse a previous observation", async () => {
  const fixture = createNativeFixture();
  try {
    const transport = nativeCliTransport({
      ...(process.platform === "win32"
        ? { executable: process.execPath, entrypoint: resolve(import.meta.dir, "../../surfaces/cli/src/main.ts") }
        : { executable: resolve(import.meta.dir, "../../surfaces/cli/bin/archctx") }),
      cwd: fixture.root
    });
    const original = await readNativeContext(transport, { source: "worktree" });
    expect(original.status).toBe("available");
    expect(sameNativeObservation(original, await readNativeContext(transport, { source: "worktree" }))).toBe(true);
    if (original.status !== "available") throw new Error("missing native model");
    expect(original.value).not.toHaveProperty("documents");
    expect(original.value.capabilityProfiles[0]).not.toHaveProperty("modulePath");
    writeFixtureFile(fixture.root, MODULE_DOCUMENT, "Human prose is retained and not a native input.");
    expect(sameNativeObservation(original, await readNativeContext(transport, { source: "worktree" }))).toBe(true);
    const old = { ...original.value, schemaVersion: "archcontext.native-context-export/v1", documents: [] };
    for (const data of [old, { ...original.value, documents: [] }]) {
      const response = { exitCode: 0, stdout: JSON.stringify({ schemaVersion: "archcontext.envelope/v1", requestId: "export.native", ok: true, data }) };
      expect(await readNativeContext({ async readNativeContext() { return response; } }, { source: "worktree" })).toEqual({status:"unavailable",reason:"invalid-response"});
    }
    const ref = await readNativeContext(transport, { source: "ref", ref: fixture.commit });
    expect(ref.status).toBe("available");
    expect(sameNativeObservation(original, ref)).toBe(false);
    const model = fixtureModel();
    const edits = [
      [".archcontext/model/flows/flow.demo.primary.yaml", { ...model.flows[0], name: "Changed flow" }],
      [".archcontext/model/relations/relation.demo.call.yaml", { ...model.relations[0], intent: "Changed relation" }],
      [".archcontext/model/nodes/component.demo.worker.yaml", { ...model.nodes[2], summary: "Changed node" }]
    ] as const;
    let previous: NativeReadResult = original;
    for (const [path, value] of edits) {
      writeFixtureFile(fixture.root, path, stableYaml(value));
      const observed = await readNativeContext(transport, { source: "worktree" });
      expect(observed.status).toBe("available");
      expect(sameNativeObservation(previous, observed)).toBe(false);
      previous = observed;
    }
    writeFixtureFile(fixture.root, ".archcontext/manifest.yaml", stableYaml({ schemaVersion: "archcontext.manifest/v1", model: { layout: "split", root: ".archcontext/model" }, runtime: { contextBudgetBytes: 128 } }));
    const manifest = await readNativeContext(transport, { source: "worktree" });
    expect(manifest.status).toBe("available");
    expect(sameNativeObservation(previous, manifest)).toBe(false);
    writeFixtureFile(fixture.root, ".archcontext/model/flows/flow.demo.primary.yaml", "invalid: true\n");
    const rejected = await readNativeContext(transport, { source: "worktree" });
    expect(rejected).toMatchObject({ status: "unavailable", reason: "backend" });
    expect(sameNativeObservation(manifest, rejected)).toBe(false);
    expect(sameNativeObservation(ref, await readNativeContext(transport, { source: "ref", ref: fixture.commit }))).toBe(true);
  } finally { fixture.cleanup(); }
}, 60_000);

test("transport failures and malformed or non-success receipts remain unavailable", async () => {
  const transport: NativeReadTransport = { async readNativeContext() { throw new Error("test failure"); } };
  expect(await readNativeContext(transport, { source: "worktree" })).toEqual({ status: "unavailable", reason: "transport" });
  for (const stdout of ["not json", "null", JSON.stringify({ ok: true, requestId: "export.native", schemaVersion: "archcontext.envelope/v1", data: {} })]) {
    expect(await readNativeContext({ async readNativeContext() { return { stdout, exitCode: 0 }; } }, { source: "worktree" })).toEqual({ status: "unavailable", reason: "invalid-response" });
  }
});

test("reject symbolic refs before transport, bind exact full SHA and reject inconsistent error receipts", async () => {
  const fixture = createNativeFixture();
  try {
    const original = nativeCliTransport({ executable: process.execPath, entrypoint: resolve(import.meta.dir, "../../surfaces/cli/src/main.ts"), cwd: fixture.root });
    let calls = 0;
    const transport = { async readNativeContext() { calls++; return original.readNativeContext({ source: "ref", ref: fixture.commit }); } };
    expect(await readNativeContext(transport, { source: "ref", ref: "main" })).toEqual({ status: "unavailable", reason: "invalid-selector" });
    expect(calls).toBe(0);
    expect(await readNativeContext(transport, { source: "ref", ref: "f".repeat(fixture.commit.length) })).toEqual({ status: "unavailable", reason: "invalid-response" });
    expect((await readNativeContext(transport, { source: "ref", ref: fixture.commit })).status).toBe("available");
    const failure = errorEnvelope("export.native", "AC_SCHEMA_INVALID", "invalid");
    for (const [exitCode, envelope] of [
      [0, failure],
      [1, { ...failure, error: { ...failure.error, code: "AC_UNKNOWN_INVALID" } }],
      [1, { ...failure, error: { code: "AC_SCHEMA_INVALID" } }]
    ] as const) {
      expect(await readNativeContext({ async readNativeContext() { return { exitCode, stdout: JSON.stringify(envelope) }; } }, { source: "worktree" })).toEqual({ status: "unavailable", reason: "invalid-response" });
    }
  } finally { fixture.cleanup(); }
}, 60_000);
