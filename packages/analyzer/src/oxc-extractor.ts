import type { Directive, HttpMethod } from "@gittopo/graph-ir";
import { type Expression, type Node, type Program, parseSync } from "oxc-parser";
import type {
  DrizzleForeignKeyRef,
  ParsedDrizzleTable,
  ParsedDynamicImport,
  ParsedFetchCall,
  ParsedImport,
  ParsedModule,
  ParsedPrismaCall,
  ParsedReExport,
  ParsedStarExport,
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

const PRISMA_OPERATIONS = new Set([
  "findMany",
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
  "count",
  "aggregate",
  "groupBy",
]);

const DRIZZLE_FACTORIES: Record<string, "pg" | "mysql" | "sqlite" | "singlestore"> = {
  pgTable: "pg",
  mysqlTable: "mysql",
  sqliteTable: "sqlite",
  singlestoreTable: "singlestore",
};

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

function extractApiPathFromArg(arg: Expression): string | null {
  const expr = unwrapExpression(arg);
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return normalizeApiPath(expr.value);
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
    return normalizeApiPath(parts.join(""));
  }
  return null;
}

function normalizeApiPath(rawUrl: string): string | null {
  let candidate = rawUrl.trim();
  if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
    try {
      const parsed = new URL(candidate);
      candidate = parsed.pathname;
    } catch {
      return null;
    }
  }
  const queryIdx = candidate.indexOf("?");
  if (queryIdx !== -1) {
    candidate = candidate.slice(0, queryIdx);
  }
  const hashIdx = candidate.indexOf("#");
  if (hashIdx !== -1) {
    candidate = candidate.slice(0, hashIdx);
  }
  if (!candidate.startsWith("/api/") && candidate !== "/api") {
    return null;
  }
  return candidate.replace(/\/+$/, "") || "/api";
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
  VariableDeclarator?: (node: Extract<Node, { type: "VariableDeclarator" }>) => void;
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

export function extractModuleInfo(filePath: string, sourceText: string): ParsedModule {
  const lineStarts = buildLineStarts(sourceText);
  const loc = sourceText.length === 0 ? 0 : lineStarts.length;

  const parsed = parseSync(filePath, sourceText, {
    sourceType: "unambiguous",
  });

  const program = parsed.program;
  const mod = parsed.module;

  const directive = detectTopLevelDirective(program);

  // Track `import type ...` declarations by start offset so even `import type {} from "./x"` is recognized as type-only
  const typeOnlyImportStarts = new Set<number>();
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration" && stmt.importKind === "type") {
      typeOnlyImportStarts.add(stmt.start);
    }
  }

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
        });
      } else if (kind === "Name" || kind === "Source") {
        bindings.push({
          importedName: entry.importName.name ?? entry.localName.value,
          localName: entry.localName.value,
          isType: entry.isType,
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
      isSideEffect,
      isTypeOnly,
      line,
    });
  }

  // Extract dynamic imports with static string literal specifiers
  const dynamicImports: ParsedDynamicImport[] = [];
  for (const dyn of mod.dynamicImports) {
    const rawReq = sourceText.slice(dyn.moduleRequest.start, dyn.moduleRequest.end);
    const specifier = unquoteStaticLiteral(rawReq);
    if (specifier) {
      dynamicImports.push({
        specifier,
        line: offsetToLine(lineStarts, dyn.start),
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
  const drizzleTables: ParsedDrizzleTable[] = [];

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
    CallExpression(call) {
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
          const apiPath = extractApiPathFromArg(firstArg);
          if (apiPath) {
            fetchCalls.push({
              path: apiPath,
              line: offsetToLine(lineStarts, call.start),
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
            });
          }
        }
      }

      // 2. Detect Prisma delegate calls: <client>.<model>.<op>(...)
      if (
        call.callee.type === "MemberExpression" &&
        !call.callee.computed &&
        call.callee.property.type === "Identifier" &&
        PRISMA_OPERATIONS.has(call.callee.property.name)
      ) {
        const operation = call.callee.property.name;
        const inner = unwrapExpression(call.callee.object);
        if (
          inner.type === "MemberExpression" &&
          !inner.computed &&
          inner.property.type === "Identifier"
        ) {
          prismaCalls.push({
            modelDelegate: inner.property.name,
            operation,
            line: offsetToLine(lineStarts, call.start),
          });
        }
      }
    },
    VariableDeclarator(decl) {
      if (decl.id.type !== "Identifier" || !decl.init) {
        return;
      }
      const varName = decl.id.name;
      const init = unwrapExpression(decl.init);
      if (init.type !== "CallExpression") {
        return;
      }

      let dialect: "pg" | "mysql" | "sqlite" | "singlestore" | null = null;
      if (init.callee.type === "Identifier") {
        dialect = DRIZZLE_FACTORIES[init.callee.name] ?? null;
      } else if (
        init.callee.type === "MemberExpression" &&
        !init.callee.computed &&
        init.callee.property.type === "Identifier" &&
        init.callee.property.name === "table"
      ) {
        dialect = "pg";
      }

      if (!dialect) {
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
    drizzleTables,
  };
}
