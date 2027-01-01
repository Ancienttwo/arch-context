import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Local staging only. Publication and release authorization remain separate. */
export function preparePublicSdkReleaseStage(root) {
  const sdkRoot = join(root, "packages", "sdk");
  const source = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
  const contracts = JSON.parse(readFileSync(join(root, "packages", "contracts", "package.json"), "utf8"));
  if (source.name !== "@archcontext/sdk" || source.private !== true || source.version !== contracts.version ||
      source.license !== "Apache-2.0" || source.type !== "module" ||
      JSON.stringify(source.dependencies) !== JSON.stringify({ "@archcontext/contracts": "workspace:*" }) ||
      JSON.stringify(source.exports) !== JSON.stringify({ ".": "./src/index.ts", "./node": "./src/node.ts" })) {
    throw new Error("SDK source manifest does not match the versioned public staging contract");
  }
  const workspace = mkdtempSync(join(tmpdir(), "archctx-sdk-stage."));
  try {
    const manifest = {
      name: "archctx-sdk", version: source.version, private: false, type: "module", license: source.license,
      files: ["src"], exports: source.exports,
      dependencies: { "archctx-contracts": contracts.version }, publishConfig: { access: "public" }
    };
    mkdirSync(join(workspace, "src"));
    for (const file of ["index.ts", "node.ts"]) {
      const body = readFileSync(join(sdkRoot, "src", file), "utf8");
      // The private workspace and public contracts packages expose the same canonical source.
      writeFileSync(join(workspace, "src", file), body.replaceAll('"@archcontext/contracts', '"archctx-contracts'), "utf8");
    }
    writeFileSync(join(workspace, "package.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
    return { workspace, manifest, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
  } catch (error) { rmSync(workspace, { recursive: true, force: true }); throw error; }
}
