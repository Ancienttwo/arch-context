import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ARCHCONTEXT_PRODUCT_VERSION, FailureError } from "@archcontext/contracts";
import { initializeArchContextModel } from "../../storage/model-store-yaml/src/index";
import { daemonControlPaths, runtimeStatePaths } from "../../storage/runtime-state-paths/src/index";
import {
  HostClient,
  SingletonHostServer,
  connectSingletonHostClient,
  isDaemonLockHeld,
  readDaemonConnectionFile,
  resolveHostRequestScope,
  shutdownSingletonHost,
  type HostStatusSnapshot
} from "../src/index";
import { compareProductVersions } from "../src/client";
import { acquireOsLock } from "../../storage/local-store-sqlite/src/os-lock";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const CLI_ENTRY = join(REPO_ROOT, "packages/surfaces/cli/src/main.ts");
const MAX_RSS_BYTES = 140 * 1024 * 1024;
const RSS_SETTLE_DELTA_BYTES = 1024 * 1024;
const RSS_SETTLE_INTERVAL_MS = 100;
const RSS_SETTLE_CAP_MS = 3_000;

const tempDirs: string[] = [];
const stateRootsToStop: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Host Test", "-c", "user.email=host-test@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
}

/**
 * Right after a request burst the daemon is still returning memory to the OS, so one RSS reading
 * depends on wall time. Sample until two consecutive readings differ by less than 1 MiB, or until
 * the cap; the caller asserts on the last sample either way.
 */
async function settledDaemonStatus(client: HostClient): Promise<{ status: HostStatusSnapshot; samples: number }> {
  const deadline = Date.now() + RSS_SETTLE_CAP_MS;
  let status = await client.status();
  let samples = 1;
  while (Date.now() < deadline) {
    await new Promise((resolveSleep) => setTimeout(resolveSleep, RSS_SETTLE_INTERVAL_MS));
    const next = await client.status();
    samples += 1;
    const delta = Math.abs(next.rssBytes - status.rssBytes);
    status = next;
    if (delta < RSS_SETTLE_DELTA_BYTES) break;
  }
  return { status, samples };
}

function writeSource(root: string, relPath: string, body: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body, "utf8");
}

function createFixtureRepo(baseDir: string, name: string): {
  primary: string;
  worktrees: string[];
} {
  const primary = join(baseDir, name);
  mkdirSync(primary, { recursive: true });
  git(primary, "init", "-q");
  writeSource(primary, "src/core/math.ts", `export function add_${name}(a: number, b: number): number {\n  return a + b;\n}\n`);
  writeSource(primary, "src/app/main.ts", `import { add_${name} } from "../core/math";\nexport function run_${name}(): number {\n  return add_${name}(1, 2);\n}\n`);
  writeSource(primary, "scripts/check.py", `def check_${name}(value: str) -> str:\n    return value.strip()\n`);
  initializeArchContextModel(primary, `Host Fixture ${name}`, { noHooks: true, noSkills: true, noInstructions: true });
  git(primary, "add", "-A");
  git(primary, "commit", "-qm", `initial ${name}`);

  const worktrees = [primary];
  for (let i = 1; i <= 5; i += 1) {
    const wt = join(baseDir, `${name}-wt-${i}`);
    git(primary, "worktree", "add", "-q", "-b", `${name}-branch-${i}`, wt);
    worktrees.push(wt);
  }
  return { primary, worktrees };
}

function runCliSubprocess(cwd: string, stateRoot: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: {
        ...process.env,
        DO_NOT_TRACK: "1",
        ARCHCONTEXT_STATE_DIR: stateRoot
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      rejectPromise(new Error(`CLI timed out: archctx ${args.join(" ")}: ${stderr || stdout}`));
    }, 30_000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

interface ForeignDaemonOptions {
  /** Takes this archctx's daemon lock, as a daemon of this version does; an earlier archctx does not. */
  holdsLock?: boolean;
  /** reply: answer, then stop after `drainMs`. ignore: answer and keep running. drop: close the connection without a reply, then stop. */
  onShutdown?: "reply" | "ignore" | "drop";
  drainMs?: number;
  /** Leave the connection record and socket file behind when it stops. */
  leaveFiles?: boolean;
}

/**
 * A daemon process stand-in that publishes the connection file and answers ping. An earlier
 * archctx answers `host.shutdown` at once and drains afterwards; it never holds this version's lock.
 */
async function startForeignDaemon(stateRoot: string, productVersion: string | undefined, options: ForeignDaemonOptions = {}) {
  const { holdsLock = false, onShutdown = "reply", drainMs = 0, leaveFiles = false } = options;
  const control = daemonControlPaths(stateRoot);
  mkdirSync(control.daemonDir, { recursive: true, mode: 0o700 });
  const lock = holdsLock ? acquireOsLock(control.daemonLockPath)! : undefined;
  const token = "foreign-daemon-token";
  const methods: string[] = [];
  let stoppedAt: number | undefined;
  const stop = () => {
    if (stoppedAt !== undefined) return;
    // Closing a listener unlinks its socket file, so a stand-in that leaves files keeps listening.
    if (!leaveFiles) {
      server.close();
      rmSync(control.daemonConnectionPath, { force: true });
      rmSync(control.daemonSocketPath, { force: true });
    }
    lock?.release();
    stoppedAt = Date.now();
  };
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
        const request = JSON.parse(buffer.slice(0, index)) as { id: string; method: string };
        buffer = buffer.slice(index + 1);
        methods.push(request.method);
        if (request.method === "host.shutdown" && onShutdown === "drop") {
          socket.destroy();
          setTimeout(stop, drainMs);
          return;
        }
        const result = request.method === "host.ping"
          ? { ok: true, pid: process.pid, state: "Ready", ...(productVersion !== undefined ? { productVersion } : {}) }
          : { ok: true, pid: process.pid, state: "Draining", localStorePaths: [], codeFactsStorePaths: [] };
        socket.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
        if (request.method === "host.shutdown" && onShutdown === "reply") {
          // As a real daemon does, the record turns Draining at once and the drain follows.
          writeRecord("Draining");
          setTimeout(stop, drainMs);
        }
      }
    });
  });
  await new Promise<void>((resolveListen) => server.listen(control.daemonSocketPath, resolveListen));
  const writeRecord = (state: "Ready" | "Draining") => writeFileSync(control.daemonConnectionPath, JSON.stringify({
    schemaVersion: "archcontext.daemon-connection/v1",
    pid: process.pid,
    socketPath: control.daemonSocketPath,
    stateRoot,
    startedAt: new Date().toISOString(),
    state,
    protocolVersion: 1,
    token,
    idleTimeoutMs: 900_000,
    maxOpenRepos: 16
  }));
  writeRecord("Ready");
  return {
    control,
    methods,
    stoppedAt: () => stoppedAt,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())).finally(() => lock?.release())
  };
}

/** A POSIX socket file with no listener, as a daemon killed by SIGKILL leaves it. */
async function staleSocket(path: string): Promise<void> {
  const bound = `${path}.bind`;
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(bound, resolveListen));
  linkSync(bound, path);
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

afterEach(async () => {
  for (const stateRoot of stateRootsToStop.splice(0)) {
    await shutdownSingletonHost(stateRoot).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("machine-wide singleton archctxd host & shared pools", () => {
  test("serves 3 real git repos x 6 worktrees (18 concurrent worktrees) from 1 daemon PID under 140 MB RSS and evicts removed worktrees", async () => {
    const workspace = makeTempDir("archctx-singleton-18wt-");
    const stateRoot = join(workspace, "state");
    stateRootsToStop.push(stateRoot);

    const repoA = createFixtureRepo(workspace, "repo_alpha");
    const repoB = createFixtureRepo(workspace, "repo_beta");
    const repoC = createFixtureRepo(workspace, "repo_gamma");
    const allWorktrees = [...repoA.worktrees, ...repoB.worktrees, ...repoC.worktrees];
    expect(allWorktrees).toHaveLength(18);

    // Dirty one worktree per repo so worktree overlays and shared git blob cache both run.
    writeSource(repoA.worktrees[2]!, "src/app/extra.ts", "export const extraA = 42;\n");
    writeSource(repoB.worktrees[3]!, "src/app/extra.ts", "export const extraB = 84;\n");
    writeSource(repoC.worktrees[4]!, "src/app/extra.ts", "export const extraC = 126;\n");

    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot };
    const clients = allWorktrees.map(() => new HostClient({ stateRoot, env }));

    try {
      // Cold-start auto-spawn + concurrent 18-worktree code-facts sync & checkpoint read.
      const syncStartMs = performance.now();
      const syncResults = await Promise.all(
        allWorktrees.map(async (wt, index) => {
          const client = clients[index]!;
          const scope = resolveHostRequestScope(wt, env);
          const syncRes = await client.request<{
            daemonPid: number;
            storageRepositoryId: string;
            storageWorkspaceId: string;
            treeFactsDigest: string;
            insertedBlobs: number;
          }>("host.codeFacts.sync", scope);
          const checkpointRes = await client.request<{
            daemonPid: number;
            envelope: { ok: boolean; data?: { schemaVersion: string } };
          }>("host.checkpointRead", scope, { changedPaths: ["src/app/main.ts"] });
          return { wt, scope, syncRes, checkpointRes };
        })
      );
      const concurrentElapsedMs = performance.now() - syncStartMs;

      const uniqueDaemonPids = new Set(syncResults.map((entry) => entry.syncRes.daemonPid));
      expect(uniqueDaemonPids.size).toBe(1);
      for (const entry of syncResults) {
        expect(entry.checkpointRes.daemonPid).toBe(entry.syncRes.daemonPid);
        expect(entry.checkpointRes.envelope.ok).toBe(true);
        expect(entry.checkpointRes.envelope.data?.schemaVersion).toBe("archcontext.architecture-debt/v1");
      }

      // Also verify ContractDriftPacketV1 verifyGreen & debtDelta RPCs reuse the exact same singleton PID.
      const verifyGreenRpc = await clients[0]!.checkpointRead(syncResults[0]!.scope, {
        changedPaths: ["src/app/main.ts"],
        verifyGreen: true
      });
      const debtDeltaRpc = await clients[1]!.debtDelta(syncResults[1]!.scope, {
        changedPaths: ["src/app/main.ts"]
      });
      expect(verifyGreenRpc.daemonPid).toBe(syncResults[0]!.syncRes.daemonPid);
      expect(debtDeltaRpc.daemonPid).toBe(syncResults[0]!.syncRes.daemonPid);
      expect(verifyGreenRpc.envelope.ok).toBe(true);
      expect(debtDeltaRpc.envelope.ok).toBe(true);
      expect((verifyGreenRpc.envelope.data as any)?.schemaVersion).toBe("archcontext.contract-drift-packet/v1");
      expect((debtDeltaRpc.envelope.data as any)?.schemaVersion).toBe("archcontext.contract-drift-packet/v1");
      const based = await clients[2]!.debtDelta(syncResults[2]!.scope, { baseRef: "HEAD" });
      for (const result of [verifyGreenRpc, debtDeltaRpc, based]) {
        expect(result.envelope).toMatchObject({
          ok: true, data: { measurement: "unconfigured", activeIntents: [], light: "yellow", autoExtinguishReady: false }
        });
      }
      expect(based.envelope.data).toMatchObject({ provenance: { comparisonScope: "base-to-worktree", filesEvaluated: 1 } });
      expect(syncResults[0]!.checkpointRes.envelope.data).not.toHaveProperty("contractDrift");
      const missing = await clients[0]!.debtDelta(syncResults[0]!.scope, { baseRef: "missing-intent-base" });
      expect(missing.envelope).toMatchObject({ ok: false, error: { code: "AC_PRECONDITION_FAILED", reasonCode: "intent-base-unresolved" } });
      await expect(clients[0]!.request("host.debtDelta", syncResults[0]!.scope, { baseRef: 1 }))
        .rejects.toMatchObject({ code: "AC_SCHEMA_INVALID", reasonCode: "rpc-input-invalid" });

      // Clean linked worktrees of the same repo share identical storageRepositoryId & blob_sha256 cache.
      const repoAIds = new Set(syncResults.slice(0, 6).map((r) => r.syncRes.storageRepositoryId));
      const repoBIds = new Set(syncResults.slice(6, 12).map((r) => r.syncRes.storageRepositoryId));
      const repoCIds = new Set(syncResults.slice(12, 18).map((r) => r.syncRes.storageRepositoryId));
      expect(repoAIds.size).toBe(1);
      expect(repoBIds.size).toBe(1);
      expect(repoCIds.size).toBe(1);
      expect(new Set([...repoAIds, ...repoBIds, ...repoCIds]).size).toBe(3);

      // Clean worktrees in repoA agree on treeFactsDigest while the dirty worktree differs.
      expect(syncResults[0]!.syncRes.treeFactsDigest).toBe(syncResults[1]!.syncRes.treeFactsDigest);
      expect(syncResults[2]!.syncRes.treeFactsDigest).not.toBe(syncResults[0]!.syncRes.treeFactsDigest);

      // Control files reside under <stateRoot>/daemon/.
      const control = daemonControlPaths(stateRoot);
      expect(existsSync(control.daemonConnectionPath)).toBe(true);
      expect(existsSync(control.daemonLockPath)).toBe(true);
      expect(existsSync(control.daemonLogPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(existsSync(control.daemonSocketPath)).toBe(true);
      }

      // Also hit worktrees concurrently with daemon-backed CLI `validate` + `status` calls.
      const cliStatuses = await Promise.all(
        allWorktrees.slice(0, 6).map(async (wt) => {
          const valOut = await runCliSubprocess(wt, stateRoot, ["validate", "--json"]);
          expect(valOut.code, valOut.stderr || valOut.stdout).toBe(0);
          expect(JSON.parse(valOut.stdout).ok).toBe(true);
          const out = await runCliSubprocess(wt, stateRoot, ["status", "--json"]);
          expect(out.code, out.stderr || out.stdout).toBe(0);
          return JSON.parse(out.stdout);
        })
      );
      for (const st of cliStatuses) {
        expect(st.ok).toBe(true);
        expect(st.data.mode).toBe("singleton-daemon");
        expect(st.data.sessions).toBe(1);
        uniqueDaemonPids.add(st.data.daemonPid);
      }
      expect(uniqueDaemonPids.size).toBe(1);

      // Verify daemon status: 18 active worktrees, 3 open repos, WASM loaded, RSS <= 140 MB.
      const { status, samples } = await settledDaemonStatus(clients[0]!);
      console.log(`archctxd settled rssBytes=${status.rssBytes} samples=${samples}`);
      expect(status.state).toBe("Ready");
      expect(status.openRepoCount).toBe(3);
      expect(status.activeWorktrees).toHaveLength(18);
      expect(status.wasmPreloaded).toBe(true);
      expect(status.rssBytes).toBeLessThanOrEqual(MAX_RSS_BYTES);
      expect(concurrentElapsedMs).toBeLessThan(15_000);

      // Explicit (repositoryAnchor, workspaceRoot) scope is required on RPC requests.
      await expect(clients[0]!.request("host.codeFacts.inspect")).rejects.toMatchObject({
        code: "AC_SCHEMA_INVALID",
        reasonCode: "rpc-input-invalid"
      });

      // Remove 2 worktrees with `git worktree remove --force` and verify immediate eviction.
      const removedWtA = repoA.worktrees[5]!;
      const removedScopeA = resolveHostRequestScope(removedWtA, env);
      git(repoA.primary, "worktree", "remove", "--force", removedWtA);
      await expect(clients[0]!.request("host.codeFacts.inspect", removedScopeA)).rejects.toMatchObject({
        code: "AC_REPO_NOT_FOUND",
        reasonCode: "git-worktree-required"
      });
      const statusAfterOneRemoval = await clients[0]!.status();
      expect(statusAfterOneRemoval.activeWorktrees.map((w) => w.workspaceRoot)).not.toContain(removedScopeA.workspaceRoot);
      expect(statusAfterOneRemoval.activeWorktrees).toHaveLength(17);

      // Removing a worktree without targeting it directly also sweeps immediately on next host.status/request.
      const removedWtB = repoB.worktrees[5]!;
      const removedScopeB = resolveHostRequestScope(removedWtB, env);
      git(repoB.primary, "worktree", "remove", "--force", removedWtB);
      const statusAfterSweep = await clients[0]!.status();
      expect(statusAfterSweep.activeWorktrees.map((w) => w.workspaceRoot)).not.toContain(removedScopeB.workspaceRoot);
      expect(statusAfterSweep.activeWorktrees).toHaveLength(16);

      // Removing ALL remaining worktrees of repoC immediately closes & evicts repoC from the SQLite handle pool.
      for (const wt of repoC.worktrees.slice(1)) {
        git(repoC.primary, "worktree", "remove", "--force", wt);
      }
      rmSync(repoC.primary, { recursive: true, force: true });
      const statusAfterRepoCRemoved = await clients[0]!.status();
      expect(statusAfterRepoCRemoved.openRepoCount).toBe(2);
      expect(statusAfterRepoCRemoved.activeWorktrees).toHaveLength(10);
    } finally {
      for (const c of clients) c.close();
    }
  }, 60_000);

  test("enforces LRU maxOpenRepos = 16 SQLite handle pool limit across 18 distinct repositories", async () => {
    const workspace = makeTempDir("archctx-singleton-lru-");
    const stateRoot = join(workspace, "state");
    stateRootsToStop.push(stateRoot);
    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot };

    const repos: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      const repoDir = join(workspace, `lru_repo_${i}`);
      mkdirSync(repoDir, { recursive: true });
      git(repoDir, "init", "-q");
      writeSource(repoDir, "src/index.ts", `export const id_${i} = ${i};\n`);
      git(repoDir, "add", "-A");
      git(repoDir, "commit", "-qm", `repo ${i}`);
      repos.push(repoDir);
    }

    const client = await connectSingletonHostClient({ stateRoot, env });
    try {
      for (const repoDir of repos) {
        const scope = resolveHostRequestScope(repoDir, env);
        await client.request("host.codeFacts.sync", scope);
      }
      const status = await client.status();
      expect(status.maxOpenRepos).toBe(16);
      expect(status.openRepoCount).toBe(16);
      expect(status.totalEvictions).toBeGreaterThanOrEqual(2);
      // Oldest 2 repos were evicted from open pool while remaining 16 stay open.
      const repo0Id = runtimeStatePaths(repos[0]!, env).storageRepositoryId;
      const repo17Id = runtimeStatePaths(repos[17]!, env).storageRepositoryId;
      expect(status.openRepoIds).not.toContain(repo0Id);
      expect(status.openRepoIds).toContain(repo17Id);

      // Accessing evicted repo0 transparently re-opens it and evicts another LRU entry.
      await client.request("host.codeFacts.inspect", resolveHostRequestScope(repos[0]!, env));
      const afterReopen = await client.status();
      expect(afterReopen.openRepoCount).toBe(16);
      expect(afterReopen.openRepoIds).toContain(repo0Id);
    } finally {
      client.close();
    }
  }, 60_000);

  test("recovers from stale socket/lock and measures cold-start auto-spawn + idle hibernation lifecycle", async () => {
    const workspace = makeTempDir("archctx-singleton-lifecycle-");
    const stateRoot = join(workspace, "state");
    const repo = join(workspace, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    writeSource(repo, "src/index.ts", "export const life = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "life");

    // 1. Seed the files of a daemon that died (a free lock, its connection record and socket file)
    // and a lock file of the earlier JSON format, and verify transparent recovery.
    const control = daemonControlPaths(stateRoot);
    mkdirSync(control.daemonDir, { recursive: true });
    acquireOsLock(control.daemonLockPath)!.release();
    const legacyLock = join(control.daemonDir, "archctxd.lock");
    writeFileSync(legacyLock, JSON.stringify({ kind: "daemon", pid: process.pid, token: "legacy" }));
    writeFileSync(control.daemonConnectionPath, JSON.stringify({
      schemaVersion: "archcontext.daemon-connection/v1",
      pid: 999_991,
      socketPath: control.daemonSocketPath,
      stateRoot,
      startedAt: "2026-01-01T00:00:00.000Z",
      state: "Ready",
      protocolVersion: 1,
      token: "stale-conn-token",
      idleTimeoutMs: 900_000,
      maxOpenRepos: 16
    }));
    if (process.platform !== "win32") await staleSocket(control.daemonSocketPath);

    const coldStartMs = performance.now();
    const spawnedClient = await connectSingletonHostClient({
      stateRoot,
      idleTimeoutMs: 180,
      env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot }
    });
    const coldPingElapsedMs = performance.now() - coldStartMs;
    const spawnedPid = spawnedClient.getDaemonPid()!;
    expect(spawnedPid).toBeGreaterThan(0);
    expect(spawnedPid).not.toBe(999_991);
    expect(coldPingElapsedMs).toBeLessThan(2_000);
    spawnedClient.close();

    // 2. Verify idle graceful exit removes the connection record and releases the lock after idleTimeoutMs.
    const exitDeadline = Date.now() + 5_000;
    while (Date.now() < exitDeadline && (isDaemonLockHeld(control) || existsSync(control.daemonConnectionPath))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(isDaemonLockHeld(control)).toBe(false);
    expect(existsSync(control.daemonConnectionPath)).toBe(false);
    expect(readDaemonConnectionFile(control.daemonConnectionPath)).toBeUndefined();
    expect(readFileSync(legacyLock, "utf8")).toContain("legacy");

    // 2b. A connection record that names a live, unrelated process proves nothing while the lock is free.
    const reusedPid = process.ppid;
    writeFileSync(control.daemonConnectionPath, JSON.stringify({
      schemaVersion: "archcontext.daemon-connection/v1",
      pid: reusedPid,
      socketPath: control.daemonSocketPath,
      stateRoot,
      startedAt: "2026-01-01T00:00:00.000Z",
      state: "Ready",
      protocolVersion: 1,
      token: "reused-pid-conn-token",
      idleTimeoutMs: 900_000,
      maxOpenRepos: 16
    }));
    if (process.platform !== "win32") await staleSocket(control.daemonSocketPath);
    const recoveredClient = await connectSingletonHostClient({
      stateRoot,
      connectTimeoutMs: 5_000,
      env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot }
    });
    const recoveredPid = recoveredClient.getDaemonPid()!;
    expect(recoveredPid).not.toBe(reusedPid);
    expect(readDaemonConnectionFile(control.daemonConnectionPath)?.pid).toBe(recoveredPid);
    expect(await recoveredClient.shutdown()).toEqual({ outcome: "stopped", pid: recoveredPid });
    expect(isDaemonLockHeld(control)).toBe(false);
    // A stop of a state root without a live daemon starts nothing.
    expect(await shutdownSingletonHost(stateRoot)).toEqual({ outcome: "not-running" });
    expect(existsSync(control.daemonConnectionPath)).toBe(false);

    // 3. Verify explicit lifecycle state transitions Hibernated -> Starting -> Ready -> Draining -> Hibernated.
    const serverStateRoot = join(workspace, "server-state");
    let drainedReason: string | undefined;
    const server = new SingletonHostServer({
      stateRoot: serverStateRoot,
      idleTimeoutMs: 120,
      preloadWasmOnStart: false,
      onDrainComplete: (reason) => {
        drainedReason = reason;
      }
    });
    expect(server.getState()).toBe("Hibernated");
    await server.start();
    expect(server.getState()).toBe("Ready");

    const waitIdleDeadline = Date.now() + 3_000;
    while (Date.now() < waitIdleDeadline && server.getState() !== "Hibernated") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(drainedReason).toBe("idle");
    expect(server.getState()).toBe("Hibernated");
    expect(server.stateTransitions).toEqual(["Hibernated", "Starting", "Ready", "Draining", "Hibernated"]);
  }, 30_000);

  test("a stop reports an unclean exit with its leftovers and removes none of them", async () => {
    const stateRoot = join(makeTempDir("archctx-singleton-unclean-"), "state");
    stateRootsToStop.push(stateRoot);
    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot };
    const client = await connectSingletonHostClient({ stateRoot, connectTimeoutMs: 5_000, env });
    const pid = client.getDaemonPid()!;
    client.close();
    const control = daemonControlPaths(stateRoot);
    // A cache store whose writer died: its files stay beside the store.
    const workspaceDir = join(stateRoot, "repositories", "repo.fixture", "worktrees", "ws.fixture");
    mkdirSync(workspaceDir, { recursive: true });
    const cacheWal = join(workspaceDir, "local-cache-v2.sqlite-wal");
    writeFileSync(cacheWal, "");

    // The stop reads the connection record before its first await; the daemon dies before it drains.
    const stopping = shutdownSingletonHost(stateRoot);
    process.kill(pid, "SIGKILL");
    const result = await stopping;
    const left = [control.daemonConnectionPath, ...(process.platform === "win32" ? [] : [control.daemonSocketPath]), cacheWal];
    expect(result).toEqual({ outcome: "unclean", pid, leftovers: left });
    expect(isDaemonLockHeld(control)).toBe(false);
    for (const path of left) expect(existsSync(path)).toBe(true);
  }, 30_000);

  test("serves only callers with its policy environment, drains in-flight requests and never resends a dispatched request", async () => {
    const workspace = makeTempDir("archctx-singleton-drain-");
    const repo = join(workspace, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    writeSource(repo, "src/index.ts", "export const drain = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "drain");

    const stateRoot = join(workspace, "state");
    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot };
    const server = new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, drainTimeoutMs: 5_000, preloadWasmOnStart: false });
    await server.start();
    const scope = resolveHostRequestScope(repo, env);
    const client = new HostClient({ stateRoot, env });
    const otherPolicy = new HostClient({
      stateRoot,
      env: { ...env, ARCHCONTEXT_EGRESS_MODE: process.env.ARCHCONTEXT_EGRESS_MODE === "local-only" ? "configured" : "local-only" }
    });
    let release: () => void = () => undefined;
    try {
      // The daemon's policy environment is the only one it serves; it refuses a caller that differs.
      await expect(otherPolicy.request("host.codeFacts.inspect", scope)).rejects.toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "runtime-policy-env-mismatch"
      });
      await expect(otherPolicy.request("daemon.validate", scope, {}, { localStorePath: join(workspace, "store.sqlite") })).rejects.toMatchObject({
        reasonCode: "runtime-policy-env-mismatch"
      });
      expect((await otherPolicy.status()).state).toBe("Ready");
      await expect(client.request("host.codeFacts.inspect", scope)).resolves.toMatchObject({ daemonPid: process.pid });
      // The caller resolves the local store; the daemon never falls back to its own environment.
      await expect(client.request("daemon.validate", scope)).rejects.toMatchObject({ reasonCode: "rpc-input-invalid" });

      // A drain waits for the in-flight request before it stops anything.
      let entered = false;
      const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
      const sweep = server.pool.evictMissingWorktrees.bind(server.pool);
      server.pool.evictMissingWorktrees = async () => {
        entered = true;
        await gate;
        return sweep();
      };
      const inFlight = client.status();
      while (!entered) await new Promise((r) => setTimeout(r, 5));
      let drained = false;
      const drain = server.drainAndStop("shutdown").then(() => { drained = true; });
      await new Promise((r) => setTimeout(r, 150));
      expect(server.getState()).toBe("Draining");
      expect(drained).toBe(false);
      release();
      await expect(inFlight).resolves.toMatchObject({ pid: process.pid, state: "Draining" });
      await drain;
      expect(server.getState()).toBe("Hibernated");
    } finally {
      release();
      client.close();
      otherPolicy.close();
      await server.drainAndStop("shutdown");
    }

    // Past the drain bound the host closes the connection; the client reports the loss and does not
    // send the request again (a resend would spawn a daemon with this spawn command and fail differently).
    const timeoutStateRoot = join(workspace, "timeout-state");
    const timeoutEnv = { ...process.env, ARCHCONTEXT_STATE_DIR: timeoutStateRoot };
    const stuckServer = new SingletonHostServer({ stateRoot: timeoutStateRoot, idleTimeoutMs: 60_000, drainTimeoutMs: 50, preloadWasmOnStart: false });
    await stuckServer.start();
    const control = daemonControlPaths(timeoutStateRoot);
    const stuckClient = new HostClient({
      stateRoot: timeoutStateRoot,
      env: timeoutEnv,
      connectTimeoutMs: 1_000,
      spawnCommand: { command: process.execPath, args: ["-e", "process.exit(3)"] }
    });
    let releaseStuck: () => void = () => undefined;
    try {
      let entered = false;
      const stuckGate = new Promise<void>((resolveGate) => { releaseStuck = resolveGate; });
      stuckServer.pool.evictMissingWorktrees = async () => {
        entered = true;
        await stuckGate;
        return 0;
      };
      const dispatched = stuckClient.request("host.status");
      while (!entered) await new Promise((r) => setTimeout(r, 5));
      if (process.platform === "win32") {
        // Windows refuses to rename over a file that another handle holds open, so nobody can replace
        // the held lock file there.
        await stuckServer.drainAndStop("shutdown");
        await expect(dispatched).rejects.toThrow("Host daemon connection closed");
      } else {
        // Someone replaced the lock file, so another host can lock the new one: this host must leave
        // the published socket and connection record alone.
        const replaced = `${control.daemonLockPath}.replaced`;
        acquireOsLock(replaced)!.release();
        renameSync(replaced, control.daemonLockPath);
        await stuckServer.drainAndStop("lock-lost");
        await expect(dispatched).rejects.toThrow("Host daemon connection closed");
        expect(existsSync(control.daemonSocketPath)).toBe(true);
        expect(existsSync(control.daemonConnectionPath)).toBe(true);
      }
    } finally {
      releaseStuck();
      stuckClient.close();
      await stuckServer.drainAndStop("shutdown");
    }
  }, 30_000);
});

/** A file type and, for a symlink, its target: what a refusal must leave as it was. */
function pathShape(path: string): string {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return `symlink:${readlinkSync(path)}`;
  if (stat.isDirectory()) return "directory";
  return `file:${readFileSync(path, "utf8")}`;
}

describe("daemon control files", () => {
  test("a daemon starts only over control files it can prove stale and leaves anything else untouched", async () => {
    const workspace = makeTempDir("archctx-control-files-");
    const target = join(workspace, "outside.txt");
    writeFileSync(target, "keep", "utf8");
    const occupants: Record<string, (path: string) => void> = {
      symlink: (path) => symlinkSync(target, path),
      directory: (path) => mkdirSync(path),
      "regular file": (path) => writeFileSync(path, "{\"not\":\"a record\"}", "utf8")
    };
    const controlPaths = (control: ReturnType<typeof daemonControlPaths>) => process.platform === "win32"
      ? { connection: control.daemonConnectionPath }
      : { connection: control.daemonConnectionPath, socket: control.daemonSocketPath };
    let round = 0;
    for (const [kind, occupy] of Object.entries(occupants)) {
      for (const which of ["connection", "socket"] as const) {
        const stateRoot = join(workspace, `state-${round++}`);
        const control = daemonControlPaths(stateRoot);
        const path = controlPaths(control)[which];
        if (path === undefined) continue;
        mkdirSync(control.daemonDir, { recursive: true, mode: 0o700 });
        occupy(path);
        const before = pathShape(path);
        const server = new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, preloadWasmOnStart: false });
        await expect(server.start()).rejects.toMatchObject({ reasonCode: "daemon-control-file-unrecognized" });
        expect(pathShape(path)).toBe(before);
        expect(isDaemonLockHeld(control)).toBe(false);
      }
    }
    expect(readFileSync(target, "utf8")).toBe("keep");

    // A symlink at the log path is never followed, and a symlink put over the connection record
    // while the daemon runs stays as it is when the daemon drains.
    const stateRoot = join(workspace, "state-running");
    const control = daemonControlPaths(stateRoot);
    mkdirSync(control.daemonDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") symlinkSync(target, control.daemonLogPath);
    const server = new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, preloadWasmOnStart: false });
    await server.start();
    // The symlink leads to a copy of the daemon's own record, so only the file type tells them apart.
    const recordCopy = join(workspace, "record-copy.json");
    writeFileSync(recordCopy, readFileSync(control.daemonConnectionPath));
    const recordBytes = readFileSync(recordCopy, "utf8");
    rmSync(control.daemonConnectionPath);
    symlinkSync(recordCopy, control.daemonConnectionPath);
    await server.drainAndStop("shutdown");
    expect(pathShape(control.daemonConnectionPath)).toBe(`symlink:${recordCopy}`);
    expect(readFileSync(recordCopy, "utf8")).toBe(recordBytes);
    if (process.platform !== "win32") expect(pathShape(control.daemonLogPath)).toBe(`symlink:${target}`);
    expect(readFileSync(target, "utf8")).toBe("keep");
  }, 30_000);

  test("no daemon starts beside a daemon that answers without this lock", async () => {
    const stateRoot = join(makeTempDir("archctx-foreign-running-"), "state");
    const foreign = await startForeignDaemon(stateRoot, "0.20.0", { onShutdown: "ignore" });
    try {
      const recordBefore = readFileSync(foreign.control.daemonConnectionPath, "utf8");
      const client = new HostClient({ stateRoot, connectTimeoutMs: 2_000, env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot } });
      await expect(client.connect()).rejects.toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "daemon-foreign-running" });
      client.close();
      const server = new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, preloadWasmOnStart: false });
      await expect(server.start()).rejects.toMatchObject({ reasonCode: "daemon-foreign-running" });
      expect(readFileSync(foreign.control.daemonConnectionPath, "utf8")).toBe(recordBefore);
      expect(isDaemonLockHeld(foreign.control)).toBe(false);
      if (process.platform !== "win32") {
        // Without a record, the answering socket alone keeps it.
        rmSync(foreign.control.daemonConnectionPath);
        await expect(new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, preloadWasmOnStart: false }).start())
          .rejects.toMatchObject({ reasonCode: "daemon-foreign-running" });
        expect(lstatSync(foreign.control.daemonSocketPath).isSocket()).toBe(true);
      }
    } finally {
      await foreign.close();
    }
  }, 30_000);

  test("a stop covers the code-facts stores the daemon opened, sidecars included", async () => {
    const workspace = makeTempDir("archctx-stop-code-facts-");
    const repo = join(workspace, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    writeSource(repo, "src/index.ts", "export const facts = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "facts");
    const stateRoot = join(workspace, "state");
    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot };
    const scope = resolveHostRequestScope(repo, env);
    const run = async (plant?: (codeFacts: string) => void) => {
      const server = new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, preloadWasmOnStart: false });
      await server.start();
      const client = new HostClient({ stateRoot, env });
      try {
        await client.request("host.codeFacts.sync", scope);
        // A read-only open leaves -wal and -shm that only a read-write close removes.
        await client.request("host.codeFacts.inspect", scope);
      } finally {
        client.close();
      }
      const codeFacts = server.pool.codeFactsStorePaths()[0]!;
      expect(existsSync(codeFacts)).toBe(true);
      plant?.(codeFacts);
      return { result: await shutdownSingletonHost(stateRoot), codeFacts };
    };
    const clean = await run();
    expect(clean.result).toEqual({ outcome: "stopped", pid: process.pid });
    for (const suffix of ["-wal", "-shm", "-journal"]) expect(existsSync(`${clean.codeFacts}${suffix}`)).toBe(false);

    const dirty = await run((codeFacts) => writeFileSync(`${codeFacts}-journal`, "residual", "utf8"));
    // A -journal stops the settling open (SQLite would roll it back), so every sidecar stays and is named.
    expect(dirty.result).toEqual({ outcome: "unclean", pid: process.pid, leftovers: ["-wal", "-shm", "-journal"].map((suffix) => `${dirty.codeFacts}${suffix}`) });
    expect(readFileSync(`${dirty.codeFacts}-journal`, "utf8")).toBe("residual");
  }, 60_000);

  test("a stop is unclean when the shutdown reply is lost or control files remain", async () => {
    const workspace = makeTempDir("archctx-stop-evidence-");
    const lost = await startForeignDaemon(join(workspace, "lost"), ARCHCONTEXT_PRODUCT_VERSION, { holdsLock: true, onShutdown: "drop", drainMs: 100 });
    expect(await shutdownSingletonHost(join(workspace, "lost"))).toEqual({ outcome: "unclean", pid: process.pid, leftovers: [] });
    await lost.close();

    const left = await startForeignDaemon(join(workspace, "left"), ARCHCONTEXT_PRODUCT_VERSION, { holdsLock: true, leaveFiles: true });
    // The reply names no store, and the stop still finds the code-facts stores under the state root.
    const codeFacts = join(workspace, "left", "repositories", "repo.0", "code-facts.sqlite");
    mkdirSync(dirname(codeFacts), { recursive: true });
    writeFileSync(codeFacts, "", "utf8");
    writeFileSync(`${codeFacts}-wal`, "residual", "utf8");
    const files = [left.control.daemonConnectionPath, ...(process.platform === "win32" ? [] : [left.control.daemonSocketPath]), `${codeFacts}-wal`];
    expect(await shutdownSingletonHost(join(workspace, "left"))).toEqual({ outcome: "unclean", pid: process.pid, leftovers: files });
    await left.close();
  }, 30_000);
});

describe("host.shutdown", () => {
  test("answers after the drain, listing a store that an in-flight request opened after the shutdown arrived", async () => {
    const workspace = makeTempDir("archctx-singleton-shutdown-");
    const repo = join(workspace, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    writeSource(repo, "src/index.ts", "export const stop = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "stop");
    const stateRoot = join(workspace, "state");
    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot };
    const server = new SingletonHostServer({ stateRoot, idleTimeoutMs: 60_000, drainTimeoutMs: 5_000, preloadWasmOnStart: false });
    await server.start();
    const scope = resolveHostRequestScope(repo, env);
    const storePath = join(workspace, "late-store.sqlite");
    const client = new HostClient({ stateRoot, env });
    const stopper = new HostClient({ stateRoot, env });
    let release: () => void = () => undefined;
    try {
      let entered = false;
      const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
      const preload = server.pool.ensureWasmPreloaded.bind(server.pool);
      server.pool.ensureWasmPreloaded = async () => {
        entered = true;
        await gate;
        return preload();
      };
      const inFlight = client.request("daemon.validate", scope, {}, { localStorePath: storePath }).catch(() => undefined);
      while (!entered) await new Promise((r) => setTimeout(r, 5));
      const reply = stopper.request<{ localStorePaths: string[] }>("host.shutdown");
      await new Promise((r) => setTimeout(r, 100));
      expect(server.getState()).toBe("Draining");
      release();
      expect((await reply).localStorePaths).toEqual([storePath]);
      await inFlight;
      while (server.getState() !== "Hibernated") await new Promise((r) => setTimeout(r, 10));
      expect(isDaemonLockHeld(daemonControlPaths(stateRoot))).toBe(false);
    } finally {
      release();
      client.close();
      stopper.close();
      await server.drainAndStop("shutdown");
    }
  }, 30_000);
});

describe("daemon product version rollover", () => {
  test("product versions compare by semver precedence", () => {
    expect(compareProductVersions("0.21.0", "0.20.9")).toBeGreaterThan(0);
    expect(compareProductVersions("0.9.0", "0.10.0")).toBeLessThan(0);
    expect(compareProductVersions("0.21.0-beta.2", "0.21.0")).toBeLessThan(0);
    expect(compareProductVersions("0.21.0-beta.2", "0.21.0-beta.11")).toBeLessThan(0);
    expect(compareProductVersions("0.21.0-alpha", "0.21.0-alpha.1")).toBeLessThan(0);
    expect(compareProductVersions("0.21.0-1", "0.21.0-alpha")).toBeLessThan(0);
    expect(compareProductVersions("0.21.0+build.7", "0.21.0")).toBe(0);
    expect(() => compareProductVersions("0.21", "0.21.0")).toThrow("Not a semantic version: 0.21");
  });

  test("a client replaces an older daemon only after the old daemon releases the lock", async () => {
    for (const olderVersion of ["0.20.0", undefined]) {
      const stateRoot = join(makeTempDir("archctx-version-older-"), "state");
      stateRootsToStop.push(stateRoot);
      const foreign = await startForeignDaemon(stateRoot, olderVersion, { drainMs: 300 });
      const client = new HostClient({ stateRoot, env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateRoot } });
      try {
        const ping = await client.connect();
        expect(foreign.methods).toEqual(["host.ping", "host.shutdown"]);
        expect(ping.productVersion).toBe(ARCHCONTEXT_PRODUCT_VERSION);
        expect(ping.pid).not.toBe(process.pid);
        // The earlier daemon never held this lock; the client waited until it stopped answering.
        expect(Date.parse(ping.startedAt)).toBeGreaterThanOrEqual(foreign.stoppedAt()!);
      } finally {
        client.close();
      }
    }
  }, 30_000);

  test("a client fails with a coded error and leaves a newer or unreadable daemon running", async () => {
    for (const [daemonVersion, reasonCode] of [["99.0.0", "daemon-version-newer"], ["dev-build", "runtime-version-unsupported"]] as const) {
      const stateRoot = join(makeTempDir("archctx-version-newer-"), "state");
      const foreign = await startForeignDaemon(stateRoot, daemonVersion);
      const client = new HostClient({ stateRoot, connectTimeoutMs: 2_000 });
      try {
        const error = await client.connect().then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(FailureError);
        expect(error).toMatchObject({ code: "AC_RUNTIME_VERSION_UNSUPPORTED", reasonCode, retryable: false });
        expect(foreign.methods).toEqual(["host.ping"]);
        expect(readDaemonConnectionFile(foreign.control.daemonConnectionPath)?.pid).toBe(process.pid);
        expect(isDaemonLockHeld(foreign.control)).toBe(false);
        expect(existsSync(foreign.control.daemonSocketPath)).toBe(true);
      } finally {
        client.close();
        await foreign.close();
      }
    }
  });

});
