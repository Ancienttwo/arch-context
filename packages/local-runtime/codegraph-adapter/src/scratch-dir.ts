import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Whether a process with this PID exists. EPERM means it exists under another user. */
export type ProcessLiveness = (pid: number) => boolean;

export function processIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Creates `<parent>/<prefix><pid>-XXXXXX`. A signal (a caller's SIGTERM or SIGKILL timeout) ends
 * the process before its `finally` removes the directory, so each call first removes the
 * same-prefix directories whose owner process no longer exists.
 */
export function createOwnedScratchDir(parent: string, prefix: string, isLive: ProcessLiveness = processIsLive): string {
  reapOrphanedScratchDirs(parent, prefix, isLive);
  return mkdtempSync(join(parent, `${prefix}${process.pid}-`));
}

/**
 * Removes `<parent>/<prefix><pid>-XXXXXX` directories that this user owns and whose PID is not live.
 * A name without a PID, a link, another user's directory and a live owner stay. Never throws:
 * a failed sweep must not fail the read that triggered it. Returns the number of removed directories.
 */
export function reapOrphanedScratchDirs(parent: string, prefix: string, isLive: ProcessLiveness = processIsLive): number {
  const owned = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)-[A-Za-z0-9]{6}$`);
  const uid = process.getuid?.();
  let names: string[];
  try { names = readdirSync(parent); }
  catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const pid = Number(owned.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      const path = join(parent, name);
      const stat = lstatSync(path);
      if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || isLive(pid)) continue;
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
      removed += 1;
    } catch { /* Another reaper or the owner removed it first. */ }
  }
  return removed;
}
