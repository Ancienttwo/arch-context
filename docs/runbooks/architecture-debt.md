# Architecture debt reads

`archctx debt --changed-path src/pay.ts --json` runs in process. Repeat `--changed-path` for
more paths; omit it to inspect the repository. The reader does not start a daemon, render
documents, sync code facts or write model/runtime state. It requires Git and an adopted model.
Invalid paths and missing authority return typed error envelopes.

The `archcontext.architecture-debt/v1` payload reports measured ownership, human citation and
state machine problems, the affected paths/nodes/capabilities, the producer's reason, and an action. Source
byte stamps are not an input. A logic-only edit with no measured problem owes no task.

Ownership uses the existing parent-chain measurement used by dependency and refactor checks.
An unclaimed path is actionable under a declared source root and outside declared excludes.
With no source declarations at all, the existing ownership resolver treats the entire repository
as unowned; adopting a model alone does not establish source ownership.
Files that have been deleted are not new unowned files; citations pointing at them are checked.
Citation checks reuse `docs anchors`, including citations in another capability's document that
refer to a changed file. Model/policy edits inspect repository scope because they can change
obligations outside a source path's current owner.

## Coverage and identity

Always inspect `checks` and `coverage`. An empty `items` array with partial coverage does **not**
prove the absence of dependency, flow or practice debt. The edit-time reader explicitly defers
those checks to completion. Missing symbol evidence remains an anchors coverage
gap. No parser or guessed dependency set replaces unavailable code facts evidence.

`items[].id` binds the problem's subject, independent of absolute worktree path, branch or time.
`digest` binds the whole debt result, including coverage and measured counts. Consumers use
that digest to deduplicate debt notices. Actions name a diagnostic command or the ChangeSet
planning surface; reads never grant permission to apply a suggested model edit.

`checkpoint --changed-path src/pay.ts` and MCP `archcontext_checkpoint {root, changedPaths?}`
return the same report directly as `data`, in process. They do not open a daemon, task session,
SQLite store or baseline, on success or failure. The former task/session/event/tool/digest/budget
inputs are rejected; CLI `--path` and `--changed` are also removed from this read operation.

Practice updates are explicit: `archctx practices checkpoint`, MCP
`archcontext_practice_checkpoint`, and daemon RPC `practiceCheckpoint`. They take the former
practice inputs and retain `archcontext.practice-checkpoint/v1`, stale-context handling,
coalescing and failure semantics. `prepare` remains an explicit state-writing operation that
seeds the baseline. Repeating it for the same task/cursor converges on the same snapshot;
its operational update timestamp can change. A debt read between prepare and the practice
writer leaves that snapshot untouched. The writer is the only checkpoint that advances it.
The practice `resultDigest` and `debt.digest` bind different results.

`archctx hook checkpoint --event post-edit --changed-path src/pay.ts` is the read hook.
Success is `archcontext.hook-debt-checkpoint/v1` with the debt report and a redacted `hookLog`.
A producer failure returns `archcontext.hook-checkpoint-fail-open/v1`, `accepted: false`,
`failOpen: true`, `coverage: unknown`, and the original typed error. It never fabricates a clean
report. Invalid flags fail closed in argument preflight; former hook checkpoint task, session,
tool, digest, budget, path and changed flags are rejected. Neither result accesses runtime/state.
`hook enqueue` is the separate explicit daemon queue writer. Current hook metadata advertises
these as separate enqueue/read entrypoints. Historical egress fixtures remain historical.

## State machines

The `state-machines` check sits between `flows` and `practices`, so every report has six
checks. A model with no state machine reports it with `complete` coverage and no item. The two
kinds name `archctx state-machines check --json` as their action; `docs/runbooks/state-machines.md`
explains the report and how to confirm a machine.

- `state-machine-rule`: a declared rule is `broken` (`rule-broken`), a rule that holds still
  carries a finding (`finding-resolved`), or the model has an `unreachable-state`, a
  `dead-step` or a `deadlock`. A rule with an open finding is not debt.
- `state-machine-stale`: an anchor is not `confirmed`; the reason code is the anchor status and
  `paths` is the anchor path. An `unchecked` symbol anchor is a coverage gap with its reason
  (`index-missing`, `index-open-failed`, `index-stale`), never an item.

The repository scope, which `complete` uses, checks every rule and every anchor; it never runs
the protection run. A changed-paths read checks the anchors on the changed paths and the symbol
anchors with a callee on them, and no rule, because a rule depends only on the model and a
changed model file already widens the read to the repository. It finds the callees in one batch
from the read-only built-in code facts store. Without a store, every symbol anchor is `unchecked` and the
check is `partial`. It parses no file and reads each anchored or callee file once. With ten
machines that each anchor a symbol on one changed file, the check adds at most 250 ms to the
edit-time read.

## Performance and remaining RFC work

The initial read probe on repo-harness took 4,137 ms for ownership, citations, current import
facts and selector proof, exceeding #328's 3,000 ms falsifier. Therefore edit-time reads use only
ownership and citations. The reduced CLI's three cold-process samples on that repository were
3,016 / 1,745 / 1,676 ms: the first still exceeds three seconds. These are workload observations,
not a latency SLA or a strict budget pass.
See `docs/researches/20261013-issue-328-debt-reader.md` for subject and verification limits.

## Completion judgment

`complete` returns repository-wide `data.debt` from the same evaluator. Ownership and anchors
run for an adopted model even without a documentation projection manifest. Dependency/flow
reads reuse S2 readiness, read-only selectors and import queries with downloads disabled; they
never sync the index. Completion itself retains its existing daemon session, code-facts sync,
projection gates and saved review result. Practice evidence comes from the daemon's existing
baseline/enforcement evaluation; a practice regression appears in debt but keeps its single
existing practice finding and its waiver/fail-open behavior.

Every measured debt item that blocks completion contributes a repair action. Missing, stale,
refused, truncated or concurrently changed evidence produces one deduplicated
`architecture-debt-coverage` warning, with the coverage level and reason codes. In particular,
a formerly passing repository with no code facts store now returns `pass_with_warnings`, not
`pass`; gaps do not invent failed proofs or required repair actions. Existing required-code-facts
preconditions still refuse where they did before. `practices:not-enabled` and `model-not-adopted`
are deliberate states, so they remain in coverage without an extra warning. An unadopted model
still fails existing model validation; an adopted but invalid model reports `invalid-schema`
without publishing a clean debt report. A mismatched task HEAD skips debt judgment and names
`architectureDebtChecksSkipped: stale-context` in review extensions.

Projection freshness remains separate, using S3's single evaluator unchanged. A source edit that
renders no differently never creates a debt item, though the existing freshness gate can
independently block.
The advertised `architecture-debt-v1` covers the reader, checkpoint attachment and completion
judgment. Renderer/protocol floors remain separate RFC work; this flag does not close #328.
