# Archived Cloud, Control-Plane, and GitHub App Verification Snapshots (v1)

These files are frozen historical verification snapshots from the pre-v0.12 / v1 cloud governance,
GitHub App (`archcontext-staging`), Cloudflare Worker/D1 control plane, Organization Runner, and
ChatGPT Secure MCP Tunnel phases (`FG2`–`FG5`, cloud `FG6` gates, `M4`–`M6`, `S2`–`S4`, and
`production-ga-external-readback`).

Those cloud, attestation, runner, and SaaS billing surfaces were retired under
[ADR-0053](../../../adr/ADR-0053-retire-github-app-governance-bridge.md) and the local-first
`web-tree-sitter` + `blob_sha256` architecture (`docs/spec.md`). These snapshots are retained here
only as historical audit records and no longer represent active product requirements or runtime
surfaces.

`architecture-ledger-rollout.md` is the retired runbook for the 4-stage SQLite Hybrid Ledger promotion
state machine (`yaml -> dual -> ledger-shadow -> ledger-authoritative`). `docs/spec.md` records that
retirement; `.archcontext/` YAML is the sole declarative authority.
