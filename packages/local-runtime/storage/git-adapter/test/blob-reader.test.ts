import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeContextError } from "@archcontext/contracts";
import { assertNativeGitRevision, decodeGitBlobBatch, decodeGitTreeEntries, readOnlyGit, readOnlyGitAsync } from "../src/blob-reader";
const objectId = (body: Buffer, algorithm = "sha1") => createHash(algorithm).update(`blob ${body.length}\0`).update(body).digest("hex");
const oid = objectId(Buffer.from("x"));
const blob = (body: Buffer, oid = objectId(body)) => Buffer.concat([Buffer.from(`${oid} blob ${body.length}\n`), body, Buffer.from("\n")]);
describe("checked Git blob reader", () => {
  test("exact raw bodies, binary newlines and empty blobs round trip in request order", () => {
    const body = Buffer.from("café\r\n\0last\n", "utf8");
    const other = objectId(Buffer.alloc(0), "sha256");
    expect(decodeGitBlobBatch(Buffer.concat([blob(body), blob(Buffer.alloc(0), other)]), [{ objectId: objectId(body), byteLength: body.length }, { objectId: other, byteLength: 0 }])).toEqual([body, Buffer.alloc(0)]);
  });
  test.each([
    ["wrong OID", Buffer.from(`${"b".repeat(40)} blob 1\nx\n`)],
    ["wrong type", Buffer.from(`${oid} tree 1\nx\n`)],
    ["missing", Buffer.from(`${oid} missing\n`)],
    ["missing header", Buffer.from("not terminated")],
    ["short body", Buffer.from(`${oid} blob 8\nx\n`)],
    ["bad terminator", Buffer.from(`${oid} blob 1\nx!`)],
    ["extra response", Buffer.from(`${oid} blob 1\nx\nextra`)]
  ])("refuses %s", (_name, bytes) => { expect(() => decodeGitBlobBatch(bytes, [{ objectId: oid }])).toThrow("native-context-blob-unavailable"); });
  test("recorded size mismatch and unsafe numeric size fail before body use", () => {
    expect(() => decodeGitBlobBatch(blob(Buffer.from("x")), [{ objectId: oid, byteLength: 2 }])).toThrow("native-context-blob-unavailable");
    expect(() => decodeGitBlobBatch(Buffer.from(`${oid} blob 9007199254740992\n`), [{ objectId: oid }])).toThrow("native-context-limit-exceeded");
  });
  test("corrupted body with a superficially correct header fails OID verification", () => {
    expect(() => decodeGitBlobBatch(Buffer.from(`${oid} blob 1\ny\n`), [{ objectId: oid }])).toThrow("native-context-blob-unavailable");
  });
  test("generic helper rejects filter/write-shaped arguments before spawning Git", async () => {
    expect(() => readOnlyGit("/missing/repo", "cat-file", ["--filters", "HEAD"])).toThrow("native-context-git-read-failed");
    expect(() => readOnlyGit("/missing/repo", "rev-parse", ["--output=outside"])).toThrow("native-context-git-read-failed");
    expect(() => readOnlyGit("/missing/repo", "checkout" as any, ["HEAD"])).toThrow("native-context-git-read-failed");
    await expect(readOnlyGitAsync("/missing/repo", "cat-file", ["--filters", "HEAD"])).rejects.toThrow("native-context-git-read-failed");
    await expect(readOnlyGitAsync("/missing/repo", "rev-parse", ["HEAD"])).rejects.toMatchObject({ reasonCode: "native-context-git-read-failed", details: { category: "unavailable" } });
  });
  test("history log accepts only its fixed NUL-delimited shape", () => {
    const sha = readOnlyGit(process.cwd(), "rev-parse", ["HEAD"]).toString().trim();
    const args = ["--first-parent", "--reverse", "-z", "--format=%H%x00%cI%x00%s", sha, "--", ".archcontext/model", ".archcontext/manifest.yaml"];
    const fields = readOnlyGit(process.cwd(), "log", args).toString().split("\0");
    expect(fields.pop()).toBe("");
    expect(fields.length % 3).toBe(0);
    expect(fields.filter((_, index) => index % 3 === 0).every(rev => /^[a-f0-9]{40,64}$/.test(rev))).toBe(true);
    expect(() => readOnlyGit(process.cwd(), "log", args.filter(arg => arg !== "-z"))).toThrow("native-context-git-read-failed");
    const root = mkdtempSync(join(tmpdir(), "archctx-signed-log-"));
    try {
      const key = join(root, "test-signing-key");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
      const git = (...input: string[]) => execFileSync("git", input, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      git("init", "-q");
      git("config", "user.name", "History Test"); git("config", "user.email", "history@example.test");
      git("config", "gpg.format", "ssh"); git("config", "user.signingkey", key);
      git("config", "commit.gpgSign", "true"); git("config", "log.showSignature", "true");
      mkdirSync(join(root, ".archcontext/model/nodes"), { recursive: true });
      writeFileSync(join(root, ".archcontext/model/nodes/node.yaml"), "test\n");
      git("add", ".archcontext"); git("commit", "-qm", "signed model");
      const signedSha = git("rev-parse", "HEAD");
      expect(git("cat-file", "commit", signedSha)).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
      const signedArgs = [...args]; signedArgs[4] = signedSha;
      const signedFields = readOnlyGit(root, "log", signedArgs).toString().split("\0");
      expect(signedFields[0]).toBe(signedSha);
      expect(signedFields[2]).toBe("signed model");
      expect(signedFields[3]).toBe("");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("file, total and protocol bounds are independently enforced", () => {
    const body = blob(Buffer.from("123"));
    const request = { objectId: objectId(Buffer.from("123")) };
    expect(() => decodeGitBlobBatch(body, [request], { fileBytes: 2, inputBytes: 9, responseBytes: 100 })).toThrow("native-context-limit-exceeded");
    expect(() => decodeGitBlobBatch(body, [request], { fileBytes: 9, inputBytes: 2, responseBytes: 100 })).toThrow("native-context-limit-exceeded");
    expect(() => decodeGitBlobBatch(body, [request], { fileBytes: 9, inputBytes: 9, responseBytes: body.length - 1 })).toThrow("native-context-limit-exceeded");
    expect(decodeGitBlobBatch(body, [request], { fileBytes: 3, inputBytes: 3, responseBytes: body.length })[0]!.toString()).toBe("123");
  });
  test("NUL tree records preserve quoted-looking names and SHA-256 object IDs", () => {
    const path = 'src/"café".yaml';
    const entries = decodeGitTreeEntries(Buffer.from(`100644 blob ${"b".repeat(64)} 42\t${path}\0`));
    expect(entries).toEqual([{ mode: "100644", type: "blob", objectId: "b".repeat(64), byteLength: 42, path, utf8Valid: true }]);
  });
  test("invalid UTF-8 names are retained as unsafe evidence instead of erased", () => {
    const entry = decodeGitTreeEntries(Buffer.concat([Buffer.from(`120000 blob ${oid} 1\t.archcontext/model/nodes/`), Buffer.from([0xff]), Buffer.from(".yaml\0")]))[0]!;
    expect(entry.utf8Valid).toBe(false); expect(entry.mode).toBe("120000");
  });
  test.each([Buffer.from(`100644 blob ${oid}\ta.yaml`), Buffer.from("bad\tx\0"), Buffer.from(`100644 blob ${oid}\t\0`)])("malformed tree record cannot become an empty tree", bytes => { expect(() => decodeGitTreeEntries(bytes)).toThrow(); });
  test.each(["", "--output=outside", "-v", "main ref", "a\n", "a\0", "a\x01", "a\x7f"])("unsafe revision %j fails before Git", ref => { expect(() => assertNativeGitRevision(ref)).toThrow("native-context-ref-unsafe"); });
  test("safe commit-ish forms survive the shared lexical guard", () => {
    for (const ref of ["HEAD", "HEAD~1", "v1.2.3", oid, "refs/heads/topic", "a".repeat(64)]) expect(() => assertNativeGitRevision(ref)).not.toThrow();
  });
  test("Git output cap is typed and contains no stderr body", async () => {
    const read = [
      async () => readOnlyGit(process.cwd(), "rev-parse", ["HEAD"], { maxBytes: 1 }),
      () => readOnlyGitAsync(process.cwd(), "rev-parse", ["HEAD"], { maxBytes: 1 })
    ];
    for (const attempt of read) {
      const error = await attempt().then(() => new Error("expected cap failure"), (caught: unknown) => caught);
      expect(error).toBeInstanceOf(NativeContextError);
      expect((error as NativeContextError).reasonCode).toBe("native-context-limit-exceeded");
      expect((error as NativeContextError).details).not.toHaveProperty("stderr");
    }
  });
  test("the async reader returns the synchronous reader's bytes, input included, and maps a failed Git", async () => {
    const head = readOnlyGit(process.cwd(), "rev-parse", ["HEAD"]);
    expect(await readOnlyGitAsync(process.cwd(), "rev-parse", ["HEAD"])).toEqual(head);
    const input = `${head.toString("utf8").trim()}\n`;
    expect(await readOnlyGitAsync(process.cwd(), "cat-file", ["--batch-check"], { input })).toEqual(readOnlyGit(process.cwd(), "cat-file", ["--batch-check"], { input }));
    await expect(readOnlyGitAsync(process.cwd(), "rev-parse", ["--verify", "--end-of-options", "refs/heads/archctx-missing-ref"])).rejects.toMatchObject({
      reasonCode: "native-context-git-read-failed",
      details: { operation: "rev-parse", category: "unavailable" }
    });
  });
});
