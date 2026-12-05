import { expect, test } from "bun:test";
import type { CodeFactsPort, WorkspaceRef } from "@archcontext/contracts";
import { RoutingCodeFactsAdapter } from "../src/routing-code-facts";

function fakePort(name: string, calls: string[]): CodeFactsPort {
  return {
    prepareSync(root) { calls.push(`${name}:prepareSync:${root}`); },
    async ensureReady(workspace) { calls.push(`${name}:ensureReady:${workspace.root}`); return {} as never; },
    async sync(input) { calls.push(`${name}:sync:${input.workspace.root}`); return {} as never; },
    async buildTaskContext(input) { calls.push(`${name}:buildTaskContext:${input.workspace.root}`); return {} as never; },
    async findSymbols(_query, workspace) { calls.push(`${name}:findSymbols:${workspace.root}`); return []; },
    async resolveEvidence() { calls.push(`${name}:resolveEvidence`); return []; }
  };
}

test("routes each workspace to the provider its repository resolves to and creates adapters lazily", async () => {
  const calls: string[] = [];
  let created = 0;
  const routing = new RoutingCodeFactsAdapter(
    () => { created++; return fakePort("builtin", calls); },
    () => { created++; return fakePort("codegraph", calls); },
    (root) => (root === "/legacy" ? "codegraph" : "builtin")
  );
  const legacy = { root: "/legacy" } as WorkspaceRef;
  const modern = { root: "/modern" } as WorkspaceRef;

  routing.prepareSync("/legacy");
  await routing.ensureReady(legacy);
  await routing.resolveEvidence([]);
  await routing.sync({ workspace: modern });
  await routing.buildTaskContext({ workspace: modern, task: "t", maxSymbols: 1, includeSource: false });
  await routing.findSymbols({ query: "q" }, legacy);
  await routing.resolveEvidence([], modern);

  expect(created).toBe(2);
  expect(calls).toEqual([
    "codegraph:prepareSync:/legacy",
    "codegraph:ensureReady:/legacy",
    "codegraph:resolveEvidence",
    "builtin:sync:/modern",
    "builtin:buildTaskContext:/modern",
    "codegraph:findSymbols:/legacy",
    "builtin:resolveEvidence"
  ]);
});
