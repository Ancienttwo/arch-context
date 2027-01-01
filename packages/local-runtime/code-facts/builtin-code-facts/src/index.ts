export {
  BUILTIN_CODE_FACTS_SCHEMA_DIGEST,
  BUILTIN_CODE_FACTS_VERSION,
  BuiltinCodeFactsAdapter,
  MultiRepoBuiltinCodeFactsAdapter,
  type BuiltinCodeFactsAdapterOptions
} from "./adapter";
export {
  buildModuleResolutionIndex,
  buildResolvedL2Graph,
  builtinRepositoryImportPairs,
  declarationSymbolId,
  loadBuiltinCapabilityProjectionInputs,
  openBuiltinSymbolReader,
  readBuiltinRepositoryStructuralFacts,
  resolveImportTargetForLanguage,
  verifyBuiltinSymbolKillList,
  type ModuleResolutionIndex,
  type ResolvedDeclarationNodeV1,
  type ResolvedL2GraphV1,
  type ResolvedSymbolEdgeV1
} from "./module-resolver";
export {
  preloadCodeFactsGrammars,
  readBuiltinRefImpactFactsSync
} from "./ref-impact";
export {
  assertBuiltinRepositoryCodeFactsReady,
  builtinCodeFactsStorePresent,
  effectiveCodeFactsAvailable,
  inspectBuiltinRepositoryCodeFacts,
  inspectBuiltinRepositoryCodeFactsReadiness,
  prepareBuiltinArchitectureDocumentationProjectionSnapshot,
  prepareBuiltinProjectionCodeFacts,
  readManifestCodeFactsProvider,
  resolveEffectiveRepositoryProvider,
  retiredCodeFactsProviderWarnings,
  runBuiltinIndexSeed,
  type BuiltinRepositoryCodeFactsOptions,
  type EffectiveRepositoryProviderOptions
} from "./repository-facts";
export {
  ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV,
  AUTO_PRUNE_STORE_BYTES,
  buildWorktreeTreeManifest,
  computeTreeFactsDigest,
  resolveCodeFactsProviderId,
  resolveManifestBlobFactsSync,
  streamGitBlobsChunked,
  syncBuiltinTreeFacts,
  syncBuiltinTreeFactsSync,
  type BuiltinTreeManifestBuildResult,
  type BuiltinTreeManifestV1,
  type SyncBuiltinTreeResult,
  type TreeSourceBlobEntryV1
} from "./tree-manifest";

export {
  EXTRACTION_VERSION,
  activeCodeFactsExtractorEngine,
  inspectNativeKernelStatus,
  type NativeKernelHealthStatus,
  type NativeKernelLoadSource,
  type NativeKernelStatus
} from "../../code-facts-extractor/src/index";
export * from "./shared-contracts";
