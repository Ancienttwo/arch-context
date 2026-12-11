import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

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

let linuxBootId: string | undefined;

/**
 * An opaque value that names one process instance: the PID plus its start time (and boot ID on
 * Linux). A PID that the OS reuses after a crash or reboot gets a different value. Returns
 * undefined when no process has this PID. Throws when the platform probe cannot run, so a lock
 * owner is never judged without evidence.
 */
export function processStartIdentity(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // Field 22 (starttime); fields after the last ")" start at field 3.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error(`archctx cannot read the start time of process ${pid}`);
    linuxBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `linux:${linuxBootId}:${startTicks}`;
  }
  const probe = platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", windowsHide: true, timeout: 10_000 })
    : spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: 10_000 });
  if (probe.error) throw new Error(`archctx cannot probe the start time of process ${pid}: ${probe.error.message}`);
  const startTime = probe.stdout.trim().replace(/\s+/g, " ");
  if (probe.status !== 0 || startTime === "") return undefined;
  return `${platform === "win32" ? "win32" : "ps"}:${startTime}`;
}

/** True only while the process recorded as (pid, startIdentity) still runs; a reused PID is not live. */
export function isRecordedProcessLive(pid: number, startIdentity: string): boolean {
  if (!isProcessAlive(pid)) return false;
  return processStartIdentity(pid) === startIdentity;
}

let ownIdentity: string | undefined;

/** This process's own start identity, probed once. */
export function ownStartIdentity(): string {
  ownIdentity ??= processStartIdentity(process.pid);
  if (ownIdentity === undefined) throw new Error("archctx cannot read its own process start time");
  return ownIdentity;
}
