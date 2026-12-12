# Local Core Quickstart

This quickstart is the first-run path for the local ArchContext product. It covers one ordinary Git repository or one Git repository that contains workspaces. It does not cover cloud accounts, subscriptions, or managed review.

No Cloud account, subscription, or LLM provider is required for Local Core.

## Prerequisites

- Node.js `>=22.22 <27`.
- Bun matching the repository `packageManager`.
- A Git repository on the local machine.

## Install The Local Product

Public npm path for an individual local user:

```bash
npm install -g archctx@latest
archctx help
archctx doctor
```

Checkout development path for this repository:

```bash
bun install
node scripts/packaged-cli-smoke.mjs
```

Both paths install or verify one local product command named `archctx`. The public npm artifact is the generated `archctx` package; this checkout's root and workspace `package.json` files are private source manifests. The smoke test proves the installed `archctx` command owns the CLI and the daemon launcher.

## Start In A Repository

Run the local product from the repository root. archctx requires a Git worktree: worktree digests and projection footprints are computed over the Git-visible files (`git ls-files --cached --others --exclude-standard`), so gitignored files never count. In a directory that is not a Git worktree, `archctx init` and every command that binds a worktree digest fail with `AC_REPO_NOT_FOUND` (`reasonCode: "git-worktree-required"`). Run `git init` first.

Commit the model that `archctx init` writes under `.archcontext/`; a manifest digest cannot rebuild it. `archctx status` reports `architectureModelIgnoredPaths` when an ignore rule excludes a model path. The [projection runbook](architecture-documentation-projections.md#missing-models-and-legacy-adoption) lists the paths to commit.

```bash
cd /path/to/my-repo
archctx doctor
archctx paths
archctx init --name "My App"
archctx sync
archctx prepare --task "Describe the change you are about to make"
archctx status
```

Expected local behavior:

- `archctx doctor` reports Git, SQLite, built-in code facts, filesystem permission, product version, daemon, runtime paths, and egress state.
- `archctx paths` reports repository truth, code facts store, storage repository/worktree identity, and OS user-data runtime paths.
- `archctx init` writes the repository-local `.archcontext/` model files.
- `archctx sync` updates local derived runtime state.
- `archctx prepare` compiles local task context through the daemon.
- The daemon starts lazily when a runtime command needs it.

## Connect A Local Agent Host

Print the hook configuration for an Agent Host when needed:

```bash
archctx hooks install --host codex
```

`--host` is `codex`, `claude` or `generic`. The command writes no file. It prints `configExample` with the host config path (`~/.codex/hooks.json` for Codex, `~/.claude/settings.json` for Claude) and the hook command. Add that configuration to the host yourself. The hook runs `archctx hook checkpoint --event post-edit --changed-path <changed-path>` after an edit. The checkpoint fails open, has no network egress and does not start the daemon. `archctx hooks status` prints the same example and does not read the host file, so it cannot prove that the hook is connected. To verify, read the hook entry in the host config file, then make one edit and check that the host shows an `archcontext.hook-debt-checkpoint/v1` result. `archctx hooks remove --host codex` prints the entries to remove.

The agent skills in `skills/` (`archcontext-bootstrap`, `archcontext-develop`, `archcontext-intervene`, `archcontext-review`) describe the same loop: `prepare`, `check --changed`, `plan` and `apply`, then `complete`.

## Stop The Local Daemon

Stop the daemon when the session is done:

```bash
archctx daemon stop
```

One `archctxd` serves every repository and worktree under one state root: `ARCHCONTEXT_STATE_DIR` when it is set, otherwise the OS user-data root. `archctx daemon stop` stops that daemon, so the stop applies to every worktree under the state root, not only to the current repository. Daemons of other state roots keep running. The current directory does not select a daemon.

The command waits until the daemon finishes its in-flight requests, closes its stores and releases its OS lock on the state root. It then prints `data.outcome: "stopped"` with the daemon `pid`. When no process holds the daemon lock, it prints `data.outcome: "not-running"` and exits 0. It never starts a daemon. When the lock is still held at the deadline, the command fails with `daemon-stop-timeout`; run it again. When the shutdown reply was lost, or the daemon left its connection file, its socket or store sidecars, the command fails with `daemon-stop-unclean` and names those files in `details.leftovers`; it removes none of them.

A stopped daemon removes its connection file and socket and leaves no `-wal`, `-shm` or `-journal` file beside the local cache and code-facts stores. The lock databases (`*.lockdb`) stay; the operating system releases the locks when a process exits. Stopping does not delete `.archcontext/model`, generated projections, or retained local runtime state.

The daemon also exits on its own after 15 minutes without a request. Set `ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_MS` to a positive number of milliseconds to change that window for the next daemon that starts.

## Optional LLM Advisory

LLM advisory is optional and separate. Local Core commands do not require provider keys such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or other model credentials.

## Verification

```bash
bun test scripts/local-core-quickstart-doc.test.ts
node scripts/packaged-cli-smoke.mjs
bun run readback:release
node scripts/platform-ipc-permission-readback.mjs
```
