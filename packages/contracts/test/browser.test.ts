import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import * as browser from "@archcontext/contracts/browser";
import * as contracts from "@archcontext/contracts";

test("browser values are canonical protocol values, not a parallel contract", () => {
  for (const [name, value] of Object.entries(browser)) {
    expect(Object.is(value, contracts[name as keyof typeof contracts])).toBe(true);
  }
  expect(browser.ARCHCTX_CAPABILITIES_SCHEMA_VERSION).toBeDefined();
  expect(browser.INDEX_SEED_SCHEMA_VERSION).toBeDefined();
  expect(browser.NATIVE_CONTEXT_SCHEMA_VERSION).toBeDefined();
  expect(Object.keys(browser)).not.toContain("validateJsonSchema");
});

test("browser package entry bundles without Node or schema runtime", async () => {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(import.meta.resolve("@archcontext/contracts/browser"))],
    target: "browser"
  });
  expect(result.success).toBe(true);
  const js = await result.outputs[0]!.text();
  expect(js).not.toContain("@sinclair/typebox");
  expect(js).not.toContain("node:");
  expect(js).not.toContain("validateJsonSchema");
});
