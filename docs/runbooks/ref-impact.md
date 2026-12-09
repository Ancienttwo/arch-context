# Stateless ref impact

```sh
archctx impact --base main --head HEAD --depth 1 --json
archctx impact --paths-from changed-paths.txt --depth 1 --json
```

Ref mode reads immutable Git objects without checkout or daemon startup. It maps
changed paths to base and head ownership, preserves ambiguous owners, follows
dependents in the head model and reports model additions, removals and changed
fields. Renames are represented as a deletion plus an addition. Line counts use
raw blobs, independent of current worktree attributes; binary or budget-limited
counts remain unknown. Depth is bounded to 0 through 10.

Paths mode accepts newline-separated repository-relative paths from a file or
stdin (`--paths-from -`). It uses the stable current worktree model; line counts
and model delta remain unknown. Paths mode cannot be combined with ref flags.
LF and CRLF delimit records. Empty records are ignored; leading and trailing
whitespace belongs to the path and is preserved, including whitespace-only paths.

## Ref-bound flow evidence

Ref mode resolves flow-step symbol ranges through the built-in content-addressed
code facts engine ([ADR-0059](../adr/ADR-0059-builtin-blob-code-facts-engine.md)).
It reads immutable Git tree and blob objects (`git ls-tree`, `git cat-file --batch`),
opens the repository's `code-facts.sqlite` store under OS user data read-only when
present to reuse cached `git_oid_map` and `blob_facts` rows, and parses uncached
supported-language blobs (TypeScript, TSX, JavaScript, Python, Go, and Rust) in
memory with `web-tree-sitter` when grammars are loaded. It never requires the live
worktree checkout to match either target ref, starts no external indexer process,
and writes no files to the worktree or store. Hunk coordinates come from bounded
comparisons of the same raw blobs.

Changed head ranges report the affected flow step. An authoritative zero-match
lookup in a supported, valid UTF-8, error-free file under the 1 MiB extraction
limit reports `selector-unresolved-at-head`. Ambiguous declarations, missing
files, unsupported languages, syntax-error files, oversized files, and invalid
ranges identify the step with `selector-evidence-unavailable`. Partial positive
findings remain visible while aggregate coverage stays unknown. Deleted base
lines require separately bound base evidence.

When selector evidence cannot be bound for a ref, impact summarizes the refusal
as `ref-code-facts-unavailable`. `flows check --no-sync` inspects the worktree's
built-in code facts store read-only and exposes the specific reason:
`index-missing`, `index-open-failed`, `code-facts-read-not-ready`, or
`code-facts-unavailable`.

Ref mode runs only read-only Git object commands (`rev-parse`, `ls-tree`,
`cat-file`, and `log`). It never runs `git status` or `git diff`, never mutates
the Git index, and writes nothing into the worktree.

Consumers must inspect reason codes, dependency coverage and truncation fields;
unknown or truncated output is not proof that no impact exists. Limits are
included in the response, including a shared line-diff work budget. Oversized or
invalid inputs fail with a structured error rather than fabricated coverage.

No model, ledger, source or Git worktree mutation is performed by this command.
Rollback of this feature is a revert of its code, schema and docs; there is no
persisted-data migration.
