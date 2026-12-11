import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** `ps` answers in milliseconds. */
const PS_PROBE_TIMEOUT_MS = 10_000;
/** A cold `powershell.exe` start took up to 25 s on hosted Windows runners (docs/researches/20261012-windows-ci-flakes.md). */
const POWERSHELL_PROBE_TIMEOUT_MS = 60_000;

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

/** One start-identity probe: the identity, proof that no such process exists, or no conclusion. */
type StartIdentityProbe =
  | { kind: "identity"; identity: string }
  | { kind: "absent" }
  | { kind: "inconclusive"; reason: string };

let linuxBootId: string | undefined;

function probeStartIdentity(pid: number, platform: NodeJS.Platform): StartIdentityProbe {
  if (!Number.isInteger(pid) || pid <= 0) return { kind: "absent" };
  if (platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      linuxBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
      return { kind: "inconclusive", reason: (error as Error).message };
    }
    // Field 22 (starttime); fields after the last ")" start at field 3.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (!startTicks || !/^\d+$/.test(startTicks)) return { kind: "inconclusive", reason: "unreadable /proc start time" };
    return { kind: "identity", identity: `linux:${linuxBootId}:${startTicks}` };
  }
  const windows = platform === "win32";
  const probe = windows
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", windowsHide: true, timeout: POWERSHELL_PROBE_TIMEOUT_MS })
    : spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: PS_PROBE_TIMEOUT_MS });
  if (probe.error) return { kind: "inconclusive", reason: probe.error.message };
  const startTime = probe.stdout.trim().replace(/\s+/g, " ");
  const valid = windows ? /^\d+$/.test(startTime) : startTime !== "";
  if (probe.status === 0 && valid) return { kind: "identity", identity: `${windows ? "win32" : "ps"}:${startTime}` };
  // A failed probe proves absence only when the process is gone. Otherwise, for example when
  // Windows denies the StartTime of another account's process, it proves nothing.
  if (isProcessAlive(pid, platform)) return { kind: "inconclusive", reason: `start time probe exited ${probe.status ?? "without a status"}` };
  return { kind: "absent" };
}

let ownProbeResult: StartIdentityProbe | undefined;

function ownProbe(): StartIdentityProbe {
  // Probed once per process, success or failure, so this process never probes itself twice.
  ownProbeResult ??= probeStartIdentity(process.pid, process.platform);
  return ownProbeResult;
}

function probeFor(pid: number, platform: NodeJS.Platform): StartIdentityProbe {
  return pid === process.pid && platform === process.platform ? ownProbe() : probeStartIdentity(pid, platform);
}

/**
 * An opaque value that names one process instance: the PID plus its start time (and boot ID on
 * Linux). A PID that the OS reuses after a crash or reboot gets a different value. Returns
 * undefined when no process has this PID. Throws when the probe reaches no conclusion, so a lock
 * owner is never judged without evidence.
 */
export function processStartIdentity(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  const probe = probeFor(pid, platform);
  if (probe.kind === "inconclusive") throw new Error(`archctx cannot probe the start time of process ${pid}: ${probe.reason}`);
  return probe.kind === "identity" ? probe.identity : undefined;
}

export type RecordedProcessState = "live" | "dead" | "unknown";

/**
 * The state of the process recorded as (pid, startIdentity). `dead` needs proof: no process has
 * the pid, or the process with the pid has another start identity. A probe that reaches no
 * conclusion gives `unknown`, never `dead`.
 */
export function recordedProcessState(pid: number, startIdentity: string): RecordedProcessState {
  if (!isProcessAlive(pid)) return "dead";
  const probe = probeFor(pid, process.platform);
  if (probe.kind === "absent") return "dead";
  if (probe.kind === "inconclusive") return "unknown";
  return probe.identity === startIdentity ? "live" : "dead";
}

/** This process's own start identity, probed once. */
export function ownStartIdentity(): string {
  const probe = ownProbe();
  if (probe.kind !== "identity") throw new Error(`archctx cannot read its own process start time${probe.kind === "inconclusive" ? `: ${probe.reason}` : ""}`);
  return probe.identity;
}
