import type { Directive, HttpMethod } from "@gittopo/graph-ir";

export interface AnalyzeRepositoryOptions {
  rootDir: string;
  owner: string;
  name: string;
  commitSha: string;
  defaultBranch?: string;
  ref?: string;
  redact?: boolean;
  /** Key of the hash that hides names when redact is set. Without it each run draws its own key. */
  redactKey?: string;
  maxFiles?: number;
  onReport?: (report: { unlinkedDatabaseCalls: number }) => void;
}

export interface ImportBinding {
  importedName: string;
  localName: string;
  isType: boolean;
  usedOnlyAsType?: boolean;
  /** Members read from a default import, as `local.Name` or `const { Name } = local`. */
  accessedMembers?: string[];
}

export interface ParsedImport {
  specifier: string;
  bindings: ImportBinding[];
  isNamespace: boolean;
  namespaceLocalName?: string;
  namespaceUsedOnlyAsType?: boolean;
  /** Members read from the namespace import, as `ns.Name` or `const { Name } = ns`. */
  namespaceAccessedMembers?: string[];
  isSideEffect: boolean;
  isTypeOnly: boolean;
  line: number;
  /** A require() call in a branch that the Next.js browser build drops before it resolves imports. */
  droppedFromBrowserBuild?: boolean;
}

export interface ParsedDynamicImport {
  specifier: string;
  line: number;
  /** The import() sits in a branch that the Next.js browser build drops before it resolves imports. */
  droppedFromBrowserBuild?: boolean;
}

export interface ParsedReExport {
  specifier: string;
  exportedName: string;
  importedName: string;
  isType: boolean;
  line: number;
}

export interface ParsedStarExport {
  specifier: string;
  namespaceAlias?: string;
  isType: boolean;
  line: number;
}

export interface ParsedFetchCall {
  path: string;
  line: number;
  /**
   * Set when the call used an absolute http(s) address. Absent for a path that
   * starts at the site root. The host is not treated as this app's own host here.
   */
  host?: string;
}

export interface ParsedPrismaCall {
  start: number;
  client?: DatabaseRef;
  delegate?: DatabaseRef;
  modelDelegate: string;
  operation: string;
  line: number;
}

export interface DatabasePath {
  specifier: string;
  name: string;
  steps: string[];
  conditional?: true;
  localTable?: string;
  commonJS?: true;
}

export type DatabaseRef =
  | DatabasePath
  | { kind: "member"; object: DatabaseRef; name: string }
  | { kind: "invoke"; callee: DatabaseRef; args: (DatabaseRef | undefined)[]; construct: boolean }
  | { kind: "record"; fields: Map<string, DatabaseRef> }
  | { kind: "merge"; parts: DatabaseRef[] }
  | { kind: "function"; params: number[]; result?: DatabaseRef; async?: true }
  | { kind: "await"; value: DatabaseRef }
  | { kind: "parameter"; id: number }
  | { kind: "choice"; values: DatabaseRef[] }
  | { kind: "callback"; callee: DatabaseRef; index: number };

export interface DrizzleForeignKeyRef {
  columnName: string;
  targetVarName: string;
  targetColumn?: string;
  line: number;
}

export interface ParsedDrizzleTable {
  varName: string;
  tableName: string;
  dialect: "pg" | "mysql" | "sqlite" | "singlestore";
  exported: boolean;
  references: DrizzleForeignKeyRef[];
  line: number;
}

export interface TypeScriptEmitOptions {
  keepsValueImports: boolean;
  jsxFactoryNames: string[];
}

export interface ParsedModule {
  filePath: string;
  loc: number;
  directive?: Directive;
  hasFunctionLevelUseServer: boolean;
  hasJsx: boolean;
  hasLocalDeclarations: boolean;
  definedExports: string[];
  allExportedSymbols: string[];
  httpMethods: HttpMethod[];
  imports: ParsedImport[];
  dynamicImports: ParsedDynamicImport[];
  reExports: ParsedReExport[];
  starExports: ParsedStarExport[];
  fetchCalls: ParsedFetchCall[];
  envKeys: string[];
  prismaCalls: ParsedPrismaCall[];
  rawDatabaseCalls: { client: DatabaseRef; library: "prisma" | "drizzle"; start: number }[];
  databaseExports: Map<string, DatabaseRef>;
  commonJSValue?: DatabaseRef;
  databaseArguments: Map<number, DatabaseRef[]>;
  importedDatabaseCalls: Extract<DatabaseRef, { kind: "invoke" }>[];
  parameterReceivers: Map<number, DatabaseRef>;
  drizzleCalls: {
    receiver?: DatabaseRef;
    table?: DatabaseRef;
    operation: string;
    line: number;
    start: number;
  }[];
  drizzleTables: ParsedDrizzleTable[];
  schemaFactoryRefs: DatabaseRef[];
  /**
   * Hosts a layout file names as this application's own origin, from a literal
   * `metadataBase` value. Absent unless this file is a layout that sets one.
   */
  originHosts?: string[];
  /** True for a next.config file. That file is the boundary for path prefixes. */
  hasNextConfig?: boolean;
  /**
   * Proven path prefix from the exported next.config object. Absent when that
   * object sets no prefix. An empty string is not used; a missing prefix is "".
   */
  configuredBasePath?: string;
  /** Number of syntax errors; the file was then read only as far as the parser could recover. */
  parseErrors?: number;
}

export interface ExtractedTable {
  id: string;
  name: string;
  source: "prisma" | "drizzle" | "sql";
  filePath: string;
  modelName?: string;
  varName?: string;
}

export interface ExtractedForeignKey {
  sourceTableId: string;
  targetTableId: string;
  symbol: string;
  line?: number;
}

export interface ExternalSdkDefinition {
  id: string;
  label: string;
  category: string;
  packages: ReadonlyArray<string>;
  prefixes?: ReadonlyArray<string>;
}
