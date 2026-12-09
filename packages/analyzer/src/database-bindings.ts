import type {
  ArrowFunctionExpression,
  Class,
  Expression,
  Node,
  Function as OxcFunction,
  Program,
} from "oxc-parser";
import type { DatabaseRef } from "./types.js";

type Fn = OxcFunction | ArrowFunctionExpression;
type Term = Expression | Fn;
type ClassFields = { classFields: Class; static: boolean };
type Binding =
  | Term
  | DatabaseRef
  | { field: string; object: Binding }
  | { choices: Binding[] }
  | { callbackOf: Expression; index: number }
  | ClassFields
  | null;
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
  if (pattern.type === "ObjectPattern" && value) {
    for (const property of pattern.properties) {
      if (property.type === "RestElement") bind(scope, property.argument, null);
      else {
        const key = propertyName(property);
        bind(scope, property.value, key === undefined ? null : { field: key, object: value });
      }
    }
    return;
  }
  identifiers(pattern, (id) =>
    scope.declarations.set(
      id.name,
      id === pattern && !scope.declarations.has(id.name) ? value : null,
    ),
  );
}

function propertyName(prop: { computed: boolean; key: Node }): string | undefined {
  return memberName({ computed: prop.computed || prop.key.type === "Literal", property: prop.key });
}

export function memberName(expr: { computed: boolean; property: Node }): string | undefined {
  if (!expr.computed && expr.property.type === "Identifier") return expr.property.name;
  if (expr.computed && expr.property.type === "Literal" && typeof expr.property.value === "string")
    return expr.property.value;
  return undefined;
}

function isSchemaSpread(ref: DatabaseRef | undefined): boolean {
  if (!ref) return false;
  if ("specifier" in ref && ref.name === "*") return true;
  if ("kind" in ref && ref.kind === "merge") return ref.parts.every((part) => isSchemaSpread(part));
  if ("kind" in ref && ref.kind === "record") return true;
  return false;
}

export class DatabaseBindings {
  readonly tableValues = new WeakMap<Expression, DatabaseRef>();
  private readonly root: Scope = { declarations: new Map(), functionScope: true };
  private readonly scopes = new WeakMap<Node, Scope>();
  private readonly returns = new Map<Fn, Expression[]>();
  private readonly owner = new WeakMap<Node, Fn>();
  private readonly slots = new Map<string, (Expression | null)[]>();
  private readonly mapEntries = new Map<string, Expression[]>();
  private readonly mutatedFields = new Map<string, Set<string | undefined>>();
  private readonly topLevelExports = new Map<string, Expression | null>();
  private readonly memo = new WeakMap<Term, DatabaseRef>();
  private readonly callArguments = new Map<number, Binding[]>();
  private readonly importedCalls: Extract<Node, { type: "CallExpression" }>[] = [];

  constructor(program: Program) {
    const methods = new WeakMap<Fn, ClassFields>();
    const writes = new Map<Node, Expression | null>();
    const calls: Extract<Node, { type: "CallExpression" }>[] = [];
    const assignments: Extract<Node, { type: "AssignmentExpression" }>[] = [];
    const branches: Extract<Node, { type: "IfStatement" }>[] = [];
    const fresh = new Set<Node>();
    const stack: [Node, Scope, Fn | undefined][] = [[program, this.root, undefined]];
    for (let entry = stack.pop(); entry; entry = stack.pop()) {
      const [node, outer, enclosing] = entry;
      let scope = outer;
      let fn = enclosing;
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        if (node.type === "FunctionDeclaration" && node.id) bind(outer, node.id, node);
        scope = { parent: outer, declarations: new Map(), functionScope: true };
        fn = node;
        if (node.type !== "ArrowFunctionExpression")
          scope.declarations.set("this", methods.get(node) ?? null);
        if (node.id) bind(scope, node.id, node);
        for (const param of node.params) bind(scope, param, { kind: "parameter", id: param.start });
      } else if (node.type === "ReturnStatement" && fn && node.argument) {
        const results = this.returns.get(fn) ?? [];
        results.push(node.argument);
        this.returns.set(fn, results);
      } else if (node.type === "CallExpression") {
        calls.push(node);
      } else if (node.type === "IfStatement") {
        branches.push(node);
      } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        const fields = { classFields: node, static: true };
        if (node.type === "ClassDeclaration" && node.id) bind(outer, node.id, fields);
        scope = { parent: outer, declarations: new Map(), functionScope: false };
        scope.declarations.set("this", null);
        if (node.id) bind(scope, node.id, fields);
        for (const element of node.body.body) {
          if (element.type === "MethodDefinition")
            methods.set(element.value, { classFields: node, static: element.static });
        }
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
        for (const decl of node.declarations) {
          bind(target, decl.id, decl.init);
          if (!decl.init && node.kind === "let" && decl.id.type === "Identifier")
            fresh.add(decl.id);
        }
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
      if (fn) this.owner.set(node, fn);
      if (
        node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        node.type === "ForOfStatement" ||
        node.type === "ForInStatement"
      ) {
        writes.set(
          node.type === "UpdateExpression" ? node.argument : node.left,
          node.type === "AssignmentExpression" && ["=", "??=", "||="].includes(node.operator)
            ? node.right
            : null,
        );
        if (node.type === "AssignmentExpression") assignments.push(node);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const child of value) if (child?.type) stack.push([child, scope, fn]);
        } else if (value && typeof value === "object" && "type" in value)
          stack.push([value as Node, scope, fn]);
      }
    }
    const assigned = new Map<Scope, Map<string, Node[]>>();
    for (const [target] of writes) {
      identifiers(target, (node) => {
        const scope = this.declared(this.scopes.get(node), node.name) ?? this.root;
        scope.declarations.set(node.name, null);
        const names = assigned.get(scope) ?? new Map<string, Node[]>();
        const list = names.get(node.name) ?? [];
        list.push(node);
        names.set(node.name, list);
        assigned.set(scope, names);
      });
    }
    const freshNames = new Map<Scope, Set<string>>();
    for (const id of fresh) {
      if (id.type !== "Identifier") continue;
      const scope = this.declared(this.scopes.get(id), id.name);
      if (!scope) continue;
      const names = freshNames.get(scope) ?? new Set<string>();
      names.add(id.name);
      freshNames.set(scope, names);
    }
    for (const branch of branches) {
      const lastWrite = (body: Node | null) => {
        const stmt = body?.type === "BlockStatement" ? body.body.at(-1) : body;
        const expr = stmt?.type === "ExpressionStatement" && stmt.expression;
        return expr &&
          expr.type === "AssignmentExpression" &&
          expr.operator === "=" &&
          expr.left.type === "Identifier"
          ? expr.left
          : undefined;
      };
      const a = lastWrite(branch.consequent);
      const b = lastWrite(branch.alternate);
      if (!a || !b || a.name !== b.name) continue;
      const scope = this.declared(this.scopes.get(a), a.name);
      if (!scope || !freshNames.get(scope)?.has(a.name)) continue;
      const all = assigned.get(scope)?.get(a.name);
      if (all?.length === 2 && all.includes(a) && all.includes(b))
        scope.declarations.set(a.name, { choices: [writes.get(a) ?? null, writes.get(b) ?? null] });
    }
    for (const call of calls) {
      const fn = this.localFunction(call.callee);
      if (
        !fn &&
        call.arguments.length &&
        (call.callee.type === "Identifier" || call.callee.type === "MemberExpression")
      )
        this.importedCalls.push(call);
      for (const [index, arg] of call.arguments.entries()) {
        if (arg.type === "SpreadElement") break;
        const formal = fn?.params[index];
        if (formal) {
          const args = this.callArguments.get(formal.start) ?? [];
          args.push({ choices: [arg] });
          this.callArguments.set(formal.start, args);
        }
        const callback = this.localFunction(arg);
        const param = callback?.params[0];
        const scope = callback && this.scopes.get(callback);
        if (!scope || param?.type !== "Identifier" || assigned.get(scope)?.has(param.name))
          continue;
        const value = { callbackOf: call.callee, index };
        const sources = this.callArguments.get(param.start) ?? [];
        sources.push(arg.type === "Identifier" ? { choices: [value] } : value);
        this.callArguments.set(param.start, sources);
      }
    }
    for (const [left, right] of writes) {
      if (left.type !== "MemberExpression") continue;
      const id = this.identity(left.object);
      if (id) {
        const keys = this.mutatedFields.get(id) ?? new Set<string | undefined>();
        keys.add(memberName(left));
        this.mutatedFields.set(id, keys);
      }
      const slot = this.slot(left);
      if (slot) {
        const values = this.slots.get(slot) ?? [];
        values.push(right);
        this.slots.set(slot, values);
      }
    }
    for (const call of calls) {
      const [key, value] = call.arguments;
      if (
        call.callee.type !== "MemberExpression" ||
        memberName(call.callee) !== "set" ||
        !key ||
        !value ||
        key.type === "SpreadElement" ||
        value.type === "SpreadElement"
      )
        continue;
      const slot = this.mapSlot(call.callee.object, key);
      if (!slot) continue;
      const values = this.mapEntries.get(slot) ?? [];
      values.push(value);
      this.mapEntries.set(slot, values);
    }
    const top = new Set(
      program.body.flatMap((s) => (s.type === "ExpressionStatement" ? [s.expression] : [])),
    );
    for (const stmt of assignments) {
      if (stmt.left.type !== "MemberExpression") continue;
      const base = stmt.left.object;
      const unbound = (id: Node, name: string) =>
        id.type === "Identifier" && id.name === name && !this.declared(this.scopes.get(id), name);
      const moduleExports = (expr: Node) =>
        expr.type === "MemberExpression" &&
        unbound(expr.object, "module") &&
        memberName(expr) === "exports";
      const name = moduleExports(stmt.left)
        ? "*"
        : unbound(base, "exports") || moduleExports(base)
          ? memberName(stmt.left)
          : undefined;
      if (name !== undefined)
        this.topLevelExports.set(
          name,
          !this.topLevelExports.has(name) && top.has(stmt) && stmt.operator === "="
            ? stmt.right
            : null,
        );
    }
  }

  private declared(start: Scope | undefined, name: string): Scope | undefined {
    for (let scope = start; scope; scope = scope.parent) {
      if (scope.declarations.has(name)) return scope;
    }
  }

  private binding(id: Extract<Node, { type: "Identifier" }>): Binding {
    return this.declared(this.scopes.get(id), id.name)?.declarations.get(id.name) ?? null;
  }

  private localFunction(node: Expression): Fn | undefined {
    let value: Binding = node;
    const seen = new Set<Expression>();
    while (value && "type" in value) {
      if (
        value.type === "FunctionDeclaration" ||
        value.type === "ArrowFunctionExpression" ||
        value.type === "FunctionExpression"
      )
        return value;
      if (value.type !== "Identifier" || seen.has(value)) break;
      seen.add(value);
      value = this.binding(value);
    }
  }

  arguments(): Map<number, DatabaseRef[]> {
    const args = new Map<number, DatabaseRef[]>();
    for (const [id, expressions] of this.callArguments) {
      const refs = expressions.flatMap((arg) => this.trace(arg) ?? []);
      if (refs.length) args.set(id, refs);
    }
    return args;
  }

  importedInvocations(): Extract<DatabaseRef, { kind: "invoke" }>[] {
    return this.importedCalls.flatMap((call) => {
      const callee = this.trace(call.callee);
      let root = callee;
      while (root && "kind" in root && root.kind === "member") root = root.object;
      if (!root || !("specifier" in root) || !root.specifier) return [];
      const ref = this.trace(call);
      return ref && "kind" in ref && ref.kind === "invoke" && ref.args.some(Boolean) ? [ref] : [];
    });
  }

  hasCallArgument(id: number) {
    return this.callArguments.has(id);
  }

  exported(name: string): DatabaseRef | undefined {
    return this.trace(this.root.declarations.get(name) ?? null);
  }

  commonJSExports(): Map<string, DatabaseRef> {
    const exports = new Map<string, DatabaseRef>();
    for (const [name, value] of this.topLevelExports) {
      const ref = this.trace(value);
      if (!ref) continue;
      if (name === "*") {
        exports.set("default", ref);
        if ("kind" in ref && ref.kind === "record")
          for (const [key, field] of ref.fields) exports.set(key, field);
      } else if (!this.topLevelExports.has("*")) exports.set(name, ref);
    }
    return exports;
  }

  commonJSValue() {
    return this.trace(this.topLevelExports.get("*") ?? null);
  }

  private identity(expr: Expression, seen = new Set<Term>()): string | undefined {
    if (seen.has(expr)) return undefined;
    seen.add(expr);
    if (expr.type === "Literal")
      return `literal:${JSON.stringify(expr.value, (_, v) => (typeof v === "bigint" ? String(v) : v))}`;
    if (expr.type === "Identifier" || expr.type === "ThisExpression") {
      const name = expr.type === "ThisExpression" ? "this" : expr.name;
      const scope = this.declared(this.scopes.get(expr), name);
      if (!scope) return `global:${name}`;
      const binding = scope.declarations.get(name);
      if (!binding) return undefined;
      if ("classFields" in binding) return `class:${binding.classFields.start}:${binding.static}`;
      if ("kind" in binding && binding.kind === "parameter") return `param:${binding.id}`;
      if ("type" in binding) {
        if (
          binding.type === "Identifier" ||
          binding.type === "TSAsExpression" ||
          binding.type === "MemberExpression" ||
          binding.type === "Literal"
        )
          return this.identity(binding, seen);
        return `node:${binding.start}`;
      }
      return undefined;
    }
    if (expr.type === "TSAsExpression" || expr.type === "ParenthesizedExpression")
      return this.identity(expr.expression, seen);
    if (expr.type === "MemberExpression") {
      const base = this.identity(expr.object, seen);
      const name = memberName(expr);
      const key =
        name === undefined
          ? expr.property.type !== "PrivateIdentifier" && this.identity(expr.property, seen)
          : `literal:${JSON.stringify(name)}`;
      return base && key ? `${base}[${key.length}:${key}]` : undefined;
    }
    return `node:${expr.start}`;
  }

  private slot(member: Extract<Expression, { type: "MemberExpression" }>) {
    const identity = this.identity(member);
    return identity && JSON.stringify([this.owner.get(member)?.start, identity]);
  }

  private mapSlot(receiver: Expression, key: Expression) {
    const base = this.identity(receiver);
    const index = this.identity(key);
    const isMap = (value: Binding) =>
      value &&
      "type" in value &&
      value.type === "NewExpression" &&
      value.callee.type === "Identifier" &&
      value.callee.name === "Map" &&
      !this.declared(this.scopes.get(value.callee), "Map");
    const values =
      receiver.type === "Identifier"
        ? [this.binding(receiver)]
        : receiver.type === "MemberExpression"
          ? this.slots.get(this.slot(receiver) ?? "")
          : undefined;
    return base && index && values?.some(isMap)
      ? JSON.stringify([this.owner.get(key)?.start, base, index])
      : undefined;
  }

  private choices(values: Binding[], visited: Set<Term>): DatabaseRef | undefined {
    const matches = values.flatMap((v) => this.trace(v, visited) ?? []);
    return matches.length ? { kind: "choice", values: matches } : undefined;
  }

  trace(value: Binding, visited = new Set<Term>()): DatabaseRef | undefined {
    if (!value) return undefined;
    if ("classFields" in value) {
      const cls = value.classFields;
      const mutated = this.mutatedFields.get(`class:${cls.start}:${value.static}`);
      if (visited.has(cls) || mutated?.has(undefined)) return undefined;
      const path = new Set(visited).add(cls);
      const fields = new Map<string, DatabaseRef>();
      for (const element of cls.body.body) {
        if (element.type !== "PropertyDefinition" || element.static !== value.static) continue;
        const name = propertyName(element);
        if (name === undefined) {
          fields.clear();
          continue;
        }
        const field = !mutated?.has(name) && element.value && this.trace(element.value, path);
        if (field) fields.set(name, field);
        else fields.delete(name);
      }
      return fields.size ? { kind: "choice", values: [{ kind: "record", fields }] } : undefined;
    }
    if ("specifier" in value || (!("type" in value) && "kind" in value)) return value;
    if ("field" in value) {
      const object = this.trace(value.object, visited);
      return object && { kind: "member", object, name: value.field };
    }
    if ("choices" in value) return this.choices(value.choices, visited);
    if ("callbackOf" in value) {
      const callee = this.trace(value.callbackOf, visited);
      return callee && { kind: "callback", callee, index: value.index };
    }
    const table = value.type !== "FunctionDeclaration" && this.tableValues.get(value);
    if (table) return table;
    if (visited.has(value)) return undefined;
    const cached = this.memo.get(value);
    if (cached) return cached;
    visited.add(value);
    const ref = this.expression(value, visited);
    visited.delete(value);
    if (ref) this.memo.set(value, ref);
    return ref;
  }

  private expression(value: Term, visited: Set<Term>): DatabaseRef | undefined {
    switch (value.type) {
      case "Identifier":
        return this.trace(this.binding(value), visited);
      case "ThisExpression":
        return this.trace(
          this.declared(this.scopes.get(value), "this")?.declarations.get("this") ?? null,
          visited,
        );
      case "AwaitExpression": {
        const expr = value.argument;
        if (
          expr.type === "ImportExpression" &&
          expr.source.type === "Literal" &&
          typeof expr.source.value === "string"
        )
          return { specifier: expr.source.value, name: "*", steps: [] };
        const result = this.trace(expr, visited);
        return result && { kind: "await", value: result };
      }
      case "ChainExpression":
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
        return this.trace(value.expression, visited);
      case "MemberExpression": {
        const name = memberName(value);
        const slot = this.slot(value);
        const writes = slot && this.slots.get(slot);
        if (writes) return this.choices(writes, visited);
        const object = this.trace(value.object, visited);
        if (!object || name === undefined) return undefined;
        return { kind: "member", object, name };
      }
      case "CallExpression":
      case "NewExpression": {
        if (value.type === "CallExpression") {
          const first = value.arguments[0];
          if (
            value.callee.type === "Identifier" &&
            value.callee.name === "require" &&
            !this.declared(this.scopes.get(value.callee), "require") &&
            value.arguments.length === 1 &&
            first?.type === "Literal" &&
            typeof first.value === "string"
          )
            return { specifier: first.value, name: "*", steps: [], commonJS: true };
          if (
            value.callee.type === "MemberExpression" &&
            memberName(value.callee) === "get" &&
            first &&
            first.type !== "SpreadElement"
          ) {
            const slot = this.mapSlot(value.callee.object, first);
            const entries = slot && this.mapEntries.get(slot);
            if (entries) return this.choices(entries, visited);
          }
        }
        const callee = this.trace(value.callee, visited);
        if (!callee) return undefined;
        const args: (DatabaseRef | undefined)[] = [];
        if (value.type === "CallExpression") {
          for (const arg of value.arguments) {
            if (arg.type === "SpreadElement") break;
            args.push(this.trace(arg, visited));
          }
        }
        return { kind: "invoke", callee, args, construct: value.type === "NewExpression" };
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        if (!value.body) return undefined;
        const params = value.params.map((p) => p.start);
        if (value.generator) return { kind: "function", params };
        const returns =
          value.body.type === "BlockStatement" ? (this.returns.get(value) ?? []) : [value.body];
        const total =
          value.body.type !== "BlockStatement" ||
          value.body.body.at(-1)?.type === "ReturnStatement";
        const result =
          returns.length === 1 && total
            ? this.trace(returns[0] ?? null, visited)
            : this.choices(returns, visited);
        return {
          kind: "function",
          params,
          ...(result ? { result } : {}),
          ...(value.async ? { async: true } : {}),
        };
      }
      case "ObjectExpression": {
        const fields = new Map<string, DatabaseRef>();
        const mutated = this.mutatedFields.get(`node:${value.start}`);
        if (mutated?.has(undefined)) return undefined;
        const spread = value.properties.some(
          (prop) =>
            prop.type === "SpreadElement" && isSchemaSpread(this.trace(prop.argument, visited)),
        );
        if (!spread) {
          for (const prop of value.properties) {
            const name = prop.type === "Property" ? propertyName(prop) : undefined;
            if (name === undefined || prop.type !== "Property") {
              fields.clear();
              continue;
            }
            const field =
              prop.kind === "init" && !mutated?.has(name) && this.trace(prop.value, visited);
            if (field) fields.set(name, field);
            else fields.delete(name);
          }
          return fields.size ? { kind: "record", fields } : undefined;
        }
        // `{ ...schema1, ...schema2 }` is the documented way to pass schema files to drizzle()
        // (https://github.com/drizzle-team/drizzle-orm/blob/main/changelogs/drizzle-orm/0.26.0.md).
        // Later keys override earlier ones, so the parts stay in source order.
        const parts: DatabaseRef[] = [];
        const flush = () => {
          if (fields.size) parts.push({ kind: "record", fields: new Map(fields) });
          fields.clear();
        };
        for (const prop of value.properties) {
          if (prop.type === "SpreadElement") {
            flush();
            parts.push(this.trace(prop.argument, visited) ?? { kind: "choice", values: [] });
            continue;
          }
          const name = prop.type === "Property" ? propertyName(prop) : undefined;
          if (name === undefined || prop.type !== "Property") {
            flush();
            parts.push({ kind: "choice", values: [] });
            continue;
          }
          const field =
            prop.kind === "init" && !mutated?.has(name) && this.trace(prop.value, visited);
          fields.set(name, field || { kind: "choice", values: [] });
        }
        flush();
        return parts.length === 1 ? parts[0] : parts.length ? { kind: "merge", parts } : undefined;
      }
      case "LogicalExpression": {
        if (value.operator !== "??" && value.operator !== "||") return undefined;
        return this.choices([value.left, value.right], visited);
      }
      case "ConditionalExpression":
        return this.choices([value.consequent, value.alternate], visited);
    }
  }
}
