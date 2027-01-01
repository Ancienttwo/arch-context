import { expect, test } from "bun:test";
import { digestJson, type ArchitectureDocsProjectionManifestTargetV5 } from "@archcontext/contracts";
import { retireHumanProjectionBody } from "../src/retirement";

const targetId = "projection_target.architecture.index";
const rendererVersion = "archcontext.docs-renderer/v6";
const generated = "## Generated\n";
const outputDigest = digestJson({ targetId, body: generated });
const row: ArchitectureDocsProjectionManifestTargetV5 = {
  type: "architecture-index",
  scope: { kind: "repository" },
  path: "docs/architecture/index.md",
  ownership: "mixed",
  format: "markdown",
  outputDigest
};
const begin = `<!-- BEGIN ARCHCONTEXT:generated target="${targetId}" rendererVersion="${rendererVersion}" outputDigest="${outputDigest}" -->`;
const end = `<!-- END ARCHCONTEXT:generated target="${targetId}" -->`;
const region = `${begin}\n${generated}${end}\n`;
const retire = (body: string) => retireHumanProjectionBody(targetId, row, rendererVersion, body);

test("mixed retirement removes exactly the proven region including its delimiters", () => {
  const prefix = "人類文字\r\n\r\n";
  const suffix = "\r\nOwner's note\r\n";
  expect(retire(prefix + region + suffix)).toEqual({ action: "strip", body: prefix + suffix });
  expect(retire(region)).toEqual({ action: "delete" });
});

test("edited, incomplete, nested and ambiguous marker regions retain all bytes", () => {
  for (const body of [
    region.replace(generated, "## Edited\n"),
    region.replace(generated, generated + "\n"),
    region.replace(rendererVersion, "archcontext.docs-renderer/v5"),
    region.replace(end, ""),
    region + region,
    region.replace(end, end + " human text"),
    "human text " + region
  ]) expect(retire(body)).toEqual({ action: "preserve" });
});

test("generated whole-file ownership requires exact committed output digest", () => {
  const whole = { ...row, ownership: "generated" as const };
  expect(retireHumanProjectionBody(targetId, whole, rendererVersion, generated)).toEqual({ action: "delete" });
  expect(retireHumanProjectionBody(targetId, whole, rendererVersion, generated + "human note")).toEqual({ action: "preserve" });
  expect(retireHumanProjectionBody(targetId, { ...row, type: "agent-context" }, rendererVersion, region)).toEqual({ action: "preserve" });
});
