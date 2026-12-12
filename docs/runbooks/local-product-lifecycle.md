# Local Product Lifecycle

This runbook is the Local Core lifecycle policy for FG1. It covers the local `archctx` package, `archctxd`, Agent Host hook configuration, repository architecture files, and OS user-data runtime state. It does not cover Cloud accounts or subscriptions.

## Install

1. Install the single local product package through the active package manager.

   ```bash
   bun install
   ```

2. Verify the packaged CLI entrypoint exists and owns the CLI and the daemon launcher.

   ```bash
   node scripts/packaged-cli-smoke.mjs
   ```

3. Print the Agent Host hook configuration and add it to the host. The command writes no file.

   ```bash
   archctx hooks install --host codex
   ```

   To verify, read the hook entry in the host config file (`~/.codex/hooks.json` for Codex), then make one edit and check that the host shows an `archcontext.hook-debt-checkpoint/v1` result.

4. Confirm local readiness before first use.

   ```bash
   archctx doctor
   archctx paths
   ```

Expected install state:

- One `archctx` command owns the CLI and the daemon launcher.
- The CLI entry and the daemon it spawns run only on Node.js `>=22.22 <27` (`ARCHCONTEXT_NODE_RANGE`). Any other Node.js version fails every command with `AC_NODE_VERSION_UNSUPPORTED` (not retryable; `error.details` carries `nodeVersion` and `supportedRange`) before a daemon starts.
- The host hook runs `archctx hook checkpoint`. It fails open, has no network egress and does not start the daemon. `archctx hooks status` prints the same configuration example as `hooks install` and does not read the host file. It does not prove that the hook is connected or that the daemon is healthy.
- Runtime commands start the daemon lazily. `archctx daemon stop` stops it.
- No Cloud account, subscription, or LLM provider is required for Local Core.

## Upgrade

1. Before you install the new version, stop the running daemon with the installed version (`0.21.1` and later).

   ```bash
   archctx daemon stop
   ```

   From `0.21.0` to a later version, also end every other `0.21.0` command that is still running. A `0.21.0` daemon does not take the OS locks of later versions, so a later version cannot see it as a store writer. `0.21.0` has no `daemon stop`; let its daemon idle out, or end the `archctxd` process.

2. Install the new package version.
3. Run any runtime command, or check the local daemon state.

   ```bash
   archctx doctor
   ```

   `data.runtime.running` and `data.runtime.pid` show the singleton daemon of the current state root. A command of the new version replaces an older daemon after that daemon releases the state root and stops answering at the daemon socket. A newer daemon, or one whose version it cannot read, stays running, and the command fails with a coded error. A daemon that still answers without the daemon lock (an earlier version) makes the command fail with `daemon-foreign-running`; stop that daemon process, then rerun the command.

4. To restart the daemon now, stop it. The next runtime command starts the installed version.

   ```bash
   archctx daemon stop
   ```

5. Re-run local diagnostics and the packaged smoke.

   ```bash
   archctx doctor
   node scripts/packaged-cli-smoke.mjs
   ```

Upgrade invariants:

- Version negotiation is local RPC only.
- A stop or a replacement ends only the daemon that holds the OS lock of the current state root, after it drains.
- Upgrade must preserve `.archcontext/model`, generated projections, and local SQLite state.
- Schema upgrades must follow `docs/runbooks/schema-upgrade-guide.md`.

## Uninstall

1. Remove the host hook configuration and the host marker output. `archctx hooks remove` prints the entries to remove; it writes no file.

   ```bash
   archctx hooks remove --host codex
   archctx uninstall --host codex --content "<host file content>"
   ```

2. Stop the daemon of the state root if it is running. One daemon serves every repository and worktree of a state root (`ARCHCONTEXT_STATE_DIR`, or the OS user-data root).

   ```bash
   archctx daemon stop
   ```

   `data.outcome` is `stopped` or `not-running`. A `daemon-stop-unclean` failure names the files of an unclean exit in `error.details.leftovers`; archctx removes none of them.

3. Remove the installed package with the package manager that installed it.

Uninstall invariants:

- Host configuration removal does not delete repository architecture files or runtime state.
- Package removal does not imply data deletion.
- A future package install can reuse retained `.archcontext/` truth and OS user-data runtime state.

## Data Retention

Data retained by default:

- Git-tracked architecture truth under `.archcontext/model`.
- Generated local projections under `.archcontext/generated`.
- Mutable runtime state under the OS user-data root reported by `archctx paths`, partitioned by storage repository/worktree identity.

Data not retained by Local Core:

- Cloud account credentials.
- LLM prompts, completions, source bodies, diffs, or detailed findings.

Manual cleanup policy:

- Deleting the workspace runtime state directory reported by `archctx paths` removes derived daemon/session state and can be rebuilt from Git-tracked model files plus the built-in code facts store.
- Deleting `.archcontext/model` removes the repository architecture source of truth and is not part of uninstall.
- `.archcontext/.local` remains ignored for legacy migration, explicit overrides, and non-secret discovery pointers; it is not the canonical runtime state location.
- Destructive data deletion must be an explicit user action, not a side effect of `archctx uninstall`, `archctx hooks remove`, or package removal.

## Verification

```bash
bun test scripts/local-product-lifecycle-doc.test.ts
node scripts/packaged-cli-smoke.mjs
```

## Local health authentication

Use `archctx doctor` (`data.runtime`) or `archctx status` to probe daemon health. The daemon answers on a local socket under the state root, not on HTTP.

Explorer requests must use the Host from the issued loopback URL. Browser requests must have the same Origin; native clients may omit Origin. Every Explorer read, `/health` included, also requires the unexpired session token. Cross-origin and mismatched-Host requests return 403, and unauthenticated requests return 401.
