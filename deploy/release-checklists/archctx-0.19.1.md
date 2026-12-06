# archctx / archctx-contracts 0.19.1 preparation

The release covers the fixes after `v0.19.0` (`0954805`) on `main`.
This patch release closes the built-in code facts regressions observed when running `0.19.0` against real TypeScript repositories (`repo-harness`), bumps `EXTRACTION_VERSION` to `3`, and retires the residual `codegraph-init` failure action.

## Release notes

archctx 0.19.1 fixes import-population truncation, TypeScript/JavaScript declaration and call resolution gaps in the built-in code facts engine, and residual `codegraph-init` error metadata.

- **Import statement deduplication and 64,000 limit:** `builtinRepositoryImportPairs` now collapses multi-binding import statements (`import { a, b, c } from "./x"`) to one import-statement observation before counting and applying `importNodeLimit`, and `CODEGRAPH_IMPORT_NODE_READ_LIMIT` is restored to `64,000` (#585). Repositories with large destructured imports no longer degrade to `coverage: "partial"` (`code-facts-import-limit`).
- **Built-in TS/JS extractor and L2 call resolution (`extractionVersion: 3`):**
  - Extract nested function-valued variable declarations (`const fn = () => ...`) inside functions and resolve intra-file lexical sibling calls across enclosing scopes so nested anchors and state machines keep exact digests.
  - Extract object-literal arrow/function properties (`{ send: (...) => ... }`) and class arrow fields as methods.
  - Aggregate lexically contained descendant outgoing edges (`parentDeclOrd` closure) in `loadBuiltinCapabilityProjectionInputs` so factory-returned methods (`createFactory().finalize()`) attribute their calls to the parent entrypoint.
  - Extract TypeScript `interface` `method_signature` declarations and bind static lexical receiver types (constructor instances `new Foo()`, typed parameters, local type-alias intersections/unions, and object spreads `{ ...defaults, ...effects }`), resolving receiver method calls through re-export barrels as well as intra-file declarations.
- **Error contract cleanup:** `ERROR_CATALOG.AC_CODE_FACTS_UNAVAILABLE.action` is now `rebuild-code-facts` (replacing `codegraph-init`), and `index-missing` / `projection-writer` remediation text now points directly to `archctx sync` and `archctx index seed` without obsolete ADR-0058 base-index wording.

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together. The Node.js engine range (`>=22.22 <27`), the runtime RPC schema (`archcontext.runtime-rpc/v2`), `archcontext.product-version-manifest/v2`, and the local-cache SQLite migrations are unchanged from `0.19.0`.

- **Re-index on upgrade from `0.19.0`:** `runtime.codeFacts.extractionVersion` advances from `2` to `3`. Existing `0.19.0` stores report `extraction-version-mismatch` until you run `archctx sync` or `archctx index seed` once, which populates v3 blob facts and prunes stale v2 rows.
- **Failure action:** consumers matching `AC_CODE_FACTS_UNAVAILABLE` should expect `action: "rebuild-code-facts"` instead of `"codegraph-init"`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.19.0` version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
