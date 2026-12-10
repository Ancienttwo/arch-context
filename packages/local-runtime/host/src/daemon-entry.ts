import { resolve } from "node:path";
import { defaultArchContextStateRoot } from "../../storage/runtime-state-paths/src/index";
import {
  ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV,
  ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV,
  ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV
} from "./protocol";
import { SingletonHostServer } from "./server";

function readArgFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function runSingletonHostFromEnv(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const stateRootArg = readArgFlag(args, "--state-root");
  const idleTimeoutArg = readArgFlag(args, "--idle-timeout-ms");
  const maxOpenReposArg = readArgFlag(args, "--max-open-repos");

  const stateRoot = stateRootArg ? resolve(stateRootArg) : defaultArchContextStateRoot(process.env).path;
  const bootToken = process.env[ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV];
  const idleTimeoutMs = parseOptionalPositiveInt(idleTimeoutArg ?? process.env[ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV]);
  const maxOpenRepos = parseOptionalPositiveInt(maxOpenReposArg ?? process.env[ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV]);

  let server: SingletonHostServer | undefined;
  const onSignal = () => {
    if (server) {
      void server.drainAndStop("signal").finally(() => {
        process.exitCode = 0;
      });
    }
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    server = new SingletonHostServer({
      stateRoot,
      bootToken,
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(maxOpenRepos !== undefined ? { maxOpenRepos } : {}),
      onDrainComplete: () => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        process.exitCode = 0;
      }
    });
    await server.start();
  } catch (error) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.stderr.write(`archctxd host failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await runSingletonHostFromEnv();
}
