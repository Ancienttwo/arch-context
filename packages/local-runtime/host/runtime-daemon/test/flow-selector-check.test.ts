import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { failureIssues } from "@archcontext/contracts";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "@archcontext/local-runtime/code-facts-store";
import { initializeArchContextModel } from "@archcontext/local-runtime/model-store-yaml";
import { runFlowSelectorCheckCommand } from "../src/flow-selector-check";
import { gitCommandsOutsideCodeFactsRead, gitSpy } from "../../../code-facts/builtin-code-facts/test/git-spy";
import { incompleteCodeFactsFixture, indexCodeFactsFixture } from "../../../code-facts/builtin-code-facts/test/real-index";

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-flows-readonly-")));
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"]]) execFileSync("git", ["config", key, value!], { cwd: root, stdio: "pipe" });
  initializeArchContextModel(root, "Read-only flows");
  writeFileSync(join(root, ".archcontext/model/nodes/capability.architecture.context.yaml"), JSON.stringify({
    schemaVersion: "archcontext.node/v2", id: "capability.architecture.context", kind: "capability", name: "Read-only flows", status: "active", summary: "Prove entry calls render.",
    source: { include: ["src/**"], entrypoints: [{ id: "entrypoint.main", path: "src/main.ts", symbols: [{
      name: "entry", sinks: [{ id: "sink.render", path: "src/render.ts", symbol: "render" }]
    }] }] }
  }));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/main.ts"), 'import { render } from "./render";\nexport function entry() { return render(); }\n');
  const commit = (message: string) => {
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "pipe" });
    execFileSync("git", ["-c", "user.name=Flows Test", "-c", "user.email=flows@example.test", "commit", "-qm", message], { cwd: root, stdio: "pipe" });
  };
  writeFileSync(join(root, "src/render.ts"), 'export function render() { return "draft"; }\n');
  commit("draft");
  writeFileSync(join(root, "src/render.ts"), 'export function render() { return "result"; }\n');
  commit("result");
  return root;
}

function snapshot(root: string): unknown[] {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name);
    const stat = statSync(path, { bigint: true });
    return [name, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.isDirectory() ? snapshot(path) : readFileSync(path).toString("base64")];
  });
}

for (const state of ["missing", "incomplete", "ready", "stale", "foreign", "unopenable"] as const) {
  test(`no-sync preserves original checkout and store for ${state}`, async () => {
    const stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-flows-state-")));
    const prevState = process.env.ARCHCONTEXT_STATE_DIR;
    process.env.ARCHCONTEXT_STATE_DIR = stateRoot;
    const root = fixture();
    let other: string | undefined;
    try {
      const dbPath = defaultCodeFactsStorePath(root);
      if (state === "unopenable") {
        mkdirSync(dirname(dbPath), { recursive: true });
        writeFileSync(dbPath, "not a sqlite database\n");
      } else if (state !== "missing") {
        if (state === "incomplete") incompleteCodeFactsFixture(root);
        else indexCodeFactsFixture(root);
        Bun.gc(true);
      }
      if (state === "stale") writeFileSync(join(root, "src/render.ts"), 'export function render() { return "changed"; }\n');
      if (state === "foreign") {
        other = fixture();
        const otherDbPath = defaultCodeFactsStorePath(other);
        mkdirSync(dirname(otherDbPath), { recursive: true });
        symlinkSync(dbPath, otherDbPath);
      }
      const target = other ?? root;
      const before = snapshot(target);
      const result = runFlowSelectorCheckCommand(target, { noSync: true });
      if (state === "ready") {
        expect(result.ok).toBe(true);
        expect(result.data).toMatchObject({ selectors: [{ status: "proven" }] });
        const cli = fileURLToPath(new URL("../../../../surfaces/cli/bin/archctx", import.meta.url));
        const spy = process.platform === "win32" ? undefined : gitSpy();
        try {
          const env = { ...(spy?.env ?? process.env), ARCHCONTEXT_STATE_DIR: stateRoot };
          const output = execFileSync(process.execPath, [cli, "flows", "check", "--no-sync", "--json"], { cwd: target, encoding: "utf8", env });
          expect(JSON.parse(output)).toEqual(result);
          if (spy) {
            expect(spy.subcommands().some(command => command.startsWith("ls-files"))).toBe(true);
            expect(gitCommandsOutsideCodeFactsRead(spy.subcommands())).toEqual([]);
          }
        } finally { spy?.restore(); }
        expect(runFlowSelectorCheckCommand(target, { noSync: true })).toEqual(result);
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "AC_CODE_FACTS_UNAVAILABLE", reasonCode:
          state === "missing" ? "index-missing" : state === "foreign" || state === "unopenable" ? "index-open-failed" : "code-facts-read-not-ready"
        } });
        expect(failureIssues(result.error)).toEqual([]);
      }
      expect(snapshot(target)).toEqual(before);
    } finally {
      if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevState;
      Bun.gc(true);
      if (other) rmSync(other, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 60_000);
}

test("default flow check still syncs stale code facts", async () => {
  const stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-flows-sync-state-")));
  const prevState = process.env.ARCHCONTEXT_STATE_DIR;
  process.env.ARCHCONTEXT_STATE_DIR = stateRoot;
  const root = fixture();
  try {
    indexCodeFactsFixture(root);
    Bun.gc(true);
    writeFileSync(join(root, "src/render.ts"), 'export function render() { return "changed"; }\n');
    expect(runFlowSelectorCheckCommand(root, { noSync: true }).ok).toBe(false);
    utimesSync(join(root, "src/main.ts"), 1_700_000_000, 1_700_000_000);
    const gitIndex = readFileSync(join(root, ".git/index")).toString("hex");
    const cli = fileURLToPath(new URL("../../../../surfaces/cli/bin/archctx", import.meta.url));
    const synced = JSON.parse(execFileSync(process.execPath, [cli, "flows", "check", "--json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot }
    }));
    expect(synced.ok).toBe(true);
    expect(readFileSync(join(root, ".git/index")).toString("hex")).toBe(gitIndex);
    expect(runFlowSelectorCheckCommand(root, { noSync: true }).ok).toBe(true);
  } finally {
    if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
    else process.env.ARCHCONTEXT_STATE_DIR = prevState;
    Bun.gc(true);
    rmSync(root, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60_000);

test("default flow check in a fresh linked worktree shares repository code-facts.sqlite with zero .codegraph files (#608 / ADR-0059)", () => {
  const stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-flows-linked-state-")));
  const prevState = process.env.ARCHCONTEXT_STATE_DIR;
  process.env.ARCHCONTEXT_STATE_DIR = stateRoot;
  const root = fixture();
  const linked = `${root}-linked`;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  try {
    indexCodeFactsFixture(root);
    Bun.gc(true);
    git("worktree", "add", "-q", linked);
    const result = runFlowSelectorCheckCommand(linked);
    expect(result).toMatchObject({ ok: true, data: { selectors: [{ status: "proven" }] } });
    expect(existsSync(join(linked, ".codegraph"))).toBe(false);
    expect(existsSync(join(root, ".codegraph"))).toBe(false);
  } finally {
    if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
    else process.env.ARCHCONTEXT_STATE_DIR = prevState;
    Bun.gc(true);
    rmSync(linked, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60_000);

for (const mode of ["sync", "no-sync"] as const) test(`a source edit during the selector read refuses the ${mode} flow check`, () => {
  const stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-flows-race-state-")));
  const prevState = process.env.ARCHCONTEXT_STATE_DIR;
  process.env.ARCHCONTEXT_STATE_DIR = stateRoot;
  const root = fixture();
  const origRead = CodeFactsBlobStore.prototype.readBlobFacts;
  let edited = false;
  const spy = spyOn(CodeFactsBlobStore.prototype, "readBlobFacts").mockImplementation(function (this: CodeFactsBlobStore, key) {
    if (!edited) {
      edited = true;
      writeFileSync(join(root, "src/render.ts"), 'export function render() { return "edited"; }\n');
    }
    return origRead.call(this, key);
  });
  try {
    indexCodeFactsFixture(root);
    Bun.gc(true);
    const result = runFlowSelectorCheckCommand(root, { noSync: mode === "no-sync" });
    expect(edited).toBe(true);
    expect(result.ok).toBe(false);
  } finally {
    spy.mockRestore();
    if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
    else process.env.ARCHCONTEXT_STATE_DIR = prevState;
    Bun.gc(true);
    rmSync(root, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60_000);
