# Architecture Ledger Operations Runbooks

> Status: AL10 operational runbooks for local-first beta rollback and recovery
> Sprint: `plans/sprints/archctx-architecture-ledger-sprint-checklist.md`

These runbooks cover architecture-ledger incidents, SQLite corruption recovery,
documentation projection drift recovery, and provider disable. They operate inside Local Core. They do not authorize SQL-only
recovery, direct SQLite edits, raw source or diff capture, or subagent writes to
architecture authority.

## Shared Rules

- Treat `.archcontext/` YAML as the sole declarative architecture authority and
  the collaboration and rebuild boundary.
- Treat `runtime.sqlite` as operational state. Do not commit SQLite files, WAL
  files, daemon locks, logs, or local `_ops/` output to Git.
- Use daemon-owned commands for all ledger-affecting writes.
- Capture incident notes with IDs, counts, digests, reason codes, timestamps,
  command names, and sanitized paths only.
- Do not paste source bodies, raw diffs, prompt/completion bodies, provider
  tokens, private keys, or full CodeGraph output into runbooks, tickets, logs,
  or evidence packets.
- Stop ledger-affecting writes whenever corruption, replay mismatch, projection
  drift, or provider uncertainty could affect user work.

Common read-only triage:

```bash
archctx status --json
archctx doctor --json
archctx paths --json
archctx docs drift
```

## refactor-decisions

Human decisions on refactor recommendations live in Git, in
`.archcontext/refactor-decisions/<recommendationId>.json` (ADR-0046), not in
`runtime.sqlite`.

- Decide with `archctx recommendations <verb> --id <id> --reason <text>`. The
  daemon writes the decision file and the ledger audit events in one ChangeSet;
  if the events are not appended, the file is rolled back. Never hand-edit or create these files; the reader refuses
  unknown fields, conflict markers, a basename that does not match the id and
  any byte that is not the canonical serialization. CRLF line endings from a
  `core.autocrlf` checkout are accepted; the daemon rewrites the file as LF on
  the next decision.
- Commit the decision file. Another worktree or branch sees the decision only
  when its checkout contains that commit. A deleted worktree with an
  uncommitted decision loses it. In the other worktree, `recommendations show`
  answers it from the file, and any decision verb records it in that
  worktree's ledger; `refactor verify` needs that local record first. Record
  it in the consumer worktree before changing the code, with the command
  `refactor verify` names in `details.recordCommand`: it is the verb of the
  status the file states, so the Git decision keeps its status. A `resolved`
  file names no command.
- A SQLite human status whose decision file the checkout lacks is
  `ledger-audit`: history, not the current status. Deciding that id is refused
  (`AC_REFACTOR_STALE`, `ledger-audit-generation`); decide
  `details.currentRecommendationId` instead, after `refactor scan` when
  `details.currentRecorded` is false. `book recommendations` without `--open`
  lists such ids in `ledgerAuditRecommendationIds`.
- `recommendations metrics` reports ledger counts. It includes audit-only
  records and does not read the decision files, so it is not the current
  decision state of the checkout.
- Only Git-visible files in the directory are read. Ignore editor and OS files
  (`.DS_Store`, swap files) in `.gitignore`; any other untracked file there
  blocks refactor reads until it is removed.
- A merge conflict in a decision file blocks every refactor read
  (`AC_SCHEMA_INVALID`) until the conflict is resolved to one valid file.
- Upgrading from 0.7.x: refactor decisions recorded only in SQLite do not carry
  over. Refactor ids change (they are now scoped by the manifest `product.id`,
  and cycles are reported per module pair), so earlier decisions cannot match.
  The old ledger events stay as audit. Rescan and decide again.
- A repository without `product.id` in `.archcontext/manifest.yaml` gets
  `AC_MODEL_ADOPTION_REQUIRED` from refactor commands; add it through a
  ChangeSet.

## incident

Signal: An architecture-ledger operation reports `AC_CONTEXT_STALE`,
`AC_PRECONDITION_FAILED`, replay/materialized digest mismatch, repeated hook
fail-open, daemon startup failure, or unexpected ledger drift after a migration,
projection, checkpoint, or complete task.

Triage:

```bash
archctx status --json
archctx doctor --json
archctx paths --json
archctx docs drift
```

Containment:

1. Do not run new enforcement promotion. `.archcontext/` YAML is the sole
   declarative authority; SQLite files are discardable local caches.
2. Leave hooks fail-open. Do not convert hook failures into user-work blockers.
3. Preserve current Git state and collect only metadata: HEAD, worktree digest,
   request IDs, graph digests, reason codes, and command outputs.

Remediation:

```bash
archctx sync
archctx validate
archctx docs drift
```

If drift or replay mismatch remains, choose the drift or corruption runbook
below. If privacy markers appear in output, stop release promotion and run:

```bash
bun run verify
```

Verification:

- `archctx docs drift` is clean before `archctx complete`.
- Hook output remains fail-open with `egress: none` and `network: forbidden`.
- Incident record contains no source bodies, raw diffs, prompts, completions, or
  secrets.

## corruption-recovery

Signal: SQLite integrity check fails, `runtime.sqlite` cannot be opened, local
store schema migrations are incomplete, WAL/SHM files are inconsistent, or the
daemon reports local-store corruption.

If the target `runtime.sqlite` is an older ArchContext local-store schema and no
repo-local legacy source exists, current runtimes upgrade it in place through the
normal SQLite migration path. Unrelated SQLite files, malformed files, and
untrusted repo-local legacy sources still require operator repair or isolation;
the daemon must not silently adopt them.

Triage:

```bash
archctx paths --json
archctx doctor --json
archctx validate
```

Containment:

1. Stop `archctxd` if it is running.
2. Do not edit SQLite with `sqlite3`.
3. Copy or move the reported `runtime.sqlite`, `runtime.sqlite-wal`, and
   `runtime.sqlite-shm` files outside active state for later local inspection.
4. Keep Git `.archcontext/` files unchanged until drift is understood.

Remediation:

```bash
archctx sync
archctx validate
archctx status --json
```

Verification:

- Rebuilt local store passes `archctx doctor --json`.
- `archctx validate` passes against the unchanged `.archcontext/` YAML.

## drift-recovery

Signal: `archctx docs drift` or `complete_task` reports nonzero drift between
Git `.archcontext/` YAML and the generated architecture docs.

Triage:

```bash
archctx status --json
archctx docs drift
git status --short
```

Remediation: `.archcontext/` YAML is the reviewed source. Regenerate the
documentation projection from it through a ChangeSet:

```bash
archctx docs plan --id changeset.docs-drift-recovery
archctx docs apply --approved --id changeset.docs-drift-recovery --expected-worktree-digest <current>
archctx docs drift
```

Verification:

- `archctx docs drift` reports clean projection drift.
- `archctx complete` is not run until the drift check is clean.
- The PR includes the reviewed Git projection changes.

## provider-disable

Signal: Context7, model provider, or subagent runner is failing, slow,
misconfigured, rate-limited, returning malformed output, or suspected of
injecting untrusted content.

Triage:

```bash
archctx docs status
```

Containment:

```bash
unset OPENAI_API_KEY
unset ANTHROPIC_API_KEY
ARCHCONTEXT_CONTEXT7_ENABLED=0
ARCHCONTEXT_CONTEXT7_MODE=manual
archctx docs purge --all
```

Keep Local Core deterministic:

```bash
ARCHCONTEXT_CONTEXT7_ENABLED=0 archctx prepare --task "<task>"
ARCHCONTEXT_CONTEXT7_ENABLED=0 archctx practices checkpoint --task-session-id <session>
ARCHCONTEXT_CONTEXT7_ENABLED=0 archctx complete --task-session-id <session>
```

Remediation:

1. Leave Context7 disabled unless a library/version pin has been reviewed.
2. Leave real model provider credentials unset until a deterministic run passes.

Verification:

- `archctx docs status` shows Context7 disabled or manual-only.
- `archctx docs purge --all` reports the cache purge count.
- `prepare`, `checkpoint`, and `complete` still run without provider keys.
