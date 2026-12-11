# Troubleshooting Guide

## Runtime unavailable

Runtime commands and runtime-dependent MCP tool calls normally start `archctxd` lazily. If a command still returns `AC_RUNTIME_UNAVAILABLE`, run `archctx doctor`. If runtime state is stale, run `archctx daemon stop`, then rerun `archctx sync`; the command starts a new daemon.

## Unsupported Node.js version

`AC_NODE_VERSION_UNSUPPORTED` means the process runs a Node.js outside `>=22.22 <27`. `error.details.nodeVersion` and `error.details.supportedRange` name both. The error is not retryable: switch to a supported Node.js and rerun the command. No daemon was started.

## Daemon left behind by a deleted worktree

One daemon serves every worktree of a state root. It drops a deleted worktree and exits after its idle window (15 minutes by default). To stop it sooner, run `archctx daemon stop` from any existing directory with the same `ARCHCONTEXT_STATE_DIR`.

## Argument errors

Every command checks its whole argument list before it runs or starts the daemon. `--help` and `-h` print help and never run the command. An unknown flag, or a value flag without its value, fails with `AC_SCHEMA_INVALID` (not retryable). The global `--format` and `--json` flags are accepted everywhere. `archctx prepare` and `archctx context` read bare words as the task text only when no option is given; with options, pass the task as `--task "<text>"`.

## Code facts unavailable

Run `archctx doctor --json` and do not make architecture conclusions from missing evidence. Populate or refresh the built-in code facts store with `archctx sync` (or `archctx index seed`), then retry.

## Stale context

Rerun `archctx prepare --task "<task>"` and repeat the checkpoint before applying a ChangeSet.

## Privacy audit failure

Run `bun run verify`. Remove any cloud route or schema that accepts private content payloads.
