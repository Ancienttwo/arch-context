# ArchContext Bootstrap Skill

Use this skill when installing or initializing ArchContext in a repository.

## SOP

1. Run `archctx init [--infer]` from a Git worktree; outside one it fails with `AC_REPO_NOT_FOUND` (`git-worktree-required`). Initialization writes the model only and does not create host instructions or documentation projections.
2. Run `archctx sync --json` to refresh the machine code facts without writing documentation.
3. Run `archctx model validate --json` and `archctx status --json`.
4. Do not manually edit `.archcontext/model`; future writes go through `archctx plan` and `archctx apply`.

## Tool Contract

- Before coding: run `archctx prepare --task "<task>" --json` (or `archctx context --path <path> --json`).
- Before final response: run `archctx complete --head-sha <sha> --json`.
- Skills do not implement architecture logic; they only route to CLI runtime tools.
