# Generated runtime module dependencies

A Git-ignored generated JavaScript module is not a source file. Do not put a compiled bundle in Git merely to make an architecture constraint resolve. Declare the output as an exact owned path in `source.include` and identify its tracked producer in the same owning node:

```yaml
source:
  include:
    - src/runtime/**
    - dist/runtime.js
  generatedModules:
    - output: dist/runtime.js
      producer: scripts/build-runtime.ts
```

The producer must itself be a regular file tracked in HEAD with unambiguous architecture ownership and must belong to the authoritative worktree digest; it may belong to a separate build component. The output must have exactly one declaration and unambiguous normal ownership under the declaring node. Use ordinary ChangeSet model updates. Neither a generic `dist/**` exemption nor an import alias is implied. This initial support covers exact relative JS, MJS and CJS import specifiers in dependency constraints; it does not synthesize symbols or include ignored output in source indexing, source metrics, or commit-only code facts.

The actual build job, not ArchContext, runs its trusted build. Before building, capture `data.sourceDigest` from `archctx constraints generated-build --json`. After the successful build, run `archctx constraints generated-build --output dist/runtime.js --source-digest <captured-digest> --json` and write only the returned `data` object to `dist/runtime.js.archctx-build.json`, alongside the ignored output. Capture the source digest before redirecting any output; keep temporary receipt files ignored as well. Build and receipt should be regenerated together; never attach a receipt to an output from an unrelated build. The command verifies the same Git-visible source digest and computes the actual artifact digest but does not execute or cryptographically attest a build command. It is a local build observation, not remote supply-chain provenance. `archctx constraints check --json` then reads the ordinary source index and verifies the declared output and receipt against the current source digest.

Missing output or receipt, stale source or artifact digest, ambiguous ownership, missing/untracked producer, nonregular/redirected file, or undeclared import remains unresolved. Existing constraints still evaluate the actual output owner; a forbidden target remains forbidden. A clean checkout without a build is intentionally undetermined where a generated import affects a constraint. No arbitrary ignored directory is indexed. The receipt reader is limited to 4 KiB of metadata and 128 MiB of actual module bytes; an unreadable or oversized artifact is unknown. The constraint response includes `generatedModuleObservations` with verified output/producer and source/output digests when such evidence was used.
