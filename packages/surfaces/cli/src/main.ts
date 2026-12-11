#!/usr/bin/env bun
import { runSingletonHostFromEnv } from "@archcontext/local-runtime/host";
import {
  CLI_COMMAND_FLAGS,
  checkCommandExitCode,
  doctorManifest,
  resolveCommandExitCode,
  runCapabilitiesCommand,
  runCli,
  runCliProcessEntry,
  type CliRuntimeDeps
} from "./cli-entry";

export {
  CLI_COMMAND_FLAGS,
  checkCommandExitCode,
  doctorManifest,
  resolveCommandExitCode,
  runCapabilitiesCommand,
  runCli,
  type CliRuntimeDeps
};

if (import.meta.main) {
  if (process.env.ARCHCONTEXT_DAEMON_HOST === "1") {
    await runSingletonHostFromEnv(process.argv.slice(2));
  } else {
    await runCliProcessEntry(process.argv, process.cwd(), process.versions);
  }
}
