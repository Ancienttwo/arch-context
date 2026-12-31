import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { preparePublicContractsReleaseStage, cleanupPublicContractsReleaseStage, readSingleNpmPackEntry } from "../../../scripts/contracts-release-stage.mjs";
import { preparePublicSdkReleaseStage } from "../../../scripts/sdk-release-stage.mjs";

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
    const result = execFileSync(process.execPath, ["-e", 'import { readNativeContext } from "archctx-sdk"; import { nativeCliTransport } from "archctx-sdk/node"; console.log(typeof readNativeContext, typeof nativeCliTransport)'], { cwd: consumer, encoding: "utf8" });
    expect(result.trim()).toBe("function function");
  } finally {
    sdk.cleanup(); cleanupPublicContractsReleaseStage(contracts.workspace);
    rmSync(consumer, { recursive: true, force: true });
  }
}, 60_000);
