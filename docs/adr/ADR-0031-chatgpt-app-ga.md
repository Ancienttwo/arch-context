---
schemaVersion: archcontext.adr/v1
id: adr.0031.chatgpt-app-ga
title: ChatGPT App GA
decidedAt: 2026-06-19
appliesTo:
  - module.architecture-context.cloud
  - component.architecture-context.surfaces.mcp-local
  - module.architecture-context.surfaces
  - component.architecture-context.cloud.control-plane
supersedes: []
---

# Context

MVP proved ChatGPT access through a local Secure MCP Tunnel and a remote metadata-only MCP surface. GA needs a publishable app package, directory metadata, and complete UI states without weakening the local-first trust boundary.

# Decision

Ship ChatGPT App GA as a Cloud Metadata App plus local runtime tunnel. Remote MCP exposes account, billing, installation, device, directory, and policy metadata only. Private repository content, architecture bodies, findings, and writes stay behind the local runtime. Write tools remain disabled by default and require explicit local approval: the caller sets `approved: true`, and apply is checked against the expected worktree digest and each operation's expected hash (see [ADR-0012](ADR-0012-changeset-only-architecture-writes.md) and [the explicit-approval note](../researches/20261010-changeset-explicit-approval.md)).

## Retired Options

- Interactive local confirmation prompt without explicit `approved: true`, expected worktree digest, and per-operation expected hash preconditions (replaced on 2026-10-11 by the explicit-approval model).

# Consequences

- GPT App Directory packaging can be published without proxying repository content through ArchContext SaaS.
- GA UI must show data-sharing disclosure and render Intervention, Migration Progress, and ChangeSet Diff states.
- Tunnel revocation invalidates the local runtime path.
- App review artifacts include manifest, privacy page, permissions, and rollback/version strategy.
