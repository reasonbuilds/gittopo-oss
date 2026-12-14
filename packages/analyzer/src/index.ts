export {
  type FixPromptItem,
  type HealthGrade,
  type RepoHealthIssue,
  type RepoHealthIssueCategory,
  type RepoHealthIssueSeverity,
  type RepoHealthMetrics,
  type RepoHealthScore,
  generateCompactAgentContext,
  generateFixPrompts,
  scoreRepoHealth,
} from "@gittopo/graph-ir";
export { ANALYZER_VERSION, analyzeRepository, analyzeRepositoryWithCoverage } from "./analyze.js";
export { parseWholeNumber } from "./options.js";
export { BarrelSymbolResolver, type SymbolOrigin } from "./barrel-resolver.js";
export {
  type FileClassification,
  buildDomains,
  classifyCodeFile,
  extractApiRoutePattern,
  formatDomainLabel,
  isTestFilePath,
  matchApiRouteUrl,
} from "./classifier.js";
export { type DrizzleExtractionResult, extractDrizzleSchemas } from "./drizzle-extractor.js";
export {
  type DetectedRepoMeta,
  detectActionDefaultBranch,
  detectRepoMetadata,
} from "./git-meta.js";
export { type BrowserBuildConstants, extractModuleInfo } from "./oxc-extractor.js";
export {
  type PrismaExtractionResult,
  extractPrismaSchema,
  normalizeTableId,
} from "./prisma-extractor.js";
export { redactGraphIR } from "./redactor.js";
export { ModuleResolver, type ResolvedImport } from "./resolver.js";
export {
  EXTERNAL_SDK_REGISTRY,
  extractPackageName,
  matchExternalSdk,
} from "./sdk-registry.js";
export {
  type ScannedRepository,
  mapInputKind,
  isSupportedCodeFile,
  scanRepositoryFiles,
  UnreadableIgnoreFileError,
} from "./scanner.js";
export { type SqlExtractionResult, extractSqlSchema } from "./sql-extractor.js";
export type {
  AnalyzeRepositoryOptions,
  DrizzleForeignKeyRef,
  ExtractedForeignKey,
  ExtractedTable,
  ExternalSdkDefinition,
  ImportBinding,
  ParsedDrizzleTable,
  ParsedDynamicImport,
  ParsedFetchCall,
  ParsedImport,
  ParsedModule,
  ParsedPrismaCall,
  ParsedReExport,
  ParsedStarExport,
  TypeScriptEmitOptions,
} from "./types.js";
