import type {
  CodeFactsPort,
  CodeFactsSnapshot,
  NormalizedCodeContext,
  NormalizedSymbol,
  ObservedEvidence,
  SourceSelector,
  SymbolQuery,
  WorkspaceRef
} from "@archcontext/contracts";
import { resolveEffectiveRepositoryProvider } from "@archcontext/local-runtime/builtin-code-facts";

/**
 * Routes each workspace to the code-facts adapter that its repository resolves to
 * (`ADR-0059` §4 Slice S4): the builtin store by default, legacy CodeGraph when the env,
 * manifest, or an existing `.codegraph` index without a builtin store says so.
 */
export class RoutingCodeFactsAdapter implements CodeFactsPort {
  #builtin: CodeFactsPort | undefined;
  #codegraph: CodeFactsPort | undefined;
  #last: CodeFactsPort | undefined;

  constructor(
    private readonly createBuiltin: () => CodeFactsPort,
    private readonly createCodeGraph: () => CodeFactsPort,
    private readonly resolveProvider: (root: string) => "builtin" | "codegraph" = (root) => resolveEffectiveRepositoryProvider(root)
  ) {}

  private adapterFor(root: string): CodeFactsPort {
    const adapter = this.resolveProvider(root) === "codegraph"
      ? (this.#codegraph ??= this.createCodeGraph())
      : (this.#builtin ??= this.createBuiltin());
    this.#last = adapter;
    return adapter;
  }

  prepareSync(workspaceRoot: string): void {
    this.adapterFor(workspaceRoot).prepareSync?.(workspaceRoot);
  }

  ensureReady(workspace: WorkspaceRef, options?: { syncOnMiss?: boolean }): Promise<CodeFactsSnapshot> {
    return this.adapterFor(workspace.root).ensureReady(workspace, options);
  }

  sync(input: { workspace: WorkspaceRef; changedPaths?: string[] }): Promise<CodeFactsSnapshot> {
    return this.adapterFor(input.workspace.root).sync(input);
  }

  buildTaskContext(input: { workspace: WorkspaceRef; task: string; maxSymbols: number; includeSource: boolean; changedPaths?: string[] }): Promise<NormalizedCodeContext> {
    return this.adapterFor(input.workspace.root).buildTaskContext(input);
  }

  findSymbols(query: SymbolQuery, workspace: WorkspaceRef): Promise<NormalizedSymbol[]> {
    return this.adapterFor(workspace.root).findSymbols(query, workspace);
  }

  resolveEvidence(selectors: SourceSelector[], workspace?: WorkspaceRef): Promise<ObservedEvidence[]> {
    const adapter = workspace ? this.adapterFor(workspace.root) : this.#last ?? (this.#builtin ??= this.createBuiltin());
    return adapter.resolveEvidence(selectors, workspace);
  }
}
