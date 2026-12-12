#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const workspaceRoot = process.cwd();
const root = mkdtempSync(join(tmpdir(), "archctx-platform-ipc-"));
const stateRoot = mkdtempSync(join(tmpdir(), "archctx-platform-ipc-state-"));
const archctxCommand = resolveInstalledArchctxCommand();
const bunCommand = process.platform === "win32" ? "bun.exe" : "bun";

try {
  gitInit();
  writeFileSync(join(root, "README.md"), "# platform ipc readback\n", "utf8");
  const help = runArchctx();
  const paths = runArchctx("paths");
  const doctor = runArchctx("doctor");
  const doctorDaemonConnectionCreated = existsSync(paths.data.daemonConnectionPath);
  const doctorDaemonLockCreated = existsSync(paths.data.daemonLockPath);
  const initialized = runArchctx("init", "--name", "Platform Readback");
  const cacheLockPath = `${paths.data.localStorePath}.writer.lockdb`;
  const cacheLockHeldWhileRunning = osLockHeld(cacheLockPath);

  const stateDirMode = posixMode(paths.data.workspaceStateDir);
  const storeMode = posixMode(paths.data.localStorePath);
  const daemonDirMode = posixMode(paths.data.daemonDir);
  const daemonConnectionMode = posixMode(paths.data.daemonConnectionPath);
  const daemonLockMode = posixMode(paths.data.daemonLockPath);
  const daemonConnectionCreated = existsSync(paths.data.daemonConnectionPath);
  const daemonLockCreated = existsSync(paths.data.daemonLockPath);
  const daemonLockHeldWhileRunning = osLockHeld(paths.data.daemonLockPath);

  const stop = runArchctx("daemon", "stop");
  const stopAgain = runArchctx("daemon", "stop");

  const readback = {
    schemaVersion: "archcontext.platform-ipc-permission-readback/v3",
    platform: process.platform,
    node: process.version,
    bun: bunVersion(),
    install: {
      binPath: redactPath(archctxCommand.path),
      binKind: archctxCommand.kind,
      helpOk: help.ok === true,
      hasIndexCommand: Array.isArray(help.data?.commands) && help.data.commands.includes("index"),
      hasDoctorCommand: Array.isArray(help.data?.commands) && help.data.commands.includes("doctor"),
      hasDaemonCommand: Array.isArray(help.data?.commands) && help.data.commands.includes("daemon"),
      mcpRemoved: Array.isArray(help.data?.commands) && !help.data.commands.includes("mcp")
    },
    runtimeState: {
      mode: doctor.data?.runtime?.mode,
      runtimeStateRoot: redactPath(paths.data.stateRoot),
      workspaceStateDir: redactPath(paths.data.workspaceStateDir),
      localStorePath: redactPath(paths.data.localStorePath),
      storageRepositoryId: paths.data.storageRepositoryId,
      storageWorkspaceId: paths.data.storageWorkspaceId,
      npmGlobalInstallState: paths.data.npmGlobalInstallState,
      stateDirExists: existsSync(paths.data.workspaceStateDir),
      localStoreExists: existsSync(paths.data.localStorePath),
      doctorDaemonConnectionCreated,
      doctorDaemonLockCreated,
      daemonConnectionCreated,
      daemonLockCreated,
      daemonLockHeldWhileRunning,
      cacheLockHeldWhileRunning,
      daemonConnectionRemaining: existsSync(paths.data.daemonConnectionPath),
      daemonLockHeldAfterStop: osLockHeld(paths.data.daemonLockPath),
      cacheLockHeldAfterStop: osLockHeld(cacheLockPath),
      cacheSidecarsRemaining: ["-wal", "-shm", "-journal"].filter((suffix) => existsSync(`${paths.data.localStorePath}${suffix}`)),
      stateDirMode,
      storeMode,
      daemonDirMode,
      daemonConnectionMode,
      daemonLockMode
    },
    lifecycle: {
      doctorOk: doctor.ok === true,
      initOk: initialized.ok === true,
      stopOutcome: stop.data?.outcome,
      repeatedStopOutcome: stopAgain.data?.outcome
    }
  };

  assert(readback.install.helpOk, "installed archctx bin must render help");
  assert(readback.install.hasIndexCommand, "installed archctx bin must expose index command");
  assert(readback.install.hasDoctorCommand, "installed archctx bin must expose doctor command");
  assert(readback.install.hasDaemonCommand, "installed archctx bin must expose the daemon stop command");
  assert(readback.install.mcpRemoved, "installed archctx bin must omit the mcp command");
  assert(readback.runtimeState.mode === "singleton-daemon", "doctor must report singleton-daemon runtime mode");
  assert(readback.runtimeState.npmGlobalInstallState === "forbidden", "mutable runtime state must not use npm global installation directories");
  assert(readback.runtimeState.stateDirExists && readback.runtimeState.localStoreExists, "runtime cache directory and SQLite store must exist");
  assert(!readback.runtimeState.doctorDaemonConnectionCreated && !readback.runtimeState.doctorDaemonLockCreated, "doctor must never create daemon control files");
  assert(readback.runtimeState.daemonConnectionCreated && readback.runtimeState.daemonLockCreated, "init must start singleton archctxd and write daemon control files");
  assert(readback.runtimeState.daemonLockHeldWhileRunning && readback.runtimeState.cacheLockHeldWhileRunning, "the running daemon must hold its OS lock and the cache writer lock");
  assert(!readback.runtimeState.daemonConnectionRemaining && !readback.runtimeState.daemonLockHeldAfterStop, "singleton daemon must remove its connection file and release its OS lock after graceful exit");
  assert(!readback.runtimeState.cacheLockHeldAfterStop, "SQLite cache writer lock must be released after singleton daemon exit");
  assert(readback.runtimeState.cacheSidecarsRemaining.length === 0, `SQLite cache must leave no sidecars after daemon stop, found ${readback.runtimeState.cacheSidecarsRemaining.join(", ")}`);
  assert(readback.lifecycle.stopOutcome === "stopped" && readback.lifecycle.repeatedStopOutcome === "not-running", "archctx daemon stop must stop the daemon once and then report not-running");
  assert(readback.lifecycle.doctorOk && readback.lifecycle.initOk, "singleton-daemon doctor/init readback failed");
  if (process.platform !== "win32") {
    assert(stateDirMode === "700", `workspace state dir must be 0700 on POSIX, got ${stateDirMode}`);
    assert(daemonDirMode === "700", `daemon dir must be 0700 on POSIX, got ${daemonDirMode}`);
    assert(daemonConnectionMode === "600", `daemon connection file must be 0600 on POSIX, got ${daemonConnectionMode}`);
    assert(daemonLockMode === "600", `daemon lock file must be 0600 on POSIX, got ${daemonLockMode}`);
  }

  process.stdout.write(`${JSON.stringify(readback, null, 2)}\n`);
} finally {
  runArchctx("daemon", "stop", { allowFailure: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
}

/** An archctx OS lock is held while a read of its lock database reports SQLITE_BUSY. */
function osLockHeld(lockPath) {
  if (!existsSync(lockPath)) return false;
  const db = new DatabaseSync(lockPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 0; SELECT count(*) FROM sqlite_master;");
    return false;
  } catch (error) {
    if (/database is locked/.test(String(error?.message))) return true;
    throw error;
  } finally {
    db.close();
  }
}

function gitInit() {
  const result = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert(result.status === 0, `git init failed: ${result.stderr}`);
}

function runArchctx(...args) {
  const options = typeof args.at(-1) === "object" ? args.pop() : {};
  const result = spawnSync(archctxCommand.command, [...archctxCommand.argsPrefix, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      DO_NOT_TRACK: "1",
      ARCHCONTEXT_STATE_DIR: stateRoot,
      PATH: `${join(workspaceRoot, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`
    },
    shell: archctxCommand.shell,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`archctx ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  if (!result.stdout.trim()) return {};
  return JSON.parse(result.stdout);
}

function bunVersion() {
  const result = spawnSync(bunCommand, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.stdout.trim();
}

function resolveInstalledArchctxCommand() {
  const binDir = join(workspaceRoot, "node_modules", ".bin");
  const candidates = process.platform === "win32"
    ? [
        { file: "archctx.cmd", kind: "cmd", shell: true, command: undefined, argsPrefix: [] },
        { file: "archctx.exe", kind: "exe", shell: false, command: undefined, argsPrefix: [] },
        { file: "archctx", kind: "shim", shell: false, command: undefined, argsPrefix: [] },
        { file: "archctx.ps1", kind: "powershell", shell: false, command: "powershell.exe", argsPrefix: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] }
      ]
    : [
        { file: "archctx", kind: "posix-shim", shell: false, command: undefined, argsPrefix: [] }
      ];
  for (const candidate of candidates) {
    const path = join(binDir, candidate.file);
    if (!existsSync(path)) continue;
    return {
      path,
      kind: candidate.kind,
      shell: candidate.shell,
      command: candidate.command ?? path,
      argsPrefix: candidate.command ? [...candidate.argsPrefix, path] : candidate.argsPrefix
    };
  }
  throw new Error(`installed archctx bin not found in ${binDir}; run bun install first`);
}

function posixMode(path) {
  if (process.platform === "win32") return "win32-acl";
  return (statSync(path).mode & 0o777).toString(8);
}

function redactRoot(path) {
  return path.replace(root, "<repo>");
}

function redactPath(path) {
  return redactRoot(path).replace(workspaceRoot, "<workspace>");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
