# ArchContext

[English](README.md) | [简体中文](README.zh-CN.md)

> Code with an architect on standby.

ArchContext is a local-first architecture control loop for coding agents. Before a task, it compiles architecture context. During the task, it measures structural pressure and debt. When the evidence requires it, it asks for a refactor. Before the task completes, it checks that the code, the architecture model and the generated docs agree.

Everything runs on your machine. ArchContext needs no cloud account, subscription or LLM provider.

## Install

```bash
npm install -g archctx@latest
archctx doctor
```

- Node.js `>=22.22 <27`.
- One package, one command: `archctx`. It contains the CLI and the `archctxd` daemon.
- Run it inside a Git worktree. Outside one, commands fail with `AC_REPO_NOT_FOUND` (`git-worktree-required`).

## Quick Start

```bash
cd /path/to/my-repo
archctx init --name "My App"     # write the model under .archcontext/
archctx index seed               # build the local code-facts store
archctx sync                     # render generated architecture docs
archctx prepare --task "Add CSV export"
# ... edit code ...
archctx check --changed src/export.ts
archctx complete
archctx daemon stop
```

Commit `.archcontext/`. It is the architecture model, and nothing can rebuild it from a cache.

## The Agent Loop

| Stage | Command | Result |
|---|---|---|
| Before editing | `archctx prepare --task "<task>"`, `archctx context --path <file>` | Task context: posture, relevant nodes, constraints, pressure |
| While editing | `archctx check --changed <paths...>`, `archctx checkpoint --changed-path <path>` | Ownership, debt and practice findings for changed paths |
| Model change | `archctx plan` → `archctx apply --approved` | One atomic ChangeSet to `.archcontext/` and generated docs |
| Before a PR | `archctx check --base origin/main --slice`, `archctx verify --base origin/main` | Composite check and an architecture slice of the diff |
| Before done | `archctx complete` | Final review against HEAD, model and code facts |

Agents can follow the same loop through the skills in [`skills/`](skills/). `archctx hooks install --host codex|claude|generic` prints a host hook config that runs `archctx hook checkpoint` after each edit. It writes no file: add the config to the host yourself.

## Command Map

`archctx help` lists every command. `archctx <command> --help` shows usage without side effects. Output is a JSON envelope (`archcontext.envelope/v1`).

| Area | Commands |
|---|---|
| Model | `init`, `validate`, `model validate\|resolve\|export\|history\|show`, `resolve`, `hash`, `plan`, `apply`, `manifest` |
| Code facts | `index seed`, `deps`, `flows check`, `state-machines check`, `constraints check` |
| Refactor radar | `scan`, `decide`, `refactor scan\|simulate\|verify`, `recommendations`, `debt`, `impact`, `history` |
| Docs projection | `sync`, `docs drift\|plan\|apply\|anchors`, `projection freshness\|snapshot\|publish\|publish-status\|verify-pr` |
| Practices | `practices list\|show\|validate\|sources\|waive\|waivers\|checkpoint` |
| Agent hosts | `hooks install\|status\|remove\|doctor`, `hook checkpoint`, `export native` |
| Runtime | `doctor`, `paths`, `status`, `daemon stop`, `update --check`, `explore start --foreground`, `capabilities` |

## How It Works

- **One authority.** The YAML under `.archcontext/` (model, manifest, policies, refactor decisions) and `docs/adr/` are the only declarative truth. All writes go through a ChangeSet: a fail-closed plan, explicit approval, digest checks and an atomic apply.
- **Built-in code facts.** A `web-tree-sitter` engine extracts imports, calls and declarations for TypeScript, TSX, JavaScript, Python, Go and Rust. Facts are keyed by blob SHA-256 in one `code-facts.sqlite` per repository, which all worktrees share. Nothing is written into the worktree.
- **Discardable caches.** SQLite files under the state root (`archctx paths` shows it) are caches. Delete them and no node, relation or decision is lost.
- **Read-only paths.** `resolve`, `deps`, `flows check`, `checkpoint`, `verify`, `docs anchors`, `projection freshness` and `export native` run in process. They start no daemon.
- **One daemon.** Commands that need runtime state start one `archctxd` per state root on demand. It stops after 15 idle minutes or on `archctx daemon stop`.

## Generated Architecture Docs

ArchContext renders docs from the model into `docs/architecture/`. The profile selects the outputs: module pages, Mermaid, Structurizr and LikeC4 diagrams, architecture history and agent-context regions. `docs/architecture/.projection-manifest.json` records each output digest.

- Text inside `ARCHCONTEXT:generated` markers is generated. Text outside them belongs to humans and is kept.
- Two profiles: `default` (a page per node) and `repo-harness/v1` (a page per capability, for [repo-harness](https://github.com/aimpact-inc/repo-harness)).
- `archctx projection publish` is writer mode. It renders on the remote base and keeps one rolling `archctx/projection` pull request up to date. `archctx projection verify-pr` proves that such a PR changes generated output only.

## Privacy And Network

- Nothing leaves the machine by default. ArchContext never stores source bodies, raw diffs, prompts, model output or secrets in its caches, ledgers or error envelopes.
- Only three channels go out: Context7 documentation lookups (`archctx docs resolve|pin|fetch --allow-network`), the npm update check, and `archctx projection publish`.
- `ARCHCONTEXT_EGRESS_MODE=local-only` blocks all three.
- Practice assets ship inside the package and work offline. Repository overlays live in `.archcontext/practices/`.

## Develop This Repository

```bash
bun install
bun test
bun run verify
```

| Package | Role |
|---|---|
| `packages/contracts` | Contract types and JSON Schemas (published as `archctx-contracts`) |
| `packages/core` | Pure domain logic: model, changeset, analysis, projection |
| `packages/local-runtime` | Code facts, storage, daemon host, egress admission |
| `packages/surfaces` | The `archctx` CLI |

## Documentation

- [`docs/spec.md`](docs/spec.md): product spec and release state.
- [`docs/runbooks/`](docs/runbooks/): operations, for example [projections](docs/runbooks/architecture-documentation-projections.md), [projection writer](docs/runbooks/projection-writer.md), [code facts readiness](docs/runbooks/code-facts-readiness.md), [practice assets](docs/runbooks/practice-assets-v1.md), [troubleshooting](docs/runbooks/troubleshooting.md).
- [`docs/adr-index.md`](docs/adr-index.md): architecture decisions.
- [`docs/architecture/archimap.html`](docs/architecture/archimap.html): this repository's own architecture map.
