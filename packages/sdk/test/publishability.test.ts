import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { preparePublicContractsReleaseStage, cleanupPublicContractsReleaseStage, readSingleNpmPackEntry } from "../../../scripts/contracts-release-stage.mjs";
import { preparePublicSdkReleaseStage } from "../../../scripts/sdk-release-stage.mjs";

test("Bun consumer installs public SDK and contracts tarballs together without a backend package", () => {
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
      return `file:./${String(entry.filename)}`;
    }
    const contractTarball = pack(contracts.workspace), sdkTarball = pack(sdk.workspace);
    const isolatedTypebox = resolve(root, "packages/contracts/node_modules/@sinclair/typebox");
    const typeboxTarball = pack(existsSync(isolatedTypebox) ? isolatedTypebox : resolve(root, "node_modules/@sinclair/typebox"));
    expect(sdk.manifest.dependencies).toEqual({ "archctx-contracts": contracts.packageJson.version });
    writeFileSync(join(consumer, "package.json"), JSON.stringify({
      private: true, dependencies: { "archctx-contracts": contractTarball, "archctx-sdk": sdkTarball },
      overrides: { "archctx-contracts": contractTarball, "@sinclair/typebox": typeboxTarball }
    }));
    execFileSync(process.execPath, ["install", "--ignore-scripts", "--offline"], { cwd: consumer, stdio: "pipe" });
    // This test runs in Bun. Raw dependency TypeScript is not evidence of bare Node compatibility.
    const result = execFileSync(process.execPath, ["-e", 'import { readNativeContext, readModelSnapshot, readNativeContextSync, readModelSnapshotSync, nativeContextReadRequest, modelSnapshotReadRequest } from "archctx-sdk"; import { nativeCliTransport } from "archctx-sdk/node"; console.log(typeof readNativeContext, typeof readModelSnapshot, typeof readNativeContextSync, typeof readModelSnapshotSync, typeof nativeContextReadRequest, typeof modelSnapshotReadRequest, typeof nativeCliTransport)'], { cwd: consumer, encoding: "utf8" });
    expect(result.trim()).toBe("function function function function function function function");
  } finally {
    sdk.cleanup(); cleanupPublicContractsReleaseStage(contracts.workspace);
    rmSync(consumer, { recursive: true, force: true });
  }
}, 60_000);
