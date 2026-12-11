import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { readFileSync } from "node:fs";

/** `ps` answers in milliseconds. */
const PS_PROBE_TIMEOUT_MS = 10_000;
/** A cold `powershell.exe` start took up to 25 s on hosted Windows runners (docs/researches/20261012-windows-ci-flakes.md). */
const POWERSHELL_PROBE_TIMEOUT_MS = 60_000;
/** After an inconclusive probe of its own start time, a process waits this long before it probes again. */
export const OWN_PROBE_RETRY_MS = 5_000;

function readProcStat(pid: number): string {
  return readFileSync(`/proc/${pid}/stat`, "utf8");
}

export function isProcessAlive(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  readStat: (pid: number) => string = readProcStat
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // On Linux an exited child that its parent has not reaped still answers kill(pid, 0).
    if (platform === "linux") {
      try {
        const stat = readStat(pid);
        const closeParen = stat.lastIndexOf(")");
        if (closeParen !== -1) {
          const state = stat.slice(closeParen + 1).trimStart()[0];
          if (state === "Z" || state === "X") return false;
        }
      } catch {}
    }
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The operating-system calls a start-identity probe makes. Tests replace them. */
export interface ProcessProbeOps {
  platform: NodeJS.Platform;
  kill(pid: number, signal: 0): void;
  readFile(path: string): string;
  spawn(command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
  now(): number;
}

export type RecordedProcessState = "live" | "dead" | "unknown";

export interface ProcessIdentity {
  /**
   * An opaque value that names one process instance: the PID plus its start time (and boot ID on
   * Linux). Undefined when no process has this PID. Throws when the probe reaches no conclusion.
   */
  processStartIdentity(pid: number): string | undefined;
  /**
   * The state of the process recorded as (pid, startIdentity). `dead` needs proof: kill(pid, 0)
   * gives ESRCH, or a readable record shows that the process with the pid exited or has another
   * start identity. When the pid exists but its start identity cannot be read, the state is
   * `unknown`, never `dead`.
   */
  recordedProcessState(pid: number, startIdentity: string): RecordedProcessState;
  /** This process's own start identity. */
  ownStartIdentity(): string;
}

type IdentityProbe =
  | { kind: "identity"; identity: string }
  | { kind: "exited" }
  | { kind: "inconclusive"; reason: string };

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function createProcessIdentity(ops: ProcessProbeOps, ownPid: number = process.pid): ProcessIdentity {
  let linuxBootId: string | undefined;
  let own: { probe: IdentityProbe; at: number } | undefined;

  /** kill(pid, 0): only ESRCH proves that no process has the pid. */
  function pidExists(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      ops.kill(pid, 0);
      return true;
    } catch (error) {
      return errorCode(error) !== "ESRCH";
    }
  }

  function probeIdentity(pid: number): IdentityProbe {
    if (ops.platform === "linux") {
      let stat: string;
      try {
        stat = ops.readFile(`/proc/${pid}/stat`);
        linuxBootId ??= ops.readFile("/proc/sys/kernel/random/boot_id").trim();
      } catch (error) {
        // With /proc mounted hidepid=2, another account's live process gives ENOENT here.
        return { kind: "inconclusive", reason: (error as Error).message };
      }
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") return { kind: "exited" };
      // Field 22 (starttime); fields after the last ")" start at field 3.
      const startTicks = fields[19];
      if (!startTicks || !/^\d+$/.test(startTicks)) return { kind: "inconclusive", reason: "unreadable /proc start time" };
      return { kind: "identity", identity: `linux:${linuxBootId}:${startTicks}` };
    }
    const windows = ops.platform === "win32";
    const probe = windows
      ? ops.spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", windowsHide: true, timeout: POWERSHELL_PROBE_TIMEOUT_MS })
      : ops.spawn("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: PS_PROBE_TIMEOUT_MS });
    if (probe.error) return { kind: "inconclusive", reason: probe.error.message };
    const startTime = (probe.stdout ?? "").trim().replace(/\s+/g, " ");
    const valid = windows ? /^\d+$/.test(startTime) : startTime !== "";
    if (probe.status === 0 && valid) return { kind: "identity", identity: `${windows ? "win32" : "ps"}:${startTime}` };
    return { kind: "inconclusive", reason: `start time probe exited ${probe.status ?? "without a status"}` };
  }

  function ownProbe(): IdentityProbe {
    // A conclusive result stays; an inconclusive one is probed again only after a pause.
    if (own && (own.probe.kind !== "inconclusive" || ops.now() - own.at < OWN_PROBE_RETRY_MS)) return own.probe;
    own = { probe: probeIdentity(ownPid), at: ops.now() };
    return own.probe;
  }

  /** The probe of a pid that exists; ESRCH, also after an inconclusive probe, proves the exit. */
  function probe(pid: number): IdentityProbe | "absent" {
    if (!pidExists(pid)) return "absent";
    const result = pid === ownPid ? ownProbe() : probeIdentity(pid);
    if (result.kind === "inconclusive" && !pidExists(pid)) return "absent";
    return result;
  }

  return {
    processStartIdentity(pid) {
      const result = probe(pid);
      if (result === "absent" || result.kind === "exited") return undefined;
      if (result.kind === "inconclusive") throw new Error(`archctx cannot probe the start time of process ${pid}: ${result.reason}`);
      return result.identity;
    },
    recordedProcessState(pid, startIdentity) {
      const result = probe(pid);
      if (result === "absent" || result.kind === "exited") return "dead";
      if (result.kind === "inconclusive") return "unknown";
      return result.identity === startIdentity ? "live" : "dead";
    },
    ownStartIdentity() {
      const result = ownProbe();
      if (result.kind !== "identity") throw new Error(`archctx cannot read its own process start time${result.kind === "inconclusive" ? `: ${result.reason}` : ""}`);
      return result.identity;
    }
  };
}

const DEFAULT_PROCESS_IDENTITY = createProcessIdentity({
  platform: process.platform,
  kill: (pid, signal) => { process.kill(pid, signal); },
  readFile: (path) => readFileSync(path, "utf8"),
  spawn: (command, args, options) => spawnSync(command, args, options),
  now: () => Date.now()
});

export function processStartIdentity(pid: number): string | undefined {
  return DEFAULT_PROCESS_IDENTITY.processStartIdentity(pid);
}

export function recordedProcessState(pid: number, startIdentity: string): RecordedProcessState {
  return DEFAULT_PROCESS_IDENTITY.recordedProcessState(pid, startIdentity);
}

export function ownStartIdentity(): string {
  return DEFAULT_PROCESS_IDENTITY.ownStartIdentity();
}
