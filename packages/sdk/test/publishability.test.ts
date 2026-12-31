import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { preparePublicContractsReleaseStage, cleanupPublicContractsReleaseStage, readSingleNpmPackEntry } from "../../../scripts/contracts-release-stage.mjs";

/** Local staging only. Publication and release authorization remain separate. */
function preparePublicSdkReleaseStage(root: string) {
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

test("public SDK stage and contracts tarballs install together, with no backend dependency", () => {
  const root = resolve(import.meta.dir, "../../..");
  const consumer = mkdtempSync(join(tmpdir(), "archctx-sdk-consumer."));
  const contracts = preparePublicContractsReleaseStage({
    root, sourceManifest: JSON.parse(readFileSync(join(root, "packages/contracts/package.json"), "utf8"))
  });
  const sdk = preparePublicSdkReleaseStage(root);
  try {
    function pack(cwd: string): string {
      const raw = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", consumer], { cwd, encoding: "utf8" });
      const entry = readSingleNpmPackEntry(JSON.parse(raw));
      return join(consumer, String(entry.filename));
    }
    const contractTarball = pack(contracts.workspace), sdkTarball = pack(sdk.workspace);
    const isolatedTypebox = resolve(root, "packages/contracts/node_modules/@sinclair/typebox");
    const typeboxTarball = pack(existsSync(isolatedTypebox) ? isolatedTypebox : resolve(root, "node_modules/@sinclair/typebox"));
    expect(sdk.manifest.dependencies).toEqual({ "archctx-contracts": contracts.packageJson.version });
    writeFileSync(join(consumer, "package.json"), JSON.stringify({
      private: true, dependencies: { "archctx-contracts": pathToFileURL(contractTarball).href, "archctx-sdk": pathToFileURL(sdkTarball).href },
      overrides: { "archctx-contracts": pathToFileURL(contractTarball).href, "@sinclair/typebox": pathToFileURL(typeboxTarball).href }
    }));
    execFileSync(process.execPath, ["install", "--ignore-scripts", "--offline"], { cwd: consumer, stdio: "pipe" });
    const result = execFileSync(process.execPath, ["-e", 'import { readNativeContext, readModelSnapshot } from "archctx-sdk"; import { nativeCliTransport } from "archctx-sdk/node"; console.log(typeof readNativeContext, typeof readModelSnapshot, typeof nativeCliTransport)'], { cwd: consumer, encoding: "utf8" });
    expect(result.trim()).toBe("function function function");
  } finally {
    sdk.cleanup(); cleanupPublicContractsReleaseStage(contracts.workspace);
    rmSync(consumer, { recursive: true, force: true });
  }
}, 60_000);
