import type { Directive, HttpMethod } from "@gittopo/graph-ir";
import { type Expression, type Node, type Program, parseSync } from "oxc-parser";
import { DatabaseBindings, memberName } from "./database-bindings.js";
import { takesDrizzleTable } from "./database-client.js";
import { normalizeTableId } from "./prisma-extractor.js";
import type {
  DatabasePath,
  DatabaseRef,
  DrizzleForeignKeyRef,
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

const HTTP_METHODS = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

const prismaRawQueries = new Set([
  "$queryRaw",
  "$executeRaw",
  "$queryRawUnsafe",
  "$executeRawUnsafe",
  "$queryRawTyped",
  "$runCommandRaw",
]);
const drizzleRawQueries = new Set(["execute", "run", "all", "get", "values"]);

export function tableDialect(
  ref: DatabaseRef | undefined,
): ParsedDrizzleTable["dialect"] | undefined {
  const direct = (value: DatabaseRef): DatabasePath | undefined => {
    if ("specifier" in value) return value;
    if (value.kind !== "invoke" && value.kind !== "member") return undefined;
    const base = direct(value.kind === "invoke" ? value.callee : value.object);
    if (!base) return undefined;
    if (value.kind === "member" && base.name === "*" && !base.steps.length)
      return { ...base, name: value.name };
    return {
      ...base,
      steps: [
        ...base.steps,
        value.kind === "member" ? `.${value.name}` : value.construct ? "new" : "call",
      ],
    };
  };
  const path = ref && direct(ref);
  if (!path || path.conditional) return undefined;
  for (const dialect of ["pg", "mysql", "sqlite", "singlestore"] as const) {
    if (path.specifier !== `drizzle-orm/${dialect}-core`) continue;
    if (path.name === `${dialect}Table` && !path.steps.length) return dialect;
    if (path.name === `${dialect}Schema` && path.steps.join("/") === "call/.table") return dialect;
  }
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function unquoteStaticLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return trimmed.slice(1, -1);
  }
  if (first === "`" && last === "`" && !trimmed.includes("${")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function unwrapExpression(expr: Expression): Expression {
  let current: Expression = expr;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
}

interface FetchTarget {
  path: string;
  host?: string;
}

function extractFetchTargetFromArg(arg: Expression): FetchTarget | null {
  const expr = unwrapExpression(arg);
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return normalizeFetchTarget(expr.value);
  }
  if (expr.type === "TemplateLiteral") {
    const parts: string[] = [];
    for (let i = 0; i < expr.quasis.length; i++) {
      const cooked = expr.quasis[i]?.value.cooked ?? "";
      parts.push(cooked);
      if (i < expr.expressions.length) {
        parts.push(":param");
      }
    }
    return normalizeFetchTarget(parts.join(""));
  }
  return null;
}

function cleanFetchPath(raw: string): string | null {
  let candidate = raw;
  const queryIdx = candidate.indexOf("?");
  if (queryIdx !== -1) candidate = candidate.slice(0, queryIdx);
  const hashIdx = candidate.indexOf("#");
  if (hashIdx !== -1) candidate = candidate.slice(0, hashIdx);
  if (!candidate.startsWith("/")) return null;
  return candidate.replace(/\/+$/, "") || "/";
}

/**
 * A root-relative path is a candidate for a route handler in this repository.
 * An absolute address keeps its host. The caller links that path only when the
 * repository names the host as this application's own origin. A path whose
 * host is an expression, or that does not start at the root, is not a candidate.
 */
const FETCH_PARAM = "__gittopo_param__";

function normalizeFetchTarget(rawUrl: string): FetchTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//")) return normalizeFetchTarget(`https:${trimmed}`);
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const schemeEnd = trimmed.indexOf("://") + 3;
    const rest = trimmed.slice(schemeEnd);
    let hostEnd = rest.length;
    for (const mark of ["/", "?", "#"]) {
      const at = rest.indexOf(mark);
      if (at !== -1 && at < hostEnd) hostEnd = at;
    }
    const hostPart = rest.slice(0, hostEnd);
    if (!hostPart || hostPart.includes(":param")) return null;
    try {
      const parsed = new URL(trimmed.replaceAll(":param", FETCH_PARAM));
      const path = cleanFetchPath(parsed.pathname.replaceAll(FETCH_PARAM, ":param"));
      if (!path) return null;
      return { path, host: parsed.host.toLowerCase() };
    } catch {
      return null;
    }
  }
  if (!trimmed.startsWith("/")) return null;
  const path = cleanFetchPath(trimmed);
  return path ? { path } : null;
}

function isLayoutFile(filePath: string): boolean {
  return /(?:^|\/)app\/(?:.*\/)?layout\.(?:t|j)sx?$/i.test(filePath);
}

function isNextConfigFile(filePath: string): boolean {
  return /(?:^|\/)next\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(filePath);
}

interface ConfigScope {
  parent?: ConfigScope;
  start: number;
  end: number;
  bindings: { name: string; init: Expression; start: number }[];
}

function isScopeNode(type: string): boolean {
  return (
    type === "BlockStatement" ||
    type === "StaticBlock" ||
    type === "CatchClause" ||
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression"
  );
}

function collectConfigScopes(program: Program): ConfigScope[] {
  const scopes: ConfigScope[] = [];
  const root: ConfigScope = { start: program.start, end: program.end, bindings: [] };
  scopes.push(root);

  const visit = (node: unknown, scope: ConfigScope): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, scope);
      return;
    }
    const rec = node as { type?: string; start?: number; end?: number };
    if (typeof rec.type !== "string" || rec.start === undefined || rec.end === undefined) return;
    let next = scope;
    if (isScopeNode(rec.type) && rec.type !== "Program") {
      next = { parent: scope, start: rec.start, end: rec.end, bindings: [] };
      scopes.push(next);
    }
    if (rec.type === "VariableDeclarator") {
      const decl = node as {
        id?: { type?: string; name?: string };
        init?: Expression | null;
        start: number;
      };
      if (decl.id?.type === "Identifier" && decl.id.name && decl.init) {
        scope.bindings.push({ name: decl.id.name, init: decl.init, start: decl.start });
      }
    }
    for (const value of Object.values(node as object)) visit(value, next);
  };
  visit(program, root);
  return scopes;
}

function scopeAt(scopes: ConfigScope[], pos: number): ConfigScope {
  let best = scopes[0];
  if (!best) return { start: 0, end: 0, bindings: [] };
  for (const scope of scopes) {
    if (scope.start <= pos && pos <= scope.end && scope.start >= best.start) best = scope;
  }
  return best;
}

function lookupBinding(scope: ConfigScope, name: string, at: number): Expression | null {
  let current: ConfigScope | undefined = scope;
  while (current) {
    let found: Expression | null = null;
    let foundAt = -1;
    for (const binding of current.bindings) {
      if (binding.name === name && binding.start < at && binding.start >= foundAt) {
        found = binding.init;
        foundAt = binding.start;
      }
    }
    if (found) return found;
    current = current.parent;
  }
  return null;
}

function literalConfigString(
  expr: Expression,
  scopes: ConfigScope[],
  seen = new Set<Expression>(),
): string | null {
  if (seen.has(expr)) return null;
  seen.add(expr);
  const node = unwrapExpression(expr);
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
  }
  if (node.type === "Identifier") {
    const init = lookupBinding(scopeAt(scopes, node.start), node.name, node.start);
    return init ? literalConfigString(init, scopes, seen) : null;
  }
  if (
    node.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "URL"
  ) {
    const first = node.arguments[0];
    const second = node.arguments[1];
    const firstLit =
      first && first.type !== "SpreadElement" ? literalConfigString(first, scopes, seen) : null;
    const secondLit =
      second && second.type !== "SpreadElement" ? literalConfigString(second, scopes, seen) : null;
    if (firstLit && /^https?:\/\//i.test(firstLit)) return firstLit;
    if (firstLit && secondLit && /^https?:\/\//i.test(secondLit)) {
      try {
        return new URL(firstLit, secondLit).href;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function propertyName(prop: { key: Node; computed: boolean }): string | null {
  if (prop.computed) return null;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
  return null;
}

function objectFromValue(
  expr: Expression,
  scopes: ConfigScope[],
  seen = new Set<Expression>(),
): Expression[] {
  if (seen.has(expr)) return [];
  seen.add(expr);
  const node = unwrapExpression(expr);
  if (node.type === "ObjectExpression") return [node];
  if (node.type === "Identifier") {
    const init = lookupBinding(scopeAt(scopes, node.start), node.name, node.start);
    return init ? objectFromValue(init, scopes, seen) : [];
  }
  if (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement") {
    return objectFromValue(node.body, scopes, seen);
  }
  const body =
    node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression"
      ? node.body
      : null;
  if (!body || body.type !== "BlockStatement") return [];
  return directReturnObjects(body, scopes, seen);
}

function directReturnObjects(
  body: { body: unknown[] },
  scopes: ConfigScope[],
  seen: Set<Expression>,
): Expression[] {
  const returns: Expression[] = [];
  const stack: unknown[] = [...body.body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const rec = current as { type?: string; argument?: Expression | null };
    if (
      rec.type === "FunctionDeclaration" ||
      rec.type === "FunctionExpression" ||
      rec.type === "ArrowFunctionExpression"
    ) {
      continue;
    }
    if (rec.type === "ReturnStatement" && rec.argument) {
      returns.push(...objectFromValue(rec.argument, scopes, seen));
      continue;
    }
    for (const value of Object.values(current as object)) {
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return returns;
}

function extractAppConfig(
  program: Program,
  filePath: string,
): { hosts: string[]; basePath?: string } {
  const scopes = collectConfigScopes(program);
  const hosts = new Set<string>();
  const prefixes = new Set<string>();
  const wantHosts = isLayoutFile(filePath);
  const wantBase = isNextConfigFile(filePath);

  const readObject = (expr: Expression) => {
    if (expr.type !== "ObjectExpression") return;
    for (const prop of expr.properties) {
      if (prop.type !== "Property" || prop.kind === "get" || prop.kind === "set" || !prop.value) {
        continue;
      }
      const key = propertyName(prop);
      const raw = literalConfigString(prop.value, scopes);
      if (key === "metadataBase" && wantHosts) {
        const host = raw ? httpHost(raw) : null;
        if (host) hosts.add(host);
      }
      if (key === "basePath" && wantBase) {
        const prefix = raw ? normalizeConfiguredBasePath(raw) : undefined;
        if (prefix) prefixes.add(prefix);
      }
    }
  };

  const readValue = (expr: Expression) => {
    for (const object of objectFromValue(expr, scopes)) readObject(object);
  };

  for (const stmt of program.body) {
    if (wantBase && stmt.type === "ExportDefaultDeclaration") {
      const declaration = stmt.declaration;
      if (declaration.type === "FunctionDeclaration" && declaration.body) {
        for (const object of directReturnObjects(declaration.body, scopes, new Set())) {
          readObject(object);
        }
      } else if (
        declaration.type !== "FunctionDeclaration" &&
        declaration.type !== "ClassDeclaration" &&
        !declaration.type.startsWith("TS")
      ) {
        readValue(declaration as Expression);
      }
    }
    if (wantHosts && stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      const declaration = stmt.declaration;
      if (declaration.type === "VariableDeclaration") {
        for (const decl of declaration.declarations) {
          if (decl.id.type === "Identifier" && decl.id.name === "metadata" && decl.init) {
            readValue(decl.init);
          }
        }
      }
      if (
        declaration.type === "FunctionDeclaration" &&
        declaration.id?.name === "generateMetadata" &&
        declaration.body
      ) {
        for (const object of directReturnObjects(declaration.body, scopes, new Set())) {
          readObject(object);
        }
      }
    }
    if (
      wantBase &&
      stmt.type === "ExpressionStatement" &&
      stmt.expression.type === "AssignmentExpression"
    ) {
      const left = stmt.expression.left;
      if (
        left.type === "MemberExpression" &&
        !left.computed &&
        left.object.type === "Identifier" &&
        left.object.name === "module" &&
        left.property.type === "Identifier" &&
        left.property.name === "exports"
      ) {
        readValue(stmt.expression.right);
      }
    }
  }

  const basePath = prefixes.size === 1 ? [...prefixes][0] : undefined;
  return { hosts: [...hosts].sort(), ...(basePath ? { basePath } : {}) };
}

function httpHost(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeConfiguredBasePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("://")) return undefined;
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || undefined;
}

function extractStringLiteral(node: Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

function extractReferencesFromExpression(
  expr: Expression,
  columnName: string,
  lineStarts: number[],
  refs: DrizzleForeignKeyRef[],
): void {
  const current = unwrapExpression(expr);
  if (current.type !== "CallExpression") {
    return;
  }

  if (
    current.callee.type === "MemberExpression" &&
    !current.callee.computed &&
    current.callee.property.type === "Identifier"
  ) {
    if (current.callee.property.name === "references") {
      const firstArg = current.arguments[0];
      if (firstArg && firstArg.type !== "SpreadElement") {
        const refTarget = extractDrizzleArrowTarget(firstArg);
        if (refTarget) {
          refs.push({
            columnName,
            targetVarName: refTarget.varName,
            ...(refTarget.colName ? { targetColumn: refTarget.colName } : {}),
            line: offsetToLine(lineStarts, current.start),
          });
        }
      }
    }
    extractReferencesFromExpression(current.callee.object, columnName, lineStarts, refs);
  }
}

function extractDrizzleArrowTarget(expr: Expression): { varName: string; colName?: string } | null {
  const unwrapped = unwrapExpression(expr);
  let bodyExpr: Expression | null = null;

  if (unwrapped.type === "ArrowFunctionExpression") {
    if (unwrapped.body.type === "BlockStatement") {
      for (const stmt of unwrapped.body.body) {
        if (stmt.type === "ReturnStatement" && stmt.argument) {
          bodyExpr = stmt.argument;
          break;
        }
      }
    } else {
      bodyExpr = unwrapped.body;
    }
  } else if (unwrapped.type === "FunctionExpression" && unwrapped.body) {
    for (const stmt of unwrapped.body.body) {
      if (stmt.type === "ReturnStatement" && stmt.argument) {
        bodyExpr = stmt.argument;
        break;
      }
    }
  }

  if (!bodyExpr) return null;
  const target = unwrapExpression(bodyExpr);
  if (
    target.type === "MemberExpression" &&
    !target.computed &&
    target.object.type === "Identifier" &&
    target.property.type === "Identifier"
  ) {
    return { varName: target.object.name, colName: target.property.name };
  }
  return null;
}

interface AstHandlers {
  JSXElement?: () => void;
  JSXFragment?: () => void;
  BlockStatement?: (node: Extract<Node, { type: "BlockStatement" }>) => void;
  MemberExpression?: (node: Extract<Node, { type: "MemberExpression" }>) => void;
  CallExpression?: (node: Extract<Node, { type: "CallExpression" }>) => void;
  TaggedTemplateExpression?: (node: Extract<Node, { type: "TaggedTemplateExpression" }>) => void;
  VariableDeclarator?: (node: Extract<Node, { type: "VariableDeclarator" }>) => void;
  IfStatement?: (node: Extract<Node, { type: "IfStatement" }>) => void;
  ConditionalExpression?: (node: Extract<Node, { type: "ConditionalExpression" }>) => void;
  LogicalExpression?: (node: Extract<Node, { type: "LogicalExpression" }>) => void;
}

/**
 * Iterative pre-order ESTree walker with zero CJS `createRequire` calls
 * (avoids oxc-parser Visitor's ERR_REQUIRE_ESM crash on Vercel Lambda runtimes).
 */
function walkAst(root: unknown, handlers: AstHandlers): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;

    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push(current[i]);
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    const nodeType = record.type;
    if (typeof nodeType === "string") {
      const fn = handlers[nodeType as keyof AstHandlers] as ((n: unknown) => void) | undefined;
      if (fn) {
        fn(current);
      }
    }

    const keys = Object.keys(record);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (
        !key ||
        key === "type" ||
        key === "start" ||
        key === "end" ||
        key === "loc" ||
        key === "span"
      ) {
        continue;
      }
      const val = record[key];
      if (val && typeof val === "object") {
        stack.push(val);
      }
    }
  }
}

type BrowserBuildValue = { known: true; value: unknown } | { known: false };

const UNKNOWN_IN_BROWSER_BUILD: BrowserBuildValue = { known: false };

/** Which build-time constants the browser build of this file replaces. A Babel config turns both off. */
export interface BrowserBuildConstants {
  /** `typeof window` becomes "object". */
  typeofWindow: boolean;
  /** `process.env.NEXT_RUNTIME` becomes "". */
  nextRuntime: boolean;
}

/**
 * Value of an expression in the Next.js browser build, where it is a build-time constant.
 * next 15.5.8 dist/build/swc/options.js sets `typeof window` to "object" for browser code, and
 * dist/build/define-env.js sets `process.env.NEXT_RUNTIME` to "" there. Both replace only the
 * global names, so a file that declares its own `window` or `process` gets neither.
 */
function browserBuildValue(node: unknown, constants: BrowserBuildConstants): BrowserBuildValue {
  if (!node || typeof node !== "object") return UNKNOWN_IN_BROWSER_BUILD;
  const expr = node as Record<string, unknown> & { type?: string };
  switch (expr.type) {
    case "ParenthesizedExpression":
      return browserBuildValue(expr.expression, constants);
    case "Literal":
      return typeof expr.value === "string" || typeof expr.value === "boolean"
        ? { known: true, value: expr.value }
        : UNKNOWN_IN_BROWSER_BUILD;
    case "UnaryExpression": {
      const argument = expr.argument as Record<string, unknown> | undefined;
      if (expr.operator === "typeof") {
        return constants.typeofWindow &&
          argument?.type === "Identifier" &&
          argument.name === "window"
          ? { known: true, value: "object" }
          : UNKNOWN_IN_BROWSER_BUILD;
      }
      if (expr.operator === "!") {
        const inner = browserBuildValue(argument, constants);
        return inner.known ? { known: true, value: !inner.value } : UNKNOWN_IN_BROWSER_BUILD;
      }
      return UNKNOWN_IN_BROWSER_BUILD;
    }
    case "MemberExpression":
      return constants.nextRuntime && memberPath(expr) === "process.env.NEXT_RUNTIME"
        ? { known: true, value: "" }
        : UNKNOWN_IN_BROWSER_BUILD;
    case "BinaryExpression": {
      const left = browserBuildValue(expr.left, constants);
      const right = browserBuildValue(expr.right, constants);
      if (!left.known || !right.known) return UNKNOWN_IN_BROWSER_BUILD;
      switch (expr.operator) {
        case "===":
        case "==":
          return { known: true, value: left.value === right.value };
        case "!==":
        case "!=":
          return { known: true, value: left.value !== right.value };
        default:
          return UNKNOWN_IN_BROWSER_BUILD;
      }
    }
    case "ConditionalExpression": {
      const test = browserBuildValue(expr.test, constants);
      if (!test.known) return UNKNOWN_IN_BROWSER_BUILD;
      return browserBuildValue(test.value ? expr.consequent : expr.alternate, constants);
    }
    case "LogicalExpression": {
      const left = browserBuildValue(expr.left, constants);
      if (!left.known) return UNKNOWN_IN_BROWSER_BUILD;
      if (expr.operator === "&&")
        return left.value ? browserBuildValue(expr.right, constants) : left;
      if (expr.operator === "||")
        return left.value ? left : browserBuildValue(expr.right, constants);
      return UNKNOWN_IN_BROWSER_BUILD;
    }
    default:
      return UNKNOWN_IN_BROWSER_BUILD;
  }
}

function memberPath(node: Record<string, unknown>): string | null {
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type !== "MemberExpression") return null;
  const object = memberPath(node.object as Record<string, unknown>);
  const property = node.property as Record<string, unknown> | undefined;
  if (!object || !property) return null;
  if (!node.computed && property.type === "Identifier" && typeof property.name === "string") {
    return `${object}.${property.name}`;
  }
  if (node.computed && property.type === "Literal" && typeof property.value === "string") {
    return `${object}.${property.value}`;
  }
  return null;
}

const BROWSER_BUILD_GLOBALS = ["window", "process"] as const;

/** Nodes that only wrap an expression, such as `(window as any)` or `window!`. */
const EXPRESSION_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

/** Parent node types in which a name is read at any child key. */
const READ_PARENTS = new Set([
  "MemberExpression",
  "UnaryExpression",
  "CallExpression",
  "NewExpression",
  "BinaryExpression",
  "LogicalExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "ArrayExpression",
  "SpreadElement",
  "TemplateLiteral",
  "TaggedTemplateExpression",
  "AwaitExpression",
  "YieldExpression",
  "ReturnStatement",
  "ThrowStatement",
  "ExpressionStatement",
  "IfStatement",
  "SwitchStatement",
  "SwitchCase",
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
  "ChainExpression",
  "ImportExpression",
  "JSXExpressionContainer",
  "JSXSpreadAttribute",
  "ExportDefaultDeclaration",
  "ExportSpecifier",
  "Decorator",
  "TSExportAssignment",
  "TSEnumMember",
  "TSQualifiedName",
  "TSTypeQuery",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSAbstractAccessorProperty",
]);

/** Parent node types in which a name is read only at the given child key. */
const READ_KEYS: Record<string, string> = {
  AssignmentExpression: "right",
  AssignmentPattern: "right",
  VariableDeclarator: "init",
  ForInStatement: "right",
  ForOfStatement: "right",
  ArrowFunctionExpression: "body",
  ClassDeclaration: "superClass",
  ClassExpression: "superClass",
  ImportSpecifier: "imported",
  ExportAllDeclaration: "exported",
};

interface AstPathEntry {
  node: Record<string, unknown>;
  parent: AstPathEntry | null;
  key: string;
  inType: boolean;
}

function nodeType(entry: AstPathEntry | null): string {
  return typeof entry?.node.type === "string" ? entry.node.type : "";
}

/** True when the identifier at `entry` is only read, never declared, bound or assigned. */
function isPlainRead(entry: AstPathEntry): boolean {
  if (entry.inType) return true;
  let at = entry;
  while (at.parent && EXPRESSION_WRAPPERS.has(nodeType(at.parent)) && at.key === "expression") {
    at = at.parent;
  }
  const parent = at.parent;
  if (!parent) return false;
  const type = nodeType(parent);
  if (type === "Property") {
    return (
      nodeType(parent.parent) === "ObjectExpression" ||
      (at.key === "key" && parent.node.shorthand !== true)
    );
  }
  if (READ_PARENTS.has(type)) return true;
  return READ_KEYS[type] === at.key;
}

/** True when an assignment target, after its wrappers, is `process.env` or a key below it. */
function assignsProcessEnv(target: unknown): boolean {
  let node = target as Record<string, unknown> | undefined;
  while (node && EXPRESSION_WRAPPERS.has(String(node.type))) {
    node = node.expression as Record<string, unknown> | undefined;
  }
  if (!node || node.type !== "MemberExpression") return false;
  const pathText = memberPath(node);
  if (pathText === "process.env" || pathText?.startsWith("process.env.")) return true;
  return assignsProcessEnv(node.object);
}

/**
 * The browser build globals (`window`, `process`) that the file uses in any way other than a
 * plain read: a declaration, parameter, import, catch binding, TypeScript `import x = ...`,
 * an assignment such as `(window as any) = undefined`, or an assignment to `process.env`.
 * Any use not known to be a plain read counts, so an unknown syntax turns guard reading off.
 */
function rebindsBrowserGlobals(program: Program): Set<string> {
  const found = new Set<string>();
  const stack: AstPathEntry[] = [
    { node: program as unknown as Record<string, unknown>, parent: null, key: "", inType: false },
  ];
  while (stack.length > 0 && found.size < BROWSER_BUILD_GLOBALS.length) {
    const entry = stack.pop();
    if (!entry) continue;
    const record = entry.node;
    const type = typeof record.type === "string" ? record.type : "";
    if (type === "Identifier" && typeof record.name === "string") {
      const name = record.name;
      if ((name === "window" || name === "process") && !isPlainRead(entry)) found.add(name);
    }
    if (
      (type === "AssignmentExpression" && assignsProcessEnv(record.left)) ||
      (type === "UpdateExpression" && assignsProcessEnv(record.argument))
    ) {
      found.add("process");
    }
    const childInType =
      entry.inType || type === "TSInterfaceDeclaration" || type === "TSTypeAliasDeclaration";
    for (const key of Object.keys(record)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      const value = record[key];
      const inType = childInType || TYPE_POSITION_KEYS.has(key);
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child === "object" && !Array.isArray(child)) {
          stack.push({ node: child as Record<string, unknown>, parent: entry, key, inType });
        }
      }
    }
  }
  return found;
}

const OWN_SCOPE_NODES = new Set(["FunctionExpression", "ArrowFunctionExpression"]);

/**
 * Ranges of the functions declared in a dropped branch outside any function of that branch,
 * sorted by start. In production builds of a "use client" file that calls such code, Next.js
 * 16.5.1 Turbopack keeps these functions and the imports in them, also inside a class static
 * block, while Next.js 15.5.8 webpack and Next.js 16.5.1 webpack drop them. All three builds
 * drop a function declared inside a nested function, a method or a class field.
 */
function functionsDeclaredInBranch(branch: unknown): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  const stack: unknown[] = [branch];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    const record = current as Record<string, unknown>;
    const type = String(record.type);
    if (type === "FunctionDeclaration") {
      if (typeof record.start === "number" && typeof record.end === "number") {
        found.push([record.start, record.end]);
      }
      continue;
    }
    if (OWN_SCOPE_NODES.has(type)) continue;
    if (type === "ClassDeclaration" || type === "ClassExpression") {
      const members = (record.body as { body?: unknown[] } | undefined)?.body ?? [];
      for (const member of members) {
        if ((member as { type?: unknown } | null)?.type === "StaticBlock") stack.push(member);
      }
      continue;
    }
    for (const key of Object.keys(record)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      stack.push(record[key]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

/**
 * Source ranges the Next.js browser build drops: branches of `if` and `?:` whose test is a
 * constant there. Next.js 15.5.8 webpack, Next.js 16.5.1 webpack and Next.js 16.5.1 Turbopack
 * all drop these branches before they resolve their imports. Turbopack keeps the right side of
 * `&&` and `||`, so those are not dropped here. Turbopack also keeps a function declared inside
 * a dropped branch, so those functions are left out of the dropped ranges.
 */
function rangesDroppedFromBrowserBuild(
  program: Program,
  constants: BrowserBuildConstants,
): Array<[number, number]> {
  const rebound = rebindsBrowserGlobals(program);
  const fileConstants: BrowserBuildConstants = {
    typeofWindow: constants.typeofWindow && !rebound.has("window"),
    nextRuntime: constants.nextRuntime && !rebound.has("process"),
  };
  if (!fileConstants.typeofWindow && !fileConstants.nextRuntime) return [];
  const ranges: Array<[number, number]> = [];
  const addRange = (branch: unknown) => {
    const span = branch as { start?: number; end?: number } | null | undefined;
    if (!span || typeof span.start !== "number" || typeof span.end !== "number") return;
    let from = span.start;
    for (const [start, end] of functionsDeclaredInBranch(branch)) {
      if (start > from) ranges.push([from, start]);
      from = Math.max(from, end);
    }
    if (span.end > from) ranges.push([from, span.end]);
  };
  const addDeadBranch = (node: { test: unknown; consequent: unknown; alternate?: unknown }) => {
    const test = browserBuildValue(node.test, fileConstants);
    if (!test.known) return;
    addRange(test.value ? node.alternate : node.consequent);
  };
  walkAst(program, {
    IfStatement: addDeadBranch,
    ConditionalExpression: addDeadBranch,
  });
  return ranges;
}

const TYPE_SCRIPT_FILE_RE = /\.(?:ts|tsx|mts|cts)$/i;

const TYPE_POSITION_KEYS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "superTypeParameters",
  "implements",
]);

const TYPE_DECLARATION_NODES = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSDeclareFunction",
]);

const NON_REFERENCE_KEYS: Record<string, ReadonlySet<string>> = {
  MemberExpression: new Set(["property"]),
  Property: new Set(["key"]),
  PropertyDefinition: new Set(["key"]),
  MethodDefinition: new Set(["key"]),
  AccessorProperty: new Set(["key"]),
  TSAbstractPropertyDefinition: new Set(["key"]),
  TSAbstractMethodDefinition: new Set(["key"]),
  TSAbstractAccessorProperty: new Set(["key"]),
  ExportSpecifier: new Set(["exported"]),
  LabeledStatement: new Set(["label"]),
  BreakStatement: new Set(["label"]),
  ContinueStatement: new Set(["label"]),
  MetaProperty: new Set(["meta", "property"]),
  JSXAttribute: new Set(["name"]),
  JSXMemberExpression: new Set(["property"]),
};

interface IdentifierUsage {
  value: Set<string>;
  type: Set<string>;
  hasJsx: boolean;
}

/**
 * Splits identifier references into value positions and type positions so an import written
 * without `type` but used only in types is treated like `import type`, the way TypeScript
 * elides it from emitted code. Returns null when decorators are present, because decorator
 * metadata can turn type annotations into runtime references.
 */
function collectIdentifierUsage(program: Program): IdentifierUsage | null {
  const usage: IdentifierUsage = { value: new Set(), type: new Set(), hasJsx: false };
  const stack: Array<{ node: unknown; inType: boolean }> = [{ node: program, inType: false }];

  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry) continue;
    const { node, inType } = entry;
    if (!node || typeof node !== "object") continue;

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], inType });
      }
      continue;
    }

    const record = node as Record<string, unknown>;
    const nodeType = typeof record.type === "string" ? record.type : "";

    if (nodeType === "Decorator") return null;
    if (nodeType === "JSXElement" || nodeType === "JSXFragment") usage.hasJsx = true;
    if (nodeType === "ImportDeclaration" || nodeType === "ExportAllDeclaration") continue;
    if (nodeType === "ExportNamedDeclaration" && record.source) continue;

    let childInType = inType;
    if (
      TYPE_DECLARATION_NODES.has(nodeType) ||
      record.declare === true ||
      record.exportKind === "type" ||
      record.importKind === "type"
    ) {
      childInType = true;
    }

    if (nodeType === "Identifier" || nodeType === "JSXIdentifier") {
      const name = record.name;
      if (typeof name === "string") {
        (childInType ? usage.type : usage.value).add(name);
      }
    }

    const skipKeys = NON_REFERENCE_KEYS[nodeType];
    const isComputed = record.computed === true;
    const keys = Object.keys(record);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (!key || key === "type" || key === "start" || key === "end" || key === "loc") continue;
      if (skipKeys?.has(key) && !(isComputed && (key === "property" || key === "key"))) continue;
      const val = record[key];
      if (val && typeof val === "object") {
        stack.push({ node: val, inType: childInType || TYPE_POSITION_KEYS.has(key) });
      }
    }
  }

  return usage;
}

function extractForeignKeyCallsFromThirdArg(
  expr: Expression,
  lineStarts: number[],
  refs: DrizzleForeignKeyRef[],
): void {
  walkAst(expr, {
    CallExpression(call) {
      const isFkCall =
        (call.callee.type === "Identifier" && call.callee.name === "foreignKey") ||
        (call.callee.type === "MemberExpression" &&
          !call.callee.computed &&
          call.callee.property.type === "Identifier" &&
          call.callee.property.name === "foreignKey");
      if (!isFkCall) return;

      const arg0 = call.arguments[0];
      if (!arg0 || arg0.type !== "ObjectExpression") return;

      let localCol = "fk";
      const targetVars: Array<{ varName: string; colName?: string }> = [];

      for (const prop of arg0.properties) {
        if (prop.type !== "Property" || prop.key.type !== "Identifier") continue;
        if (prop.key.name === "columns" && prop.value.type === "ArrayExpression") {
          const el = prop.value.elements[0];
          if (
            el &&
            el.type === "MemberExpression" &&
            !el.computed &&
            el.property.type === "Identifier"
          ) {
            localCol = el.property.name;
          }
        }
        if (prop.key.name === "foreignColumns" && prop.value.type === "ArrayExpression") {
          for (const el of prop.value.elements) {
            if (
              el &&
              el.type === "MemberExpression" &&
              !el.computed &&
              el.object.type === "Identifier" &&
              el.property.type === "Identifier"
            ) {
              targetVars.push({ varName: el.object.name, colName: el.property.name });
            }
          }
        }
      }

      for (const tv of targetVars) {
        refs.push({
          columnName: localCol,
          targetVarName: tv.varName,
          ...(tv.colName ? { targetColumn: tv.colName } : {}),
          line: offsetToLine(lineStarts, call.start),
        });
      }
    },
  });
}

function detectTopLevelDirective(program: Program): Directive | undefined {
  for (const stmt of program.body) {
    if (stmt.type !== "ExpressionStatement") {
      break;
    }
    const dir =
      typeof stmt.directive === "string"
        ? stmt.directive
        : stmt.expression.type === "Literal" && typeof stmt.expression.value === "string"
          ? stmt.expression.value
          : null;
    if (dir === "use client") return "use_client";
    if (dir === "use server") return "use_server";
    if (dir === null) break;
  }
  return undefined;
}

const DEFAULT_EMIT_OPTIONS: TypeScriptEmitOptions = {
  keepsValueImports: false,
  jsxFactoryNames: ["React"],
};

const JSX_PRAGMA_RE = /@jsx(?:Frag)?\s+([A-Za-z_$][\w$]*)/g;

/**
 * Source: next 15.5.8 dist/build/swc/options.js (getParserOptions). Next.js parses every
 * JavaScript file with JSX allowed, so GitTopo reads them the same way.
 */
const JAVASCRIPT_FILE_RE = /\.[cm]?js$/i;

export function extractModuleInfo(
  filePath: string,
  sourceText: string,
  emitOptions: TypeScriptEmitOptions = DEFAULT_EMIT_OPTIONS,
  browserBuild: BrowserBuildConstants = { typeofWindow: true, nextRuntime: true },
  resolveDialect = tableDialect,
): ParsedModule {
  const lineStarts = buildLineStarts(sourceText);
  const loc =
    sourceText.length === 0
      ? 0
      : sourceText.endsWith("\n")
        ? lineStarts.length - 1
        : lineStarts.length;

  const parsed = parseSync(filePath, sourceText, {
    sourceType: "unambiguous",
    ...(JAVASCRIPT_FILE_RE.test(filePath) ? { lang: "jsx" as const } : {}),
  });

  const program = parsed.program;
  const mod = parsed.module;
  const bindings = new DatabaseBindings(program);
  const databaseExports = bindings.commonJSExports();
  const commonJSValue = bindings.commonJSValue();
  const parameterReceivers = new Map<number, DatabaseRef>();
  const exportedLocals = new Map<string, string>();
  for (const stmt of program.body) {
    if (
      stmt.type === "ExportDefaultDeclaration" &&
      stmt.declaration.type !== "FunctionDeclaration" &&
      stmt.declaration.type !== "ClassDeclaration" &&
      stmt.declaration.type !== "TSInterfaceDeclaration"
    ) {
      const ref = bindings.trace(stmt.declaration);
      if (ref) databaseExports.set("default", ref);
    }
  }

  const directive = detectTopLevelDirective(program);

  // Track `import type ...` declarations by start offset so even `import type {} from "./x"` is recognized as type-only
  const typeOnlyImportStarts = new Set<number>();
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration" && stmt.importKind === "type") {
      typeOnlyImportStarts.add(stmt.start);
    }
  }

  const identifierUsage =
    TYPE_SCRIPT_FILE_RE.test(filePath) && !emitOptions.keepsValueImports
      ? collectIdentifierUsage(program)
      : null;
  if (identifierUsage?.hasJsx) {
    for (const name of emitOptions.jsxFactoryNames) identifierUsage.value.add(name);
    for (const comment of parsed.comments) {
      for (const match of comment.value.matchAll(JSX_PRAGMA_RE)) {
        if (match[1]) identifierUsage.value.add(match[1]);
      }
    }
  }
  const isUsedOnlyAsType = (localName: string): boolean =>
    identifierUsage?.type.has(localName) === true && !identifierUsage.value.has(localName);

  // Extract static imports
  const imports: ParsedImport[] = [];
  for (const imp of mod.staticImports) {
    const specifier = imp.moduleRequest.value;
    const line = offsetToLine(lineStarts, imp.start);
    const bindings: ParsedImport["bindings"] = [];
    let isNamespace = false;
    let namespaceLocalName: string | undefined;

    for (const entry of imp.entries) {
      const kind = String(entry.importName.kind);
      if (kind === "NamespaceObject") {
        isNamespace = true;
        namespaceLocalName = entry.localName.value;
      } else if (kind === "Default") {
        bindings.push({
          importedName: "default",
          localName: entry.localName.value,
          isType: entry.isType,
          ...(!entry.isType && isUsedOnlyAsType(entry.localName.value)
            ? { usedOnlyAsType: true }
            : {}),
        });
      } else if (kind === "Name" || kind === "Source") {
        bindings.push({
          importedName: entry.importName.name ?? entry.localName.value,
          localName: entry.localName.value,
          isType: entry.isType,
          ...(!entry.isType && isUsedOnlyAsType(entry.localName.value)
            ? { usedOnlyAsType: true }
            : {}),
        });
      }
    }

    const declaredTypeOnly = typeOnlyImportStarts.has(imp.start);
    const isTypeOnly =
      declaredTypeOnly || (imp.entries.length > 0 && imp.entries.every((e) => e.isType));
    const isSideEffect = !isTypeOnly && imp.entries.length === 0;

    imports.push({
      specifier,
      bindings,
      isNamespace,
      ...(namespaceLocalName ? { namespaceLocalName } : {}),
      ...(namespaceLocalName !== undefined && isUsedOnlyAsType(namespaceLocalName)
        ? { namespaceUsedOnlyAsType: true }
        : {}),
      isSideEffect,
      isTypeOnly,
      line,
    });
  }

  // Extract dynamic imports with static string literal specifiers
  const dynamicImports: ParsedDynamicImport[] = [];
  const droppedRanges =
    mod.dynamicImports.length > 0 || sourceText.includes("require")
      ? rangesDroppedFromBrowserBuild(program, browserBuild)
      : [];
  const isDroppedFromBrowserBuild = (node: { start: number; end: number }) =>
    droppedRanges.some(([start, end]) => node.start >= start && node.end <= end);
  for (const dyn of mod.dynamicImports) {
    const rawReq = sourceText.slice(dyn.moduleRequest.start, dyn.moduleRequest.end);
    const specifier = unquoteStaticLiteral(rawReq);
    if (specifier) {
      const dropped = isDroppedFromBrowserBuild(dyn);
      dynamicImports.push({
        specifier,
        line: offsetToLine(lineStarts, dyn.start),
        ...(dropped ? { droppedFromBrowserBuild: true } : {}),
      });
    }
  }

  // Extract static exports, re-exports, star-exports, and HTTP methods
  const definedExportSet = new Set<string>();
  const allExportSet = new Set<string>();
  const httpMethodSet = new Set<HttpMethod>();
  const reExports: ParsedReExport[] = [];
  const starExports: ParsedStarExport[] = [];

  for (const exp of mod.staticExports) {
    for (const entry of exp.entries) {
      const line = offsetToLine(lineStarts, entry.start);
      const exportKind = String(entry.exportName.kind);
      const importKind = String(entry.importName.kind);

      if (entry.moduleRequest !== null) {
        const specifier = entry.moduleRequest.value;
        if (importKind === "AllButDefault") {
          starExports.push({ specifier, isType: entry.isType, line });
        } else if (importKind === "All") {
          const nsAlias = entry.exportName.name ?? undefined;
          if (nsAlias) {
            allExportSet.add(nsAlias);
          }
          starExports.push({
            specifier,
            ...(nsAlias ? { namespaceAlias: nsAlias } : {}),
            isType: entry.isType,
            line,
          });
        } else {
          const exportedName =
            exportKind === "Default"
              ? "default"
              : (entry.exportName.name ?? entry.importName.name ?? "");
          const importedName =
            importKind === "Name" ? (entry.importName.name ?? exportedName) : exportedName;

          if (exportedName) {
            allExportSet.add(exportedName);
            reExports.push({
              specifier,
              exportedName,
              importedName,
              isType: entry.isType,
              line,
            });
            if (!entry.isType && HTTP_METHODS.has(exportedName as HttpMethod)) {
              httpMethodSet.add(exportedName as HttpMethod);
            }
          }
        }
      } else {
        const exportedName =
          exportKind === "Default"
            ? "default"
            : (entry.exportName.name ?? entry.localName.name ?? "");

        if (exportedName) {
          if (!entry.isType) exportedLocals.set(exportedName, entry.localName.name ?? exportedName);
          definedExportSet.add(exportedName);
          allExportSet.add(exportedName);
          if (!entry.isType && HTTP_METHODS.has(exportedName as HttpMethod)) {
            httpMethodSet.add(exportedName as HttpMethod);
          }
        }
      }
    }
  }

  // Detect whether file contains any local code/declarations beyond pure re-exports
  let hasLocalDeclarations = false;
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration" || stmt.type === "ExportAllDeclaration") {
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration" && stmt.source !== null) {
      continue;
    }
    hasLocalDeclarations = true;
    break;
  }

  // Walk AST for directives, JSX, fetch(), process.env.*, Prisma calls, and Drizzle tables
  let hasJsx = false;
  let hasFunctionLevelUseServer = false;
  const fetchCalls: ParsedFetchCall[] = [];
  const envKeySet = new Set<string>();
  const prismaCalls: ParsedPrismaCall[] = [];
  const rawDatabaseCalls: ParsedModule["rawDatabaseCalls"] = [];
  const recordRawQuery = (callee: Expression, start: number) => {
    if (callee.type !== "MemberExpression") return;
    const method = memberName(callee);
    const library =
      method &&
      (prismaRawQueries.has(method)
        ? "prisma"
        : drizzleRawQueries.has(method)
          ? "drizzle"
          : undefined);
    if (!library) return;
    const client = bindings.trace(callee.object);
    if (client) rawDatabaseCalls.push({ client, library, start });
  };
  const tableArguments: {
    receiver: Expression;
    argument: Expression;
    operation: string;
    line: number;
    start: number;
  }[] = [];
  const drizzleTables: ParsedDrizzleTable[] = [];
  const membersByObject = new Map<string, Set<string>>();
  const addMember = (objectName: string, member: string) => {
    const set = membersByObject.get(objectName) ?? new Set<string>();
    set.add(member);
    membersByObject.set(objectName, set);
  };
  const schemaFactoryRefs: DatabaseRef[] = [];

  walkAst(program, {
    JSXElement() {
      hasJsx = true;
    },
    JSXFragment() {
      hasJsx = true;
    },
    BlockStatement(block) {
      const first = block.body[0];
      if (first && first.type === "ExpressionStatement") {
        const dir =
          typeof first.directive === "string"
            ? first.directive
            : first.expression.type === "Literal" && typeof first.expression.value === "string"
              ? first.expression.value
              : null;
        if (dir === "use server") {
          hasFunctionLevelUseServer = true;
        }
      }
    },
    MemberExpression(node) {
      if (
        !node.computed &&
        node.object.type === "Identifier" &&
        node.property.type === "Identifier"
      ) {
        addMember(node.object.name, node.property.name);
      }
      // Extract process.env.KEY or process.env["KEY"] (key names ONLY, never values)
      if (
        node.object.type === "MemberExpression" &&
        !node.object.computed &&
        node.object.object.type === "Identifier" &&
        node.object.object.name === "process" &&
        node.object.property.type === "Identifier" &&
        node.object.property.name === "env"
      ) {
        if (!node.computed && node.property.type === "Identifier") {
          envKeySet.add(node.property.name);
        } else if (
          node.computed &&
          node.property.type === "Literal" &&
          typeof node.property.value === "string" &&
          node.property.value.length > 0
        ) {
          envKeySet.add(node.property.value);
        }
      }
    },
    TaggedTemplateExpression(node) {
      recordRawQuery(node.tag, node.start);
    },
    CallExpression(call) {
      recordRawQuery(call.callee, call.start);
      // 1. Detect fetch("/api/...") calls
      const isFetchCall =
        (call.callee.type === "Identifier" && call.callee.name === "fetch") ||
        (call.callee.type === "MemberExpression" &&
          !call.callee.computed &&
          call.callee.property.type === "Identifier" &&
          call.callee.property.name === "fetch");

      if (isFetchCall) {
        const firstArg = call.arguments[0];
        if (firstArg && firstArg.type !== "SpreadElement") {
          const target = extractFetchTargetFromArg(firstArg);
          if (target) {
            fetchCalls.push({
              path: target.path,
              line: offsetToLine(lineStarts, call.start),
              ...(target.host ? { host: target.host } : {}),
            });
          }
        }
      }

      // 1b. Detect static CommonJS require("...") calls
      if (call.callee.type === "Identifier" && call.callee.name === "require") {
        const firstArg = call.arguments[0];
        if (firstArg && firstArg.type !== "SpreadElement") {
          const reqSpec = extractStringLiteral(unwrapExpression(firstArg));
          if (reqSpec) {
            imports.push({
              specifier: reqSpec,
              bindings: [],
              isNamespace: false,
              isSideEffect: true,
              isTypeOnly: false,
              line: offsetToLine(lineStarts, call.start),
              ...(isDroppedFromBrowserBuild(call) ? { droppedFromBrowserBuild: true } : {}),
            });
          }
        }
      }

      // 2. Detect Prisma delegate calls: <client>.<model>.<op>(...)
      if (call.callee.type === "MemberExpression") {
        const operation = memberName(call.callee) ?? "";
        const inner = unwrapExpression(call.callee.object);
        if (inner.type === "MemberExpression") {
          const client = bindings.trace(inner.object);
          const unbound =
            client &&
            "kind" in client &&
            client.kind === "parameter" &&
            !bindings.hasCallArgument(client.id);
          if (client && unbound) parameterReceivers.set(call.start, client);
          prismaCalls.push({
            start: call.start,
            ...(client && !unbound ? { client } : {}),
            modelDelegate: memberName(inner) ?? "",
            operation,
            line: offsetToLine(lineStarts, call.start),
          });
        } else {
          const delegate = bindings.trace(inner);
          if (delegate)
            prismaCalls.push({
              delegate,
              modelDelegate: "",
              operation,
              start: call.start,
              line: offsetToLine(lineStarts, call.start),
            });
        }
        const arg = call.arguments[0];
        if (arg && arg.type !== "SpreadElement" && takesDrizzleTable(operation)) {
          tableArguments.push({
            receiver: inner,
            argument: arg,
            operation,
            start: call.start,
            line: offsetToLine(lineStarts, call.start),
          });
        }
      }
    },
    VariableDeclarator(decl) {
      if (decl.id.type === "ObjectPattern" && decl.init) {
        const source = unwrapExpression(decl.init);
        if (source.type === "Identifier") {
          for (const prop of decl.id.properties) {
            if (prop.type === "Property" && !prop.computed && prop.key.type === "Identifier") {
              addMember(source.name, prop.key.name);
            }
          }
        }
      }
      if (decl.id.type !== "Identifier" || !decl.init) {
        return;
      }
      const varName = decl.id.name;
      const init = unwrapExpression(decl.init);
      if (init.type !== "CallExpression") {
        return;
      }

      const firstArg = init.arguments[0];
      if (!firstArg || firstArg.type === "SpreadElement") {
        return;
      }
      const tableName = extractStringLiteral(firstArg);
      if (!tableName) {
        return;
      }
      const ref = bindings.trace(init.callee);
      if (!ref) return;
      schemaFactoryRefs.push(ref);
      const dialect = resolveDialect(ref);
      if (!dialect) return;
      bindings.tableValues.set(decl.init, {
        specifier: "",
        name: varName,
        steps: [],
        localTable: normalizeTableId(tableName),
      });

      const references: DrizzleForeignKeyRef[] = [];
      const colsArg = init.arguments[1];
      if (colsArg && colsArg.type === "ObjectExpression") {
        for (const prop of colsArg.properties) {
          if (prop.type !== "Property") continue;
          const colName =
            prop.key.type === "Identifier"
              ? prop.key.name
              : prop.key.type === "Literal" && typeof prop.key.value === "string"
                ? prop.key.value
                : null;
          if (!colName) continue;
          extractReferencesFromExpression(prop.value, colName, lineStarts, references);
        }
      }

      const thirdArg = init.arguments[2];
      if (thirdArg && thirdArg.type !== "SpreadElement") {
        extractForeignKeyCallsFromThirdArg(thirdArg, lineStarts, references);
      }

      drizzleTables.push({
        varName,
        tableName,
        dialect,
        exported: definedExportSet.has(varName),
        references,
        line: offsetToLine(lineStarts, decl.start),
      });
    },
  });

  for (const imp of imports) {
    for (const binding of imp.bindings) {
      const members = membersByObject.get(binding.localName);
      if (members && members.size > 0) binding.accessedMembers = [...members].sort();
    }
    const namespaceMembers = imp.namespaceLocalName && membersByObject.get(imp.namespaceLocalName);
    if (namespaceMembers && namespaceMembers.size > 0) {
      imp.namespaceAccessedMembers = [...namespaceMembers].sort();
    }
  }
  for (const [name, local] of exportedLocals) {
    const ref = bindings.exported(local);
    if (ref) databaseExports.set(name, ref);
  }
  const drizzleCalls: ParsedModule["drizzleCalls"] = tableArguments.flatMap(
    ({ receiver, argument, operation, line, start }) => {
      const client = bindings.trace(receiver);
      const table = bindings.trace(argument);
      return client || table
        ? [
            {
              ...(client ? { receiver: client } : {}),
              ...(table ? { table } : {}),
              operation,
              line,
              start,
            },
          ]
        : [];
    },
  );

  const appConfig =
    isLayoutFile(filePath) || isNextConfigFile(filePath)
      ? extractAppConfig(program, filePath)
      : undefined;

  return {
    filePath,
    loc,
    ...(directive ? { directive } : {}),
    hasFunctionLevelUseServer,
    hasJsx,
    hasLocalDeclarations,
    definedExports: [...definedExportSet].sort(),
    allExportedSymbols: [...allExportSet].sort(),
    httpMethods: [...httpMethodSet].sort(),
    imports,
    dynamicImports,
    reExports,
    starExports,
    fetchCalls,
    envKeys: [...envKeySet].sort(),
    prismaCalls,
    rawDatabaseCalls,
    databaseExports,
    ...(commonJSValue ? { commonJSValue } : {}),
    databaseArguments: bindings.arguments(),
    importedDatabaseCalls: bindings.importedInvocations(),
    parameterReceivers,
    drizzleCalls,
    drizzleTables,
    schemaFactoryRefs,
    ...(appConfig && appConfig.hosts.length > 0 ? { originHosts: appConfig.hosts } : {}),
    ...(appConfig?.basePath ? { configuredBasePath: appConfig.basePath } : {}),
    ...(isNextConfigFile(filePath) ? { hasNextConfig: true } : {}),
    ...(parsed.errors.length > 0 ? { parseErrors: parsed.errors.length } : {}),
  };
}
