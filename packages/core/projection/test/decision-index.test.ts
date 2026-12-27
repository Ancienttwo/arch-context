import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ARCHITECTURE_DOCS_LAYOUT_VERSION,
  ARCHITECTURE_DOCS_RENDERER_VERSION,
  REPO_HARNESS_PROJECTION_PROFILE,
  architectureDocumentationProjectionProvenance,
  loadArchitectureDecisionRecords,
  renderArchitectureDocumentationProjection
} from "../src/index";
import { fixtureArchitectureHistory } from "./fixture-source-files";

function withAdr(body: string, check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "archctx-adr-index-"));
  try {
    mkdirSync(join(root, "docs/adr"), { recursive: true });
    writeFileSync(join(root, "docs/adr/ADR-0001-test.md"), body);
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("ADR index source metadata", () => {
  test("uses YAML title and status despite conflicting Markdown headings", () => {
    withAdr("\uFEFF---\r\ntitle: 'Use runtime: local' # display title\r\nstatus: accepted\r\nnotes: |\r\n  Other metadata may contain arbitrary text.\r\n---\r\n# Context\r\nStatus: rejected\r\n", (root) => {
      expect(loadArchitectureDecisionRecords(root)).toEqual([{
        id: "ADR-0001-test", path: "docs/adr/ADR-0001-test.md",
        title: "Use runtime: local", status: "accepted"
      }]);
    });
  });

  test("does not invent metadata from the body when frontmatter is missing or invalid", () => {
    for (const body of [
      "# Context\nStatus: accepted\n",
      "---\ntitle: Missing delimiter\n# Context\n",
      "---\nstatus: accepted\n---\n# Context\n",
      "---\ntitle: 42\n---\n# Context\n",
      "---\ntitle: A\nstatus: []\n---\n# Context\n",
      "---\ntitle: |\n  First line\n  Second line\n---\n# Context\n",
      "---\ntitle: A\nstatus: |\n  accepted\n  extra\n---\n# Context\n",
      "---\ntitle: A\ntitle: B\n---\n# Context\n"
    ]) {
      withAdr(body, (root) => expect(() => loadArchitectureDecisionRecords(root)).toThrow());
    }
  });

  test("reads the repository ADR catalog using declared titles", () => {
    const records = loadArchitectureDecisionRecords(resolve(import.meta.dir, "../../../.."));
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => record.title !== "Context")).toBe(true);
    expect(records.find((record) => record.id.startsWith("ADR-0001-"))?.title).toBe("Agentic Architecture Control Loop");
  });

  test("projects capability-scoped ADRs (including descendants) into repo-harness/v1 module docs only where bound", () => {
    const sourceDigest = `sha256:${"1".repeat(64)}`;
    const provenance = architectureDocumentationProjectionProvenance({
      sourceTreeDigest: sourceDigest,
      modelDigest: sourceDigest,
      rendererVersion: ARCHITECTURE_DOCS_RENDERER_VERSION,
      layoutVersion: ARCHITECTURE_DOCS_LAYOUT_VERSION,
      generatedFrom: { codeFactsProvider: "builtin", codeFactsVersion: "builtin-v3" }
    });
    const plan = renderArchitectureDocumentationProjection({
      profile: REPO_HARNESS_PROJECTION_PROFILE,
      sourceDigest,
      provenance,
      sourceScaleSignals: [],
      importGraphs: [],
      selectorEvidence: [],
      architectureHistory: fixtureArchitectureHistory,
      model: {
        nodes: [
          {
            id: "capability.core.billing",
            kind: "capability",
            name: "Billing",
            status: "active",
            summary: "Handles invoices.",
            extensions: { contractFiles: { agents: "AGENTS.md", claude: "CLAUDE.md" } }
          },
          {
            id: "component.billing.ledger",
            kind: "component",
            name: "Ledger",
            status: "active",
            parent: "capability.core.billing",
            summary: "Records ledger lines."
          },
          {
            id: "capability.core.search",
            kind: "capability",
            name: "Search",
            status: "active",
            summary: "Indexes docs.",
            extensions: { contractFiles: { agents: "AGENTS.md", claude: "CLAUDE.md" } }
          }
        ],
        relations: [],
        flows: []
      },
      decisions: [
        {
          id: "ADR-0001-ledger-rounding",
          title: "Round ledger totals half-even",
          path: "docs/adr/ADR-0001-ledger-rounding.md",
          status: "accepted",
          appliesTo: ["component.billing.ledger"]
        }
      ],
      existingFiles: []
    });
    const billing = plan.files.find((file) => file.path === "docs/architecture/modules/core/billing.md");
    const search = plan.files.find((file) => file.path === "docs/architecture/modules/core/search.md");
    expect(billing?.body).toContain("### 1.6 架構決策 (ADR)");
    expect(billing?.body).toContain("[Round ledger totals half-even](../../../adr/ADR-0001-ledger-rounding.md) (`ADR-0001-ledger-rounding`) — accepted");
    expect(search?.body).not.toContain("### 1.6 架構決策 (ADR)");
  });
});
