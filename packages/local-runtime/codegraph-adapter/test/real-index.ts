import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isCodeFactsGrammarLoaded } from "../../code-facts-extractor/src/index";
import { CodeFactsBlobStore, defaultCodeFactsStorePath } from "../../code-facts-store/src/index";
import { findRepositoryRoot } from "../../git-adapter/src/index";
import { syncBuiltinTreeFactsSync } from "../../builtin-code-facts/src/index";

const CLI_MAIN = fileURLToPath(new URL("../../../surfaces/cli/src/main.ts", import.meta.url));

/** Populates the repository-scoped `code-facts.sqlite` store for `root` with zero `.codegraph` footprint. */
export function indexCodeGraphFixture(root: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env === process.env && isCodeFactsGrammarLoaded("typescript") && isCodeFactsGrammarLoaded("javascript")) {
    syncBuiltinTreeFactsSync(root);
    return;
  }
  execFileSync(process.execPath, [CLI_MAIN, "index", "seed", "--json"], {
    cwd: root,
    stdio: "pipe",
    timeout: 60_000,
    env
  });
}

/** Syncs `code-facts.sqlite` up to the current worktree state of `root`. */
export function syncCodeGraphFixture(root: string, env: NodeJS.ProcessEnv = process.env): void {
  indexCodeGraphFixture(root, env);
}

/** Creates an initialized `code-facts.sqlite` store in an incomplete, version-mismatched (`not-ready`) state. */
export function incompleteCodeGraphFixture(root: string): void {
  const dbPath = defaultCodeFactsStorePath(findRepositoryRoot(root));
  const store = CodeFactsBlobStore.openWritable(dbPath);
  try {
    store.writeEngineMeta("built_with_version", "1.6.1");
    store.writeEngineMeta("index_state", "indexing");
    store.writeEngineMeta("pending_refs", "128");
  } finally {
    store.close();
  }
}
