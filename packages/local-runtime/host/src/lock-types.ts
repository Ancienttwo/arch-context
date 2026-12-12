import type { RuntimeStatePaths } from "../../storage/runtime-state-paths/src/index";

export type DaemonControlPaths = Pick<
  RuntimeStatePaths,
  "daemonDir" | "daemonConnectionPath" | "daemonLockPath" | "daemonLogPath" | "daemonSocketPath"
>;
