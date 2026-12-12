# Local Core Quickstart

This quickstart is the first-run path for the local ArchContext product. It covers one ordinary Git repository or one Git repository that contains workspaces. It does not cover cloud accounts, subscriptions, or managed review.

No Cloud account, subscription, or LLM provider is required for Local Core.

## Prerequisites

- Node.js 24.x, 25.x or 26.x.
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

Both paths install or verify one local product command named `archctx`. The public npm artifact is the generated `archctx` package; this checkout's root and workspace `package.json` files are private source manifests. The smoke test proves the installed `archctx` command owns the CLI, daemon launcher, and MCP stdio entrypoint.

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

Configure the local MCP entrypoint for an Agent Host when needed:

```bash
archctx mcp install --host codex
archctx mcp status --host codex
```

The host entrypoint is `archctx mcp`. It talks to the same repository daemon through local RPC and does not create a second Store, code facts handle, or ChangeSet engine. When the host first calls a runtime-dependent MCP tool such as `archcontext_prepare_task`, `archctx mcp` starts the same local daemon if it is not already running, then reconnects through the daemon connection file. Listing MCP tools does not start the daemon. `archctx mcp status` reports host configuration readiness, not daemon health.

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

## Optional Audit

`archctx audit` is a local, read-only architecture audit driven by the repository daemon. The daemon spawns `claude` as a subagent restricted at the process level to read-only tools (`Read`, `Grep`, `Glob`; `Bash`, `Edit`, and `Write` are not wired into that session and are also explicitly disallowed), has it review the repository, and turns the result into advisory GitHub issue drafts. Nothing is published automatically: drafts sit in local state until a human runs a separate approve step. The audit is not local-only: `claude` sends the repository content it reads to its configured model provider, and `archctx doctor` reports that as `egress.effectiveOutbound: "non-local"` once it is enabled. See `docs/adr/ADR-0041-native-local-audit.md` and `docs/adr/ADR-0042-local-github-issue-publishing.md` for the full design.

Audit is opt-in and off by default. Enable it per repository in `.archcontext/manifest.yaml`:

```yaml
audit:
  githubIssues:
    enabled: true
```

The manifest only declares that the repository supports audit; because it is committed to the repository, a cloned repository can set it. `archctx audit run` and `archctx audit approve` also require your own consent for this repository, stored in your user state directory (never in the repository) and bound to the repository and its `origin` URL:

```bash
archctx audit consent            # allow this repository to be audited
archctx audit consent --revoke   # withdraw it
```

Run an audit and inspect its drafts:

```bash
archctx audit run
archctx audit list
archctx audit show <run-id>
```

- `archctx audit run` starts the audit job, then polls `archctx audit list` every 5 seconds until the run reaches a terminal status (`pending` once drafts are ready, or `failed`). Pass `--no-wait` to return immediately after the job starts instead of waiting, or `--timeout-ms <ms>` to cap how long the CLI polls before giving up (default 600000, 10 minutes) — a poll timeout is not a run failure, the daemon keeps driving the run in the background regardless.
- `archctx audit list` and `archctx audit show <run-id>` read pending runs and their advisory GitHub issue drafts without publishing anything.

Publish approved drafts as real GitHub issues:

```bash
export ARCHCONTEXT_GH_ISSUES_TOKEN=<fine-grained PAT, Issues: write only>
archctx audit approve <run-id>
```

- `ARCHCONTEXT_GH_ISSUES_TOKEN` must be a GitHub fine-grained personal access token scoped to **Issues: write only** — no Contents, no Pull requests, no other permission. That scope bounds a leaked or misused token to filing/editing issues; it cannot push code, read source, or touch anything else in the repository. `archctx audit approve` never falls back to an ambient `gh auth login` session; without this token it fails closed.
- Publishing to a repository whose probed visibility is not `private` requires a second, explicit confirmation: the command fails with the exact `--confirm-public-repo <token>` value to rerun with, printed in both the error and a CLI warning.
- If a run stops partway through publishing (a `gh` failure, a crash), rerun with `archctx audit approve <run-id> --resume`. Every filed issue carries a digest footer that the resume path checks before creating anything, so already-filed drafts are never re-published. If this is the first audit run after upgrading `archctx` and a command instead reports a stale or incompatible daemon, run `archctx daemon stop`, then rerun the command, which starts the installed version (see `docs/runbooks/local-product-lifecycle.md`).

## Verification

```bash
bun test scripts/local-core-quickstart-doc.test.ts
node scripts/packaged-cli-smoke.mjs
bun run readback:release
node scripts/platform-ipc-permission-readback.mjs
```
