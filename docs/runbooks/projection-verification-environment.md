# Local projection verification environment

Use the repository-pinned Bun 1.4.5. On the diagnosed macOS machine, starting Bun from system temporary fixture directories incurred substantial directory-enumeration work before user code; even `bun -e` exceeded five seconds once. Repeated starts also exhausted a projection integration test's outer budget. This was reproduced without CodeGraph.

For local projection verification, give this invocation an isolated temporary base in the worktree's ignored operations directory:

```sh
task_tmp_dir="$PWD/_ops/verification-tmp"
mkdir -p "$task_tmp_dir"
TMPDIR="$task_tmp_dir" bun test --timeout 60000 \
  packages/local-runtime/host/runtime-daemon/test/local-runtime.test.ts \
  packages/surfaces/cli/test/cli.test.ts \
  -t 'complete_task blocks active documentation projection drift until projections are reconciled|an accepted projection apply with no concurrent mutation delivers refresh signals on the first pass'
```

The fixture code still creates independent repositories and runs the real package-local CLI/RPC paths. Only this command inherits `TMPDIR`; no global temp setting is changed. Do not clean the system temp directory or other tasks' fixtures. The path must be writable and owned by this worktree/task. The verification contract fingerprints `TMPDIR` when consuming these results.

Keep all child and outer deadlines unchanged. A real child timeout still fails closed. Do not replace the public CLI with a version string, mock indexed proof, cache current-read authority, or treat a later pass as rewriting an earlier failure.
