# ArchContext ADR Index

All in-force ADRs under `docs/adr/` use the same `archcontext.adr/v1` frontmatter contract:

```yaml
schemaVersion: archcontext.adr/v1
id: adr.0001.short-slug
title: Human title
decidedAt: 2026-06-19
appliesTo:
  - module.architecture-context.core
supersedes: []
```

An ADR's presence on `HEAD` under `docs/adr/` marks it in force (no frontmatter `status` field or prose `Status:` line). Superseded ADRs are removed from `docs/adr/` and preserved in Git history; retired records are noted below.

`appliesTo` lists architecture node ids from `.archcontext/model/nodes/`; `archctx validate` fails, and a ChangeSet rolls back, when any listed id resolves to no node.

Only the top-level `appliesTo` key is read, so the rest of the frontmatter can be any YAML. It accepts:

- an inline list, `appliesTo: [module.a, 'module.b']`, or `appliesTo: []`;
- a block list of `- id` items, indented or at column zero, with every item at the same indent;
- single or double quotes around an id, and `#` comments on their own line or after a value.

Anything else, such as a scalar, a block scalar (`|`, `>`), a nested list or mapping, an empty `-` item or a repeated `appliesTo` key, is reported as a malformed `appliesTo`. An `appliesTo:` with no items lists nothing.

The set below mirrors PRD §28 and is intentionally complete before package work begins, so implementation packages do not invent their own semantics.

| ADR | Title |
|---|---|
| ADR-0001 | Agentic Architecture Control Loop |
| ADR-0003 | Local-first Trust Boundary |
| ADR-0004 | SQLite Local Store |
| ADR-0005 | Single-writer Runtime Daemon |
| ADR-0006 | CLI and MCP as Thin Adapters |
| ADR-0007 | Structured Architecture Source of Truth |
| ADR-0008 | Declared / Observed / Verified |
| ADR-0009 | Target State vs Migration State |
| ADR-0010 | Compatibility Code Requires Contract |
| ADR-0011 | Architecture Intervention |
| ADR-0012 | ChangeSet-only Architecture Writes |
| ADR-0013 | Progressive Architecture |
| ADR-0014 | Context Compiler with Budget |
| ADR-0017 | Cloudflare Control Plane |
| ADR-0018 | Dual MCP Surface |
| ADR-0019 | ChatGPT via Secure MCP Tunnel |
| ADR-0020 | MCP Apps Standard-first UI |
| ADR-0021 | First-party Skills as SOP Only |
| ADR-0023 | User-level Private Entitlement |
| ADR-0025 | Evidence Confidence and Proof Required |
| ADR-0026 | Multi-repo Architecture Context |
| ADR-0028 | Per-seat Billing v1 |
| ADR-0029 | Notification Providers |
| ADR-0030 | Model Interop Adapters |
| ADR-0031 | ChatGPT App GA |
| ADR-0032 | Browser Architecture Explorer |
| ADR-0033 | Semantic Retrieval and Embeddings |
| ADR-0034 | One-package Local Product Distribution |
| ADR-0035 | GitHub Governance Privacy Contract |
| ADR-0036 | Deterministic Gate, LLM Advisory |
| ADR-0037 | Runtime State Placement and Identity |
| ADR-0038 | Versioned Architecture Practice Assets |
| ADR-0039 | External Documentation Is Advisory and Untrusted |
| ADR-0040 | Hybrid Architecture Ledger |
| ADR-0041 | Daemon-Driven Local Architecture Audit with Advisory GitHub Issue Drafts |
| ADR-0042 | Local Approve-and-Publish for Advisory GitHub Issue Drafts |
| ADR-0043 | Agent Context Provider |
| ADR-0044 | Authority-Aware Explorer View Compiler |
| ADR-0045 | Authority-Separated Data Engine |
| ADR-0046 | Refactor Decisions in Git |
| ADR-0047 | Projection Manifest v3 and Per-Target Identity |
| ADR-0048 | Projection Writer Mode and the Rolling Generated-Only Pull Request |
| ADR-0049 | Architecture Layers and the Runtime Topology View |
| ADR-0050 | Architecture Ledger Authority Matrix |
| ADR-0051 | Script Surface Policy |
| ADR-0053 | Retire the GitHub App Governance Bridge |
| ADR-0054 | State Machine Model Kind and Statechart Projection |
| ADR-0055 | Governance Receipt Spans the Run Attempts of One SHA |
| ADR-0056 | Render-Equivalent Projection Freshness and the Complete Projection Manifest |
| ADR-0057 | The Default Layout Drops the Architecture Changelog Target |
| ADR-0059 | Built-In Content-Addressed Code Facts Engine with web-tree-sitter |

## Retired ADRs (removed from `docs/adr/`, preserved in Git history)

- ADR-0002, ADR-0058 — superseded by ADR-0059
- ADR-0015, ADR-0016, ADR-0024, ADR-0027 — superseded by ADR-0053
- ADR-0022 — superseded by ADR-0029
- ADR-0052 — superseded by ADR-0055
