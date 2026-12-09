import type { Expression, Node, Program } from "oxc-parser";
import type { DatabaseRef } from "./types.js";

type Binding = DatabaseRef | Expression | { transactionReceiver: Expression } | null;
type Scope = { parent?: Scope; declarations: Map<string, Binding>; functionScope: boolean };

function identifiers(
  pattern: Node,
  visit: (id: Extract<Node, { type: "Identifier" }>) => void,
): void {
  switch (pattern.type) {
    case "Identifier":
      visit(pattern);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        identifiers(property.type === "RestElement" ? property.argument : property.value, visit);
      }
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) if (element) identifiers(element, visit);
      break;
    case "RestElement":
      identifiers(pattern.argument, visit);
      break;
    case "AssignmentPattern":
      identifiers(pattern.left, visit);
      break;
    case "TSParameterProperty":
      identifiers(pattern.parameter, visit);
      break;
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      identifiers(pattern.expression, visit);
  }
}

function bind(scope: Scope, pattern: Node, value: Binding): void {
  identifiers(pattern, (id) => scope.declarations.set(id.name, id === pattern ? value : null));
}

export function memberName(expr: { computed: boolean; property: Node }): string | undefined {
  if (!expr.computed && expr.property.type === "Identifier") return expr.property.name;
  if (expr.computed && expr.property.type === "Literal" && typeof expr.property.value === "string")
    return expr.property.value;
  return undefined;
}

export class DatabaseBindings {
  readonly tableValues = new WeakMap<Expression, DatabaseRef>();
  private readonly root: Scope = { declarations: new Map(), functionScope: true };
  private readonly scopes = new WeakMap<Node, Scope>();

  constructor(program: Program) {
    const callbacks = new WeakMap<Node, Expression>();
    const writes = new Set<Node>();
    const stack: [Node, Scope][] = [[program, this.root]];
    for (let entry = stack.pop(); entry; entry = stack.pop()) {
      const [node, outer] = entry;
      let scope = outer;
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        if (node.type === "FunctionDeclaration" && node.id) bind(outer, node.id, null);
        scope = { parent: outer, declarations: new Map(), functionScope: true };
        if (node.id) bind(scope, node.id, null);
        for (const param of node.params) bind(scope, param, null);
        const receiver = callbacks.get(node);
        if (receiver && node.params[0]?.type === "Identifier")
          bind(scope, node.params[0], { transactionReceiver: receiver });
      } else if (
        node.type === "CallExpression" &&
        node.callee.type === "MemberExpression" &&
        memberName(node.callee) === "$transaction" &&
        node.arguments[0]
      ) {
        callbacks.set(node.arguments[0], node.callee.object);
      } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        if (node.type === "ClassDeclaration" && node.id) bind(outer, node.id, null);
        scope = { parent: outer, declarations: new Map(), functionScope: false };
        if (node.id) bind(scope, node.id, null);
      } else if (
        node.type === "BlockStatement" ||
        node.type === "CatchClause" ||
        node.type === "ForStatement" ||
        node.type === "ForOfStatement" ||
        node.type === "ForInStatement" ||
        node.type === "SwitchStatement" ||
        node.type === "StaticBlock" ||
        node.type === "TSModuleBlock"
      ) {
        scope = {
          parent: outer,
          declarations: new Map(),
          functionScope: node.type === "StaticBlock" || node.type === "TSModuleBlock",
        };
        if (node.type === "CatchClause" && node.param) bind(scope, node.param, null);
      } else if (node.type === "VariableDeclaration") {
        let target = scope;
        while (node.kind === "var" && !target.functionScope && target.parent)
          target = target.parent;
        for (const decl of node.declarations)
          bind(target, decl.id, node.kind === "const" || node.kind === "let" ? decl.init : null);
      } else if (node.type === "ImportDeclaration") {
        for (const spec of node.specifiers) {
          const name =
            spec.type === "ImportSpecifier"
              ? spec.imported.type === "Identifier"
                ? spec.imported.name
                : spec.imported.value
              : spec.type === "ImportNamespaceSpecifier"
                ? "*"
                : "default";
          const isType =
            node.importKind === "type" ||
            (spec.type === "ImportSpecifier" && spec.importKind === "type");
          bind(
            scope,
            spec.local,
            isType ? null : { specifier: node.source.value, name, steps: [] },
          );
        }
      } else if (
        (node.type === "TSEnumDeclaration" ||
          node.type === "TSModuleDeclaration" ||
          node.type === "TSImportEqualsDeclaration") &&
        node.id.type === "Identifier"
      ) {
        bind(scope, node.id, null);
      }
      this.scopes.set(node, scope);
      if (
        node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        node.type === "ForOfStatement" ||
        node.type === "ForInStatement"
      ) {
        writes.add(node.type === "UpdateExpression" ? node.argument : node.left);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const child of value) if (child?.type) stack.push([child, scope]);
        } else if (value && typeof value === "object" && "type" in value)
          stack.push([value as Node, scope]);
      }
    }
    for (const target of writes) {
      identifiers(target, (node) => {
        for (let scope = this.scopes.get(node); scope; scope = scope.parent) {
          if (!scope.declarations.has(node.name)) continue;
          scope.declarations.set(node.name, null);
          break;
        }
      });
    }
  }

  private lookup(start: Scope | undefined, name: string): Binding {
    for (let scope = start; scope; scope = scope.parent) {
      if (scope.declarations.has(name)) return scope.declarations.get(name) ?? null;
    }
    return null;
  }

  exported(name: string): DatabaseRef | undefined {
    return this.trace(this.lookup(this.root, name));
  }

  trace(value: Binding, visited = new Set<Expression>()): DatabaseRef | undefined {
    if (!value) return undefined;
    if ("specifier" in value) return value;
    if ("transactionReceiver" in value) {
      const client = this.trace(value.transactionReceiver, visited);
      return client && { ...client, steps: [...client.steps, "transactionClient"] };
    }
    const table = this.tableValues.get(value);
    if (table) return table;
    if (visited.has(value)) return undefined;
    visited.add(value);
    switch (value.type) {
      case "Identifier":
        return this.trace(this.lookup(this.scopes.get(value), value.name), visited);
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
        return this.trace(value.expression, visited);
      case "MemberExpression": {
        const name = memberName(value);
        const base = this.trace(value.object, visited);
        if (!base || name === undefined) return undefined;
        return base.name === "*" && !base.steps.length
          ? { ...base, name }
          : { ...base, steps: [...base.steps, `.${name}`] };
      }
      case "CallExpression":
      case "NewExpression": {
        const base = this.trace(value.callee, visited);
        if (!base) return undefined;
        const steps = [...base.steps];
        if (value.type === "CallExpression" && steps.at(-1) === "factory") steps.pop();
        else steps.push(value.type === "NewExpression" ? "new" : "call");
        return { ...base, steps };
      }
      case "ArrowFunctionExpression": {
        if (value.async || value.body.type === "BlockStatement") return undefined;
        const ref = this.trace(value.body, visited);
        return ref && { ...ref, steps: [...ref.steps, "factory"] };
      }
      case "LogicalExpression": {
        if (value.operator !== "??" && value.operator !== "||") return undefined;
        const right = this.trace(value.right, visited);
        return right && { ...right, conditional: true };
      }
    }
  }
}
