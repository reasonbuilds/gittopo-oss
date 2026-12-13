import path from "node:path";
import {
  GRAPH_IR_SCHEMA_VERSION,
  type GraphEdge,
  type GraphIR,
  type GraphNode,
  detectClientToServerLeaks,
} from "@gittopo/graph-ir";
import { parseSync } from "oxc-parser";
import type { ModuleResolver, ResolvedImport } from "./resolver.js";
import { extractPackageName } from "./sdk-registry.js";
import type { ParsedModule } from "./types.js";

type Ast = Record<string, unknown> & { type?: string };

/** Thrown as soon as the source does not positively show what a mark needs. */
class NotShown extends Error {}

function notShown(): never {
  throw new NotShown();
}

/**
 * Names a file may read without declaring or importing them: built-in JavaScript values that
 * create no client of any service and load no other file. Any other free name, such as require,
 * eval, globalThis or window, leaves an import unmarked.
 */
const KNOWN_GLOBALS: ReadonlySet<string> = new Set([
  "Array",
  "Boolean",
  "Date",
  "Error",
  "Infinity",
  "Intl",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "RegExp",
  "Set",
  "String",
  "undefined",
]);

/**
 * Further names a file may read in code that the client's names do not reach: platform values
 * that make no client when the file loads and load no other file.
 */
const RUNTIME_GLOBALS: ReadonlySet<string> = new Set([
  "AbortController",
  "AbortSignal",
  "Blob",
  "Headers",
  "Promise",
  "Request",
  "Response",
  "Symbol",
  "TextDecoder",
  "TextEncoder",
  "URL",
  "URLSearchParams",
  "clearTimeout",
  "console",
  "document",
  "fetch",
  "navigator",
  "process",
  "setTimeout",
  "window",
]);

/** Static methods of Object that a file may call when it loads, with plain data only. */
const OBJECT_METHODS_AT_LOAD: ReadonlySet<string> = new Set([
  "assign",
  "entries",
  "keys",
  "values",
]);

/** Array methods a file may call on plain data when it loads, with functions checked the same way. */
const ARRAY_METHODS_AT_LOAD: ReadonlySet<string> = new Set(["filter", "map", "reduce"]);

/** The only package whose calls a file may make when it loads: zod builds schemas and makes no client. */
const SCHEMA_PACKAGE = "zod";

const TYPE_KEYS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "superTypeParameters",
  "implements",
]);

const TYPE_ONLY_NODES = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSDeclareFunction",
  "TSIndexSignature",
]);

const TS_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);

function unwrap(node: unknown): Ast | undefined {
  let current = node as Ast | undefined;
  while (current && TS_WRAPPERS.has(current.type ?? "")) {
    current = current.expression as Ast | undefined;
  }
  return current;
}

function nameOf(node: unknown): string | undefined {
  const n = node as Ast | undefined;
  if (n?.type === "Identifier") return n.name as string;
  if (n?.type === "Literal" && typeof n.value === "string") return n.value;
  return undefined;
}

function isTypeOnlyNode(node: Ast): boolean {
  return TYPE_ONLY_NODES.has(node.type ?? "") || node.declare === true;
}

function patternNames(pattern: unknown, names: string[]): void {
  const node = pattern as Ast | undefined;
  if (!node) return;
  switch (node.type) {
    case "Identifier":
      names.push(node.name as string);
      return;
    case "ObjectPattern":
      for (const prop of (node.properties as Ast[]) ?? []) {
        patternNames(prop.type === "RestElement" ? prop.argument : prop.value, names);
      }
      return;
    case "ArrayPattern":
      for (const element of (node.elements as Ast[]) ?? []) patternNames(element, names);
      return;
    case "RestElement":
      patternNames(node.argument, names);
      return;
    case "AssignmentPattern":
      patternNames(node.left, names);
      return;
    case "TSParameterProperty":
      patternNames(node.parameter, names);
      return;
  }
}

/** Names that `var` declares anywhere in a function body, outside nested functions. */
function varNames(node: unknown, names: string[]): void {
  const n = node as Ast | undefined;
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) {
    for (const child of n) varNames(child, names);
    return;
  }
  const type = n.type ?? "";
  if (
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression" ||
    type === "ClassDeclaration" ||
    type === "ClassExpression"
  )
    return;
  if (type === "VariableDeclaration" && n.kind === "var") {
    for (const d of (n.declarations as Ast[]) ?? []) patternNames(d.id, names);
  }
  for (const key of Object.keys(n)) {
    if (key === "type" || TYPE_KEYS.has(key)) continue;
    const value = n[key];
    if (value && typeof value === "object") varNames(value, names);
  }
}

/** Names declared directly in a list of statements with let, const, class or function. */
function lexicalNames(statements: unknown, names: string[]): void {
  for (const statement of (statements as Ast[]) ?? []) {
    const s =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? (statement.declaration as Ast | undefined)
        : statement;
    if (!s || isTypeOnlyNode(s)) continue;
    if (s.type === "VariableDeclaration" && s.kind !== "var") {
      for (const d of (s.declarations as Ast[]) ?? []) patternNames(d.id, names);
    } else if (
      (s.type === "ClassDeclaration" ||
        s.type === "FunctionDeclaration" ||
        s.type === "TSEnumDeclaration" ||
        s.type === "TSModuleDeclaration") &&
      nameOf(s.id)
    ) {
      names.push(nameOf(s.id) as string);
    }
  }
}

class Scope {
  readonly names: Set<string>;
  constructor(
    names: Iterable<string>,
    readonly parent?: Scope,
  ) {
    this.names = new Set(names);
  }
  /** "local" when an inner scope declares the name, "top" for the file's own scope, "free" otherwise. */
  find(name: string): "local" | "top" | "free" {
    let scope: Scope | undefined = this;
    while (scope) {
      if (scope.names.has(name)) return scope.parent ? "local" : "top";
      scope = scope.parent;
    }
    return "free";
  }
}

interface NameReads {
  /** Names of the file's own top-level bindings that the code reads. */
  top: Set<string>;
  /** Names the code reads that nothing in the file declares. */
  free: Set<string>;
}

/**
 * The names a piece of code reads, sorted into the file's own bindings and free names, with every
 * inner scope (function, block, catch, loop, class) taken into account. Throws when the code uses
 * import(), import.meta, new.target or a with statement, because the files those load or the names
 * they read cannot be followed by name.
 */
function collectReads(root: unknown, scope: Scope, reads: NameReads): void {
  const visit = (node: unknown, current: Scope): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, current);
      return;
    }
    const n = node as Ast;
    const type = n.type ?? "";
    if (isTypeOnlyNode(n)) return;
    switch (type) {
      case "ImportExpression":
      case "MetaProperty":
      case "WithStatement":
        notShown();
        break;
      case "Identifier": {
        const name = n.name as string;
        const found = current.find(name);
        if (found === "top") reads.top.add(name);
        else if (found === "free") reads.free.add(name);
        return;
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "TSNonNullExpression":
      case "TSInstantiationExpression":
        visit(n.expression, current);
        return;
      case "MemberExpression":
        visit(n.object, current);
        if (n.computed === true) visit(n.property, current);
        return;
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
      case "AccessorProperty":
      case "TSAbstractPropertyDefinition":
      case "TSAbstractMethodDefinition":
      case "TSAbstractAccessorProperty":
        if (n.computed === true) visit(n.key, current);
        visit(n.decorators, current);
        visit(n.value, current);
        return;
      case "LabeledStatement":
        visit(n.body, current);
        return;
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "VariableDeclarator":
        visitPattern(n.id, current);
        visit(n.init, current);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const names: string[] = [];
        if (type === "FunctionExpression" && nameOf(n.id)) names.push(nameOf(n.id) as string);
        if (type !== "ArrowFunctionExpression") names.push("arguments");
        for (const param of (n.params as Ast[]) ?? []) patternNames(param, names);
        const body = n.body as Ast | undefined;
        if (body?.type === "BlockStatement") {
          varNames(body.body, names);
          lexicalNames(body.body, names);
        }
        const inner = new Scope(names, current);
        for (const param of (n.params as Ast[]) ?? []) visitPattern(param, inner);
        if (body?.type === "BlockStatement") visit(body.body, inner);
        else visit(body, inner);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        visit(n.decorators, current);
        visit(n.superClass, current);
        const inner =
          type === "ClassExpression" && nameOf(n.id)
            ? new Scope([nameOf(n.id) as string], current)
            : current;
        visit(n.body, inner);
        return;
      }
      case "BlockStatement":
      case "StaticBlock": {
        const names: string[] = [];
        lexicalNames(n.body, names);
        visit(n.body, new Scope(names, current));
        return;
      }
      case "SwitchStatement": {
        visit(n.discriminant, current);
        const names: string[] = [];
        for (const c of (n.cases as Ast[]) ?? []) lexicalNames(c.consequent, names);
        const inner = new Scope(names, current);
        for (const c of (n.cases as Ast[]) ?? []) {
          visit(c.test, inner);
          visit(c.consequent, inner);
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const names: string[] = [];
        const head = (type === "ForStatement" ? n.init : n.left) as Ast | undefined;
        if (head?.type === "VariableDeclaration" && head.kind !== "var") {
          for (const d of (head.declarations as Ast[]) ?? []) patternNames(d.id, names);
        }
        const inner = new Scope(names, current);
        for (const key of ["init", "test", "update", "left", "right", "body"]) visit(n[key], inner);
        return;
      }
      case "CatchClause": {
        const names: string[] = [];
        patternNames(n.param, names);
        const inner = new Scope(names, current);
        visitPattern(n.param, inner);
        visit(n.body, inner);
        return;
      }
      case "JSXIdentifier": {
        const name = n.name as string;
        if (/^[A-Z]/.test(name)) {
          const found = current.find(name);
          if (found === "top") reads.top.add(name);
          else if (found === "free") reads.free.add(name);
        }
        return;
      }
      case "JSXMemberExpression":
        visit(n.object, current);
        return;
      case "JSXAttribute":
        visit(n.value, current);
        return;
      case "JSXClosingElement":
      case "JSXNamespacedName":
        return;
    }
    for (const key of Object.keys(n)) {
      if (key === "type" || key === "start" || key === "end" || key === "range" || key === "loc")
        continue;
      if (TYPE_KEYS.has(key)) continue;
      visit(n[key], current);
    }
  };
  /** Reads inside a binding pattern: default values and computed keys. */
  const visitPattern = (pattern: unknown, current: Scope): void => {
    const node = pattern as Ast | undefined;
    if (!node) return;
    switch (node.type) {
      case "ObjectPattern":
        for (const prop of (node.properties as Ast[]) ?? []) {
          if (prop.type === "RestElement") visitPattern(prop.argument, current);
          else {
            if (prop.computed === true) visit(prop.key, current);
            visitPattern(prop.value, current);
          }
        }
        return;
      case "ArrayPattern":
        for (const element of (node.elements as Ast[]) ?? []) visitPattern(element, current);
        return;
      case "RestElement":
        visitPattern(node.argument, current);
        return;
      case "AssignmentPattern":
        visitPattern(node.left, current);
        visit(node.right, current);
        return;
      case "TSParameterProperty":
        visit(node.decorators, current);
        visitPattern(node.parameter, current);
        return;
      default:
        visit((node as Ast).decorators, current);
    }
  };
  visit(root, scope);
}

/** One top-level binding: a declaration of the file, or a name it imports. */
type TopBinding =
  | { kind: "declared"; units: Ast[] }
  | { kind: "import"; specifier: string; imported: string; typeOnly: boolean };

/** What an exported name stands for: a top-level binding, or a name passed on from another file. */
type ExportEntry = { local: string } | { specifier: string; imported: string };

interface ModuleRef {
  specifier: string;
  resolved: ResolvedImport;
}

interface ReadFile {
  filePath: string;
  body: Ast[];
  top: Map<string, TopBinding>;
  exports: Map<string, ExportEntry>;
  stars: string[];
  /** Every module the file loads when it loads: imports, re-exports and side-effect imports. */
  loads: ModuleRef[];
  /** Names each top-level unit reads, by unit. */
  unitReads: Map<Ast, NameReads>;
  /** Free names anywhere in the file. */
  free: Set<string>;
}

/** What the analyzer knows that the proof needs. */
export interface PossibleLeakInputs {
  modules: ReadonlyMap<string, ParsedModule>;
  moduleResolver: ModuleResolver;
  readSource(relPath: string): Promise<string | undefined>;
  packageJsonFiles: readonly string[];
}

const JAVASCRIPT_FILE_RE = /\.[cm]?js$/i;

function parse(filePath: string, sourceText: string): Ast[] | undefined {
  const parsed = parseSync(filePath, sourceText, {
    sourceType: "module",
    ...(JAVASCRIPT_FILE_RE.test(filePath) ? { lang: "jsx" as const } : {}),
  });
  if (parsed.errors.length > 0) return undefined;
  return parsed.program.body as unknown as Ast[];
}

type Kind = "data" | "schema" | "values" | "schemaLibrary" | "objectMethods" | "inert";

function joinKinds(kinds: Kind[]): Kind {
  if (kinds.every((k) => k === "data")) return "data";
  if (kinds.every((k) => k === "data" || k === "schema" || k === "values")) return "values";
  return "inert";
}

/**
 * Proves, from the source alone, the two things a possible leak needs. Every check is an
 * allow-list: anything it does not recognise throws NotShown, so the import stays a plain leak.
 */
class LeakProof {
  private readonly files = new Map<string, ReadFile | null>();
  private readonly packageJsons = new Map<string, Record<string, unknown> | null>();
  private configStrings: Set<string> | undefined;
  private configPatterns: RegExp[] = [];
  private readonly kinds = new Map<string, Map<string, Kind>>();
  private readonly checking = new Set<string>();
  private readonly failed = new Set<string>();

  constructor(private readonly inputs: PossibleLeakInputs) {}

  async load(filePath: string): Promise<ReadFile | null> {
    if (this.files.has(filePath)) return this.files.get(filePath) ?? null;
    const mod = this.inputs.modules.get(filePath);
    const sourceText =
      mod && mod.parseErrors === undefined ? await this.inputs.readSource(filePath) : undefined;
    const body = sourceText === undefined ? undefined : parse(filePath, sourceText);
    let file: ReadFile | null = null;
    if (body) {
      try {
        file = this.describe(filePath, body);
      } catch (err) {
        if (!(err instanceof NotShown)) throw err;
      }
    }
    this.files.set(filePath, file);
    return file;
  }

  private describe(filePath: string, body: Ast[]): ReadFile {
    const top = new Map<string, TopBinding>();
    const exports = new Map<string, ExportEntry>();
    const stars: string[] = [];
    const loads: ModuleRef[] = [];
    const units: Array<[Ast, Ast]> = [];
    const declare = (name: string, unit: Ast) => {
      const existing = top.get(name);
      if (existing?.kind === "import") notShown();
      if (existing?.kind === "declared") existing.units.push(unit);
      else top.set(name, { kind: "declared", units: [unit] });
    };
    const addLoad = (specifier: string) => {
      loads.push({ specifier, resolved: this.inputs.moduleResolver.resolve(filePath, specifier) });
    };
    const declareStatement = (s: Ast): string[] => {
      if (isTypeOnlyNode(s)) return [];
      switch (s.type) {
        case "FunctionDeclaration":
        case "ClassDeclaration":
        case "TSEnumDeclaration":
        case "TSModuleDeclaration": {
          const name = nameOf(s.id);
          if (name) declare(name, s);
          units.push([s, s]);
          return name ? [name] : [];
        }
        case "VariableDeclaration": {
          const names: string[] = [];
          for (const d of (s.declarations as Ast[]) ?? []) {
            const bound: string[] = [];
            patternNames(d.id, bound);
            for (const name of bound) declare(name, d);
            units.push([d, s]);
            names.push(...bound);
          }
          return names;
        }
        default:
          units.push([s, s]);
          return [];
      }
    };
    for (const s of body) {
      switch (s.type) {
        case "ImportDeclaration": {
          const specifier = (s.source as Ast).value as string;
          const typeOnly = s.importKind === "type";
          if (!typeOnly) addLoad(specifier);
          for (const spec of (s.specifiers as Ast[]) ?? []) {
            const local = nameOf(spec.local) as string;
            if (top.has(local)) notShown();
            top.set(local, {
              kind: "import",
              specifier,
              imported:
                spec.type === "ImportNamespaceSpecifier"
                  ? "*"
                  : spec.type === "ImportDefaultSpecifier"
                    ? "default"
                    : (nameOf(spec.imported) as string),
              typeOnly: typeOnly || spec.importKind === "type",
            });
          }
          if (((s.specifiers as Ast[]) ?? []).length === 0) units.push([s, s]);
          continue;
        }
        case "ExportAllDeclaration": {
          if (s.exportKind === "type") continue;
          const specifier = (s.source as Ast).value as string;
          addLoad(specifier);
          const alias = nameOf(s.exported);
          if (alias) exports.set(alias, { specifier, imported: "*" });
          else stars.push(specifier);
          continue;
        }
        case "ExportNamedDeclaration": {
          if (s.exportKind === "type") continue;
          const source = (s.source as Ast | null)?.value as string | undefined;
          if (source !== undefined) addLoad(source);
          if (s.declaration) {
            for (const name of declareStatement(s.declaration as Ast)) {
              exports.set(name, { local: name });
            }
          }
          for (const spec of (s.specifiers as Ast[]) ?? []) {
            if (spec.exportKind === "type") continue;
            const exported = nameOf(spec.exported) as string;
            const local = nameOf(spec.local) as string;
            exports.set(
              exported,
              source !== undefined ? { specifier: source, imported: local } : { local },
            );
          }
          continue;
        }
        case "ExportDefaultDeclaration": {
          const d = s.declaration as Ast;
          if (isTypeOnlyNode(d)) continue;
          if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && nameOf(d.id)) {
            declareStatement(d);
            exports.set("default", { local: nameOf(d.id) as string });
          } else {
            declare("*default*", s);
            units.push([s, s]);
            exports.set("default", { local: "*default*" });
          }
          continue;
        }
        default:
          declareStatement(s);
      }
    }
    const scope = new Scope(top.keys());
    const unitReads = new Map<Ast, NameReads>();
    const free = new Set<string>();
    for (const [unit] of units) {
      const reads: NameReads = { top: new Set(), free: new Set() };
      collectReads(
        unit.type === "ExportDefaultDeclaration" ? unit.declaration : unit,
        scope,
        reads,
      );
      unitReads.set(unit, reads);
      for (const name of reads.free) free.add(name);
    }
    return { filePath, body, top, exports, stars, loads, unitReads, free };
  }

  // ---------------------------------------------------------------- which file a name comes from

  /** A file this proof read; any other path, or none, cannot be followed. */
  private file(filePath: string | undefined): ReadFile {
    const file = filePath === undefined ? undefined : this.files.get(filePath);
    if (!file) notShown();
    return file;
  }

  /** The local file a module name of the file leads to, or undefined for a package or no file. */
  private targetOf(file: ReadFile, specifier: string): string | undefined {
    const resolved = file.loads.find((r) => r.specifier === specifier)?.resolved;
    return resolved?.kind === "internal" ? resolved.filePath : undefined;
  }

  /** The file and top-level name that an exported name of the file stands for. */
  follow(
    filePath: string | undefined,
    name: string,
    seen = new Set<string>(),
  ): { file: ReadFile; local: string } {
    const key = `${filePath ?? ""}\0${name}`;
    if (seen.has(key)) notShown();
    seen.add(key);
    const file = this.file(filePath);
    const entry = file.exports.get(name);
    if (entry && "local" in entry) return { file, local: entry.local };
    if (entry) return this.follow(this.targetOf(file, entry.specifier), entry.imported, seen);
    if (name === "default") notShown();
    const providers = file.stars
      .map((specifier) => this.targetOf(file, specifier))
      .filter((target) => this.provides(target, name, new Set()));
    if (providers.length !== 1) notShown();
    return this.follow(providers[0], name, seen);
  }

  private provides(filePath: string | undefined, name: string, seen: Set<string>): boolean {
    const file = this.file(filePath);
    if (seen.has(file.filePath)) return false;
    seen.add(file.filePath);
    if (file.exports.has(name)) return true;
    return file.stars.some((specifier) =>
      this.provides(this.targetOf(file, specifier), name, seen),
    );
  }

  /**
   * Follows every name reached from the given exports through the files the analyzer read, and
   * throws when any of them reaches a name imported from a package, a whole-module namespace, or
   * a free name that is not a known built-in.
   */
  reach(start: Array<{ file: ReadFile; local: string }>): void {
    const queue = [...start];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const item = queue.pop();
      if (!item) continue;
      const { file, local } = item;
      const key = `${file.filePath}\0${local}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const binding = file.top.get(local);
      if (!binding) notShown();
      if (binding.kind === "import") {
        if (binding.typeOnly) continue;
        queue.push(this.follow(this.targetOf(file, binding.specifier), binding.imported));
        continue;
      }
      for (const unit of binding.units) {
        const reads = file.unitReads.get(unit) as NameReads;
        for (const name of reads.free) if (!KNOWN_GLOBALS.has(name)) notShown();
        for (const name of reads.top) queue.push({ file, local: name });
      }
    }
  }

  // ---------------------------------------------------------------- what loads with the import

  /** Reads every local file that loads with the entry files, checking each module name it uses. */
  async loadAll(entries: string[], clientFile: string): Promise<ReadFile[]> {
    const loaded = new Map<string, ReadFile>();
    const queue = [...entries];
    while (queue.length > 0) {
      const filePath = queue.pop() as string;
      if (loaded.has(filePath)) continue;
      const file = await this.load(filePath);
      if (!file) notShown();
      loaded.set(filePath, file);
      for (const ref of file.loads) {
        await this.checkModuleName(filePath, ref, clientFile);
        if (ref.resolved.kind === "internal") queue.push(ref.resolved.filePath);
      }
    }
    return [...loaded.values()];
  }

  private async packageJson(relPath: string): Promise<Record<string, unknown> | null> {
    if (this.packageJsons.has(relPath)) return this.packageJsons.get(relPath) ?? null;
    let parsed: Record<string, unknown> | null = null;
    if (this.inputs.packageJsonFiles.includes(relPath)) {
      const text = await this.inputs.readSource(relPath);
      try {
        const value: unknown = text === undefined ? null : JSON.parse(text);
        parsed = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
    }
    this.packageJsons.set(relPath, parsed);
    return parsed;
  }

  private async loadConfigNames(): Promise<void> {
    if (this.configStrings) return;
    this.configStrings = new Set();
    for (const [filePath, mod] of this.inputs.modules) {
      if (!mod.hasNextConfig) continue;
      const sourceText = await this.inputs.readSource(filePath);
      const body = sourceText === undefined ? undefined : parse(filePath, sourceText);
      if (!body) {
        this.configPatterns.push(/(?:)/);
        continue;
      }
      const stack: unknown[] = [body];
      while (stack.length > 0) {
        const node = stack.pop() as Ast | Ast[] | undefined;
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node)) {
          stack.push(...node);
          continue;
        }
        if (node.type === "Literal") {
          if (typeof node.value === "string") this.configStrings.add(node.value);
          const regex = node.regex as { pattern: string; flags: string } | undefined;
          if (regex) {
            try {
              this.configPatterns.push(new RegExp(regex.pattern, regex.flags.replace(/[gy]/g, "")));
            } catch {
              this.configPatterns.push(/(?:)/);
            }
          }
        } else if (node.type === "TemplateElement") {
          const value = node.value as { cooked?: string | null; raw: string };
          this.configStrings.add(value.cooked ?? value.raw);
        }
        for (const key of Object.keys(node)) {
          const value = node[key];
          if (value && typeof value === "object") stack.push(value);
        }
      }
    }
  }

  /**
   * A module name is followed only when the source shows which file every build loads for it:
   * a relative path to a file the analyzer read; a tsconfig path set by the same tsconfig.json as
   * the client file's; a workspace package whose package.json names that same file; or a package
   * that a package.json above the file depends on. No Next.js config of the repository may name it,
   * so no alias or replacement in a build config applies to it.
   */
  async checkModuleName(fromFile: string, ref: ModuleRef, clientFile: string): Promise<void> {
    const { specifier, resolved } = ref;
    await this.loadConfigNames();
    const packageName = extractPackageName(specifier);
    const named = [
      specifier,
      `${specifier}$`,
      ...(packageName ? [packageName, `${packageName}$`] : []),
    ];
    if (named.some((name) => this.configStrings?.has(name))) notShown();
    if (this.configPatterns.some((pattern) => pattern.test(specifier))) notShown();
    if (resolved.kind === "internal") {
      if (specifier.startsWith("./") || specifier.startsWith("../")) return;
      const packageDir = packageName
        ? this.inputs.moduleResolver.workspacePackageDir(packageName)
        : undefined;
      if (packageName && packageDir !== undefined) {
        const files = await this.packageEntryFiles(packageDir, specifier.slice(packageName.length));
        if (!files.includes(resolved.filePath)) notShown();
        return;
      }
      const resolver = this.inputs.moduleResolver;
      const tsconfig = resolver.nearestTsconfig(fromFile);
      if (tsconfig === undefined || tsconfig !== resolver.nearestTsconfig(clientFile)) notShown();
      return;
    }
    if (resolved.kind !== "external" || resolved.inRepository || !packageName) notShown();
    let dir = path.posix.dirname(fromFile);
    for (;;) {
      const pkg = await this.packageJson(dir === "." ? "package.json" : `${dir}/package.json`);
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ]) {
        const deps = pkg?.[field];
        if (deps && typeof deps === "object" && packageName in deps) return;
      }
      if (dir === ".") notShown();
      dir = path.posix.dirname(dir);
    }
  }

  /** The files that a workspace package name and subpath lead to, from the package's package.json. */
  private async packageEntryFiles(packageDir: string, subpathWithSlash: string): Promise<string[]> {
    const pkg = await this.packageJson(packageDir ? `${packageDir}/package.json` : "package.json");
    if (!pkg) notShown();
    const join = (target: string) => path.posix.join(packageDir, target);
    const subpath = subpathWithSlash.replace(/^\//, "");
    if (pkg.exports !== undefined) {
      const exportsField = pkg.exports;
      const key = subpath ? `./${subpath}` : ".";
      let target: unknown;
      if (typeof exportsField === "string") target = key === "." ? exportsField : undefined;
      else if (exportsField && typeof exportsField === "object") {
        const map = exportsField as Record<string, unknown>;
        if (Object.keys(map).some((k) => !k.startsWith("."))) notShown();
        target = map[key];
        if (target === undefined) {
          for (const [pattern, value] of Object.entries(map)) {
            const star = pattern.indexOf("*");
            if (star < 0 || pattern.indexOf("*", star + 1) >= 0 || typeof value !== "string")
              continue;
            const before = pattern.slice(0, star);
            const after = pattern.slice(star + 1);
            if (
              key.length >= before.length + after.length &&
              key.startsWith(before) &&
              key.endsWith(after)
            ) {
              if (target !== undefined) notShown();
              target = value.replaceAll("*", key.slice(before.length, key.length - after.length));
            }
          }
        }
      }
      if (typeof target !== "string" || !target.startsWith("./")) notShown();
      return [join(target)];
    }
    if (pkg.browser !== undefined) notShown();
    const entry =
      subpath ||
      (typeof pkg.module === "string"
        ? pkg.module
        : typeof pkg.main === "string"
          ? pkg.main
          : "index");
    const base = join(entry);
    const candidates = [
      base,
      ...[".tsx", ".ts", ".jsx", ".js", ".mjs", ".mts", ".cjs", ".cts"].flatMap((ext) => [
        base + ext,
        `${base}/index${ext}`,
      ]),
    ];
    const existing = candidates.filter((candidate) => this.inputs.modules.has(candidate));
    if (existing.length !== 1) notShown();
    return existing;
  }

  /**
   * Checks that the file runs nothing when it loads outside a closed list of forms that create no
   * client: imports; function declarations; an empty class that extends Error; constants holding
   * literals, functions, arrays and objects of those; zod schemas built from such values; and the
   * Object and array methods listed above on plain data. Returns the kind of each top-level name.
   */
  checkLoad(filePath: string): Map<string, Kind> {
    const done = this.kinds.get(filePath);
    if (done) return done;
    if (this.checking.has(filePath) || this.failed.has(filePath)) notShown();
    this.checking.add(filePath);
    try {
      const kinds = this.checkLoadOnce(filePath);
      this.kinds.set(filePath, kinds);
      return kinds;
    } catch (err) {
      this.failed.add(filePath);
      throw err;
    } finally {
      this.checking.delete(filePath);
    }
  }

  private checkLoadOnce(filePath: string): Map<string, Kind> {
    const file = this.file(filePath);
    const kinds = new Map<string, Kind>();
    for (const name of file.free)
      if (!KNOWN_GLOBALS.has(name) && !RUNTIME_GLOBALS.has(name)) notShown();
    for (const [name, binding] of file.top) {
      if (
        binding.kind === "declared" &&
        binding.units.every((u) => u.type === "FunctionDeclaration")
      )
        kinds.set(name, "inert");
    }
    /** What an imported name holds when the file runs: a local file's value, the zod library, or a package value. */
    const importedKind = (binding: Extract<TopBinding, { kind: "import" }>): Kind => {
      const target = this.targetOf(file, binding.specifier);
      if (target === undefined) {
        const zod =
          binding.specifier === SCHEMA_PACKAGE &&
          (binding.imported === "*" || binding.imported === "z");
        return zod ? "schemaLibrary" : "inert";
      }
      if (binding.imported === "*") return "inert";
      const { file: origin, local } = this.follow(target, binding.imported);
      const kind = this.checkLoad(origin.filePath).get(local);
      if (kind === undefined) notShown();
      return kind;
    };
    const lookup = (name: string): Kind => {
      const binding = file.top.get(name);
      if (binding?.kind === "import" && !binding.typeOnly) return importedKind(binding);
      if (binding) {
        const kind = kinds.get(name);
        if (kind === undefined) notShown();
        return kind;
      }
      if (name === "undefined" || name === "NaN" || name === "Infinity") return "data";
      if (name === "Object") return "objectMethods";
      notShown();
    };
    const evaluator = new LoadEvaluator(lookup);
    for (const s of file.body) {
      const statement =
        s.type === "ExportNamedDeclaration" && s.declaration ? (s.declaration as Ast) : s;
      switch (statement.type) {
        case "ImportDeclaration":
          if (
            ((statement.specifiers as Ast[]) ?? []).length === 0 &&
            statement.importKind !== "type"
          )
            notShown();
          continue;
        case "ExportNamedDeclaration":
        case "ExportAllDeclaration":
        case "EmptyStatement":
          continue;
        case "FunctionDeclaration":
          continue;
        case "ClassDeclaration":
          if (isTypeOnlyNode(statement)) continue;
          checkErrorClass(statement);
          kinds.set(nameOf(statement.id) as string, "inert");
          continue;
        case "VariableDeclaration":
          if (isTypeOnlyNode(statement)) continue;
          for (const d of (statement.declarations as Ast[]) ?? []) {
            const id = d.id as Ast;
            if (id.type !== "Identifier") notShown();
            kinds.set(id.name as string, d.init ? evaluator.kind(d.init, undefined) : "data");
          }
          continue;
        case "ExportDefaultDeclaration": {
          const d = statement.declaration as Ast;
          if (isTypeOnlyNode(d) || d.type === "FunctionDeclaration") continue;
          if (d.type === "ClassDeclaration") {
            checkErrorClass(d);
            kinds.set(nameOf(d.id) ?? "*default*", "inert");
            continue;
          }
          kinds.set("*default*", evaluator.kind(d, undefined));
          continue;
        }
        default:
          if (isTypeOnlyNode(statement)) continue;
          notShown();
      }
    }
    return kinds;
  }
}

/** Only `class Name extends Error {}` with an empty body: defining it runs no code of the file. */
function checkErrorClass(node: Ast): void {
  if (((node.decorators as unknown[]) ?? []).length > 0) notShown();
  if (((node.body as Ast).body as unknown[]).length > 0) notShown();
  const superClass = node.superClass as Ast | null;
  if (superClass && !(superClass.type === "Identifier" && superClass.name === "Error")) notShown();
}

type LocalScope = { names: Map<string, Kind>; parent: LocalScope | undefined } | undefined;

/** Works out what a top-level expression gives when the file loads, or throws when it may run other code. */
class LoadEvaluator {
  constructor(private readonly lookupTop: (name: string) => Kind) {}

  private lookup(name: string, scope: LocalScope): Kind {
    for (let s = scope; s; s = s.parent) {
      const kind = s.names.get(name);
      if (kind !== undefined) return kind;
    }
    return this.lookupTop(name);
  }

  kind(node: unknown, scope: LocalScope): Kind {
    const n = unwrap(node);
    if (!n) notShown();
    switch (n.type) {
      case "Literal":
        return "data";
      case "TemplateLiteral":
        if (((n.expressions as unknown[]) ?? []).length > 0) notShown();
        return "data";
      case "Identifier":
        return this.lookup(n.name as string, scope);
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return "inert";
      case "ArrayExpression": {
        const kinds: Kind[] = [];
        for (const element of (n.elements as Ast[]) ?? []) {
          if (!element) continue;
          if (element.type === "SpreadElement") {
            if (this.kind(element.argument, scope) !== "data") notShown();
            continue;
          }
          kinds.push(this.kind(element, scope));
        }
        return joinKinds(kinds);
      }
      case "ObjectExpression": {
        const kinds: Kind[] = [];
        for (const prop of (n.properties as Ast[]) ?? []) {
          if (prop.type !== "Property" || prop.kind !== "init") notShown();
          if (prop.computed === true && this.kind(prop.key, scope) !== "data") notShown();
          kinds.push(this.kind(prop.value, scope));
        }
        return joinKinds(kinds);
      }
      case "UnaryExpression":
        if (!["!", "-", "+", "~"].includes(n.operator as string)) notShown();
        if (this.kind(n.argument, scope) !== "data") notShown();
        return "data";
      case "BinaryExpression":
      case "LogicalExpression":
        if (this.kind(n.left, scope) !== "data" || this.kind(n.right, scope) !== "data") notShown();
        return "data";
      case "ConditionalExpression":
        this.kind(n.test, scope);
        return joinKinds([this.kind(n.consequent, scope), this.kind(n.alternate, scope)]);
      case "MemberExpression": {
        const object = this.kind(n.object, scope);
        if (n.computed === true && this.kind(n.property, scope) !== "data") notShown();
        if (object === "data" || object === "values") return object;
        if (object === "schemaLibrary" && n.computed !== true) return "schemaLibrary";
        break;
      }
      case "CallExpression":
        return this.call(n, scope);
    }
    notShown();
  }

  private call(n: Ast, scope: LocalScope): Kind {
    const callee = unwrap(n.callee);
    const args = (n.arguments as Ast[]) ?? [];
    if (callee?.type !== "MemberExpression" || callee.computed === true) notShown();
    const method = nameOf(callee.property) as string;
    const object = this.kind(callee.object, scope);
    if (object === "schemaLibrary" || object === "schema") {
      for (const arg of args) {
        const kind = this.kind(arg, scope);
        if (kind !== "data" && kind !== "schema" && kind !== "values") notShown();
      }
      return "schema";
    }
    if (object === "objectMethods" && OBJECT_METHODS_AT_LOAD.has(method)) {
      for (const arg of args) if (this.kind(arg, scope) !== "data") notShown();
      return "data";
    }
    if (object === "data" && ARRAY_METHODS_AT_LOAD.has(method)) {
      for (const arg of args) {
        const fn = unwrap(arg);
        if (fn?.type === "ArrowFunctionExpression" || fn?.type === "FunctionExpression")
          this.callback(fn, scope);
        else if (this.kind(arg, scope) !== "data") notShown();
      }
      return "data";
    }
    notShown();
  }

  /** A function that runs when the file loads: its parameters hold plain data and it returns plain data. */
  private callback(fn: Ast, parent: LocalScope): void {
    if (fn.async === true || fn.generator === true) notShown();
    const scope: LocalScope = { names: new Map(), parent };
    for (const param of (fn.params as Ast[]) ?? []) this.bind(param, scope);
    const body = fn.body as Ast;
    if (body.type === "BlockStatement") this.statements(body.body as Ast[], scope);
    else if (this.kind(body, scope) !== "data") notShown();
  }

  private bind(pattern: Ast, scope: NonNullable<LocalScope>): void {
    switch (pattern.type) {
      case "Identifier":
        scope.names.set(pattern.name as string, "data");
        return;
      case "ArrayPattern":
        for (const element of (pattern.elements as Ast[]) ?? [])
          if (element) this.bind(element, scope);
        return;
      case "ObjectPattern":
        for (const prop of (pattern.properties as Ast[]) ?? []) {
          if (prop.type === "RestElement") this.bind(prop.argument as Ast, scope);
          else {
            if (prop.computed === true && this.kind(prop.key, scope) !== "data") notShown();
            this.bind(prop.value as Ast, scope);
          }
        }
        return;
      case "RestElement":
        this.bind(pattern.argument as Ast, scope);
        return;
      case "AssignmentPattern":
        if (this.kind(pattern.right, scope) !== "data") notShown();
        this.bind(pattern.left as Ast, scope);
        return;
    }
  }

  private statements(list: Ast[], parent: LocalScope): void {
    const scope: NonNullable<LocalScope> = { names: new Map(), parent };
    for (const s of list) {
      switch (s.type) {
        case "VariableDeclaration":
          if (s.kind === "var") notShown();
          for (const d of (s.declarations as Ast[]) ?? []) {
            if (!d.init || this.kind(d.init, scope) !== "data") notShown();
            this.bind(d.id as Ast, scope);
          }
          continue;
        case "ReturnStatement":
          if (s.argument && this.kind(s.argument, scope) !== "data") notShown();
          continue;
        case "IfStatement":
          this.kind(s.test, scope);
          for (const branch of [s.consequent, s.alternate] as Array<Ast | null>) {
            if (!branch) continue;
            this.statements(
              branch.type === "BlockStatement" ? (branch.body as Ast[]) : [branch],
              scope,
            );
          }
          continue;
        case "ExpressionStatement":
          this.kind(s.expression, scope);
          continue;
        case "BlockStatement":
          this.statements(s.body as Ast[], scope);
          continue;
      }
      notShown();
    }
  }
}

// ------------------------------------------------------------------ the import from the client

interface ClientImport {
  specifier: string;
  entry: string;
  names: string[];
}

/**
 * The import statements of the client file whose files load the target, with the names each takes.
 * Throws when the client takes the target through import(), require(), a namespace or a re-export.
 */
async function clientImportsOf(
  proof: LeakProof,
  inputs: PossibleLeakInputs,
  clientFile: string,
  target: string,
): Promise<ClientImport[]> {
  const clientMod = inputs.modules.get(clientFile);
  const text = clientMod ? await inputs.readSource(clientFile) : undefined;
  const body = text === undefined ? undefined : parse(clientFile, text);
  if (!clientMod || !body) notShown();
  const loadsTarget = (entry: string): boolean => {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (file === target) return true;
      if (seen.has(file)) continue;
      seen.add(file);
      const mod = inputs.modules.get(file);
      if (!mod) continue;
      const specifiers = [
        ...mod.imports.filter((imp) => !imp.isTypeOnly).map((imp) => imp.specifier),
        ...mod.reExports.filter((re) => !re.isType).map((re) => re.specifier),
        ...mod.starExports.filter((star) => !star.isType).map((star) => star.specifier),
        ...mod.dynamicImports.map((dyn) => dyn.specifier),
      ];
      for (const specifier of specifiers) {
        const resolved = inputs.moduleResolver.resolve(file, specifier);
        if (resolved.kind === "internal") queue.push(resolved.filePath);
      }
    }
    return false;
  };
  const takesTarget = (specifier: unknown): boolean => {
    if (typeof specifier !== "string") return true;
    const resolved = inputs.moduleResolver.resolve(clientFile, specifier);
    return resolved.kind === "internal" && loadsTarget(resolved.filePath);
  };
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const node = stack.pop() as Ast | Ast[] | undefined;
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    if (node.type === "ImportExpression" && takesTarget(unwrap(node.source)?.value)) notShown();
    if (node.type === "CallExpression" && unwrap(node.callee)?.type === "Identifier") {
      const callee = unwrap(node.callee) as Ast;
      const [arg] = (node.arguments as Ast[]) ?? [];
      if (callee.name === "require" && takesTarget(unwrap(arg)?.value)) notShown();
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === "object") stack.push(value);
    }
  }
  const imports: ClientImport[] = [];
  for (const s of body) {
    const reExport =
      (s.type === "ExportNamedDeclaration" && s.source) || s.type === "ExportAllDeclaration";
    if (s.type !== "ImportDeclaration" && !reExport) continue;
    if (s.importKind === "type" || s.exportKind === "type") continue;
    const specifier = (s.source as Ast).value as string;
    if (!takesTarget(specifier)) continue;
    if (reExport) notShown();
    const entry = (inputs.moduleResolver.resolve(clientFile, specifier) as { filePath: string })
      .filePath;
    const parsed = clientMod.imports.filter((imp) => imp.specifier === specifier);
    const names: string[] = [];
    for (const spec of (s.specifiers as Ast[]) ?? []) {
      if (spec.importKind === "type") continue;
      const local = nameOf(spec.local) as string;
      if (spec.type === "ImportNamespaceSpecifier") {
        if (parsed.some((imp) => imp.namespaceLocalName === local && imp.namespaceUsedOnlyAsType))
          continue;
      } else {
        const binding = parsed.flatMap((imp) => imp.bindings).find((b) => b.localName === local);
        if (binding?.isType || binding?.usedOnlyAsType) continue;
        if (spec.type === "ImportDefaultSpecifier") {
          names.push("default");
          continue;
        }
        if (spec.type === "ImportSpecifier") {
          names.push(nameOf(spec.imported) as string);
          continue;
        }
      }
      notShown();
    }
    imports.push({ specifier, entry, names });
  }
  return imports;
}

/**
 * True when the source shows both halves of a possible leak for the client's import of the target:
 * every name the client imports is followed through files the analyzer read and none reaches code
 * from outside the repository, and every file that loads with the import runs only forms that create no client.
 */
export async function namesReachNoServerCall(
  inputs: PossibleLeakInputs,
  clientFile: string,
  targetFile: string,
  proof = new LeakProof(inputs),
): Promise<boolean> {
  try {
    const imports = await clientImportsOf(proof, inputs, clientFile, targetFile);
    for (const imp of imports) {
      await proof.checkModuleName(
        clientFile,
        {
          specifier: imp.specifier,
          resolved: inputs.moduleResolver.resolve(clientFile, imp.specifier),
        },
        clientFile,
      );
    }
    const loaded = await proof.loadAll(
      imports.map((imp) => imp.entry),
      clientFile,
    );
    if (!loaded.some((file) => file.filePath === targetFile)) return false;
    for (const file of loaded) proof.checkLoad(file.filePath);
    proof.reach(imports.flatMap((imp) => imp.names.map((name) => proof.follow(imp.entry, name))));
    return true;
  } catch (err) {
    if (err instanceof NotShown) return false;
    throw err;
  }
}

// ------------------------------------------------------------------ build loader rules

function memberPath(node: Ast | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name as string;
  if (node.type !== "MemberExpression" || node.computed === true) return undefined;
  const object = memberPath(unwrap(node.object));
  const property = node.property as Ast;
  return object && property.type === "Identifier"
    ? `${object}.${property.name as string}`
    : undefined;
}

function isImportMetaProperty(node: Ast | undefined, property: string): boolean {
  if (node?.type !== "MemberExpression" || node.computed === true) return false;
  const object = node.object as Ast;
  return (
    object.type === "MetaProperty" &&
    (object.meta as Ast).name === "import" &&
    (node.property as Ast).name === property
  );
}

/** `fileURLToPath(import.meta.url)`, called by name or as a member such as `url.fileURLToPath`. */
function isOwnPathFromUrl(node: Ast | undefined): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  const name =
    callee?.type === "Identifier"
      ? callee.name
      : callee?.type === "MemberExpression" && callee.computed !== true
        ? (callee.property as Ast).name
        : undefined;
  const [arg] = (node.arguments as Ast[]) ?? [];
  return name === "fileURLToPath" && isImportMetaProperty(unwrap(arg), "url");
}

/**
 * True when the file adds a webpack module rule whose test is the file's own path and which names
 * a loader: `<config>.module.rules.push({ test: __filename, use: [...] })`, with `__filename`
 * either Node's own or `fileURLToPath(import.meta.url)`, or `import.meta.filename`.
 */
export function addsLoaderForItself(body: readonly unknown[]): boolean {
  let ownPathName: "global" | "local" | "other" = "global";
  for (const statement of body as Ast[]) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? (statement.declaration as Ast | undefined)
        : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of (declaration.declarations as Ast[]) ?? []) {
      if ((declarator.id as Ast).name !== "__filename") continue;
      ownPathName = isOwnPathFromUrl(unwrap(declarator.init)) ? "local" : "other";
    }
  }
  const isOwnPath = (value: Ast | undefined): boolean => {
    if (value?.type === "Identifier" && value.name === "__filename") return ownPathName !== "other";
    return isImportMetaProperty(value, "filename");
  };
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const node = current as Ast;
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      const path = callee?.type === "MemberExpression" ? memberPath(callee) : undefined;
      if (path && /\.module\.rules\.(?:push|unshift)$/.test(path)) {
        for (const arg of (node.arguments as Ast[]) ?? []) {
          const rule = unwrap(arg);
          if (rule?.type !== "ObjectExpression") continue;
          const props = new Map<string, Ast>();
          for (const prop of (rule.properties as Ast[]) ?? []) {
            const key = nameOf(prop.key);
            if (prop.type === "Property" && prop.computed !== true && key)
              props.set(key, prop.value as Ast);
          }
          if (isOwnPath(unwrap(props.get("test"))) && (props.has("use") || props.has("loader")))
            return true;
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = node[key];
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return false;
}

/** Names a file calls directly, such as `withSearch` in `withSearch(config)`. */
function calledNames(body: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const node = current as Ast;
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      if (callee?.type === "Identifier") names.add(callee.name as string);
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = node[key];
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return names;
}

/**
 * Writes the two marks a possible leak needs. A file gets `buildConfigSetsLoader` when a Next.js
 * config calls a function it imports from that file and the file adds a webpack loader rule for
 * itself. An import from a "use client" file that would be a leak gets `namesReachNoServerCall`
 * only when namesReachNoServerCall() shows it; anything else leaves it unmarked, a plain leak.
 */
export async function markPossibleLeaks(
  nodes: GraphNode[],
  edges: GraphEdge[],
  inputs: PossibleLeakInputs,
): Promise<void> {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  for (const [configPath, mod] of inputs.modules) {
    if (!mod.hasNextConfig) continue;
    const configText = await inputs.readSource(configPath);
    const configBody = configText === undefined ? undefined : parse(configPath, configText);
    if (!configBody) continue;
    const called = calledNames(configBody);
    for (const imp of mod.imports) {
      if (!imp.bindings.some((b) => !b.isType && called.has(b.localName))) continue;
      const resolved = inputs.moduleResolver.resolve(configPath, imp.specifier);
      if (resolved.kind !== "internal") continue;
      const text = await inputs.readSource(resolved.filePath);
      const body = text === undefined ? undefined : parse(resolved.filePath, text);
      const node = nodeById.get(`file:${resolved.filePath}`);
      if (body && node && addsLoaderForItself(body)) node.buildConfigSetsLoader = true;
    }
  }

  const graph = { schemaVersion: GRAPH_IR_SCHEMA_VERSION, nodes, edges } as unknown as GraphIR;
  const proof = new LeakProof(inputs);
  const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
  for (const leak of detectClientToServerLeaks(graph)) {
    if (
      leak.edgeKind !== "import" ||
      leak.reason !== "server_module" ||
      leak.targetTables.length > 0
    )
      continue;
    const edge = edgeById.get(`${leak.sourceNodeId}->${leak.targetNodeId}:import`);
    const clientFile = nodeById.get(leak.sourceNodeId)?.filePath;
    const targetFile = nodeById.get(leak.targetNodeId)?.filePath;
    if (!edge || edge.typeOnly || !clientFile || !targetFile) continue;
    if (await namesReachNoServerCall(inputs, clientFile, targetFile, proof))
      edge.namesReachNoServerCall = true;
  }
}
