import type { ModuleResolver } from "./resolver.js";
import type { DatabaseRef, ParsedModule } from "./types.js";

let tracing = false;
let traceSteps = 0;
let idleShortReuses = 0;

/** Counts evaluate steps for tests. Production runs leave this off. */
export function startDatabaseTraceCount(): void {
  tracing = true;
  traceSteps = 0;
  idleShortReuses = 0;
}

export function databaseTraceSteps(): number {
  return traceSteps;
}

/** Times a saved short result was returned for a later query, with nothing in progress. */
export function databaseIdleShortReuses(): number {
  return idleShortReuses;
}

type Argument = { file: string; ref: DatabaseRef; params: Params };
type Origin = {
  kind: "package" | "table" | "unknown";
  source: string;
  name: string;
  steps: string[];
  conditional?: true;
  /** The arguments of the first call on a package export, such as the options of `drizzle()`. */
  args?: (Argument | undefined)[];
};

type Params = Map<number, Argument | undefined>;
type Value = (
  | Origin
  | {
      kind: "closure";
      ref: Extract<DatabaseRef, { kind: "function" | "record" }>;
      file: string;
      params: Params;
      conditional?: true;
    }
  | { kind: "namespace"; file: string; specifier: string; conditional?: true }
  | {
      kind: "merge";
      ref: DatabaseRef;
      parts: DatabaseRef[];
      file: string;
      params: Params;
      conditional?: true;
    }
) & { pending?: true };

export class DatabaseOrigins {
  private readonly cache = new Map<string, Value[]>();
  private readonly empty: Params = new Map();
  private readonly emptySeen: Set<string | DatabaseRef> = new Set();
  private readonly importedArguments = new Map<string, Argument[]>();
  private readonly ids = new WeakMap<DatabaseRef, number>();
  private nextId = 0;
  private readonly memo = new Map<string, { values: Value[]; complete: boolean }>();
  private readonly working = new Set<string>();
  private memoEnabled = true;
  private cuts: Set<string> | undefined;
  private sawCut = false;
  private readonly paramIds = new WeakMap<Params, number>();
  private nextParams = 1;
  private readonly internedParams = new Map<string, Params>();
  private readonly seenIds = new WeakMap<Set<string | DatabaseRef>, number>();
  private readonly consedSeen = new Map<string, Set<string | DatabaseRef>>();
  private nextSeen = 1;

  private id(ref: DatabaseRef) {
    const id = this.ids.get(ref) ?? this.nextId++;
    this.ids.set(ref, id);
    return id;
  }

  private paramsIdentity(params: Params): number {
    if (params === this.empty || params.size === 0) return 0;
    const known = this.paramIds.get(params);
    if (known !== undefined) return known;
    const id = this.nextParams++;
    this.paramIds.set(params, id);
    return id;
  }

  private argumentKey(arg: Argument | undefined): string {
    return arg ? `${arg.file}\0${this.id(arg.ref)}\0${this.paramsIdentity(arg.params)}` : "-";
  }

  private bindParams(base: Params, bindings: [number, Argument | undefined][]): Params {
    const key = `${this.paramsIdentity(base)}\0${bindings
      .map(([id, arg]) => `${id}:${this.argumentKey(arg)}`)
      .join(",")}`;
    const hit = this.internedParams.get(key);
    if (hit) return hit;
    const nested = new Map(base);
    for (const [id, arg] of bindings) nested.set(id, arg);
    this.internedParams.set(key, nested);
    this.paramIds.set(nested, this.nextParams++);
    return nested;
  }

  private seenIdentity(seen: Set<string | DatabaseRef>): number {
    if (seen.size === 0) return 0;
    const known = this.seenIds.get(seen);
    if (known !== undefined) return known;
    const id = this.nextSeen++;
    this.seenIds.set(seen, id);
    return id;
  }

  private withSeen(
    seen: Set<string | DatabaseRef>,
    key: string | DatabaseRef,
  ): Set<string | DatabaseRef> {
    const token = typeof key === "string" ? key : `ref:${this.id(key)}`;
    const cacheKey = `${this.seenIdentity(seen)}\0${token}`;
    const hit = this.consedSeen.get(cacheKey);
    if (hit) return hit;
    const next = new Set(seen);
    next.add(key);
    this.seenIds.set(next, this.nextSeen++);
    this.consedSeen.set(cacheKey, next);
    return next;
  }

  constructor(
    private readonly modules: Map<string, ParsedModule>,
    private readonly resolver: ModuleResolver,
    private readonly generatedEntries: Set<string>,
  ) {}

  connectImportedCalls(): void {
    this.memoEnabled = false;
    for (const [file, mod] of this.modules) {
      for (const call of mod.importedDatabaseCalls) {
        const targets = this.evaluate(file, call.callee, this.empty, this.emptySeen);
        for (const target of targets) {
          if (
            target.pending ||
            target.kind !== "closure" ||
            target.ref.kind !== "function" ||
            target.file === file
          )
            continue;
          for (const [index, arg] of call.args.entries()) {
            const id = target.ref.params[index];
            if (id === undefined || !arg) continue;
            const key = `param:${target.file}:${id}`;
            const args = this.importedArguments.get(key) ?? [];
            args.push({ file, ref: arg, params: this.empty });
            this.importedArguments.set(key, args);
          }
        }
      }
    }
    this.cache.clear();
    this.memo.clear();
    this.working.clear();
    this.memoEnabled = true;
  }

  resolve(
    file: string,
    ref: DatabaseRef,
    accept?: (origin: Origin) => boolean,
  ): Origin | undefined {
    const acceptOrigin = (value: Value): value is Origin =>
      !value.pending &&
      value.kind !== "closure" &&
      value.kind !== "namespace" &&
      value.kind !== "merge" &&
      (!accept || accept(value));
    this.sawCut = false;
    const found = () => this.evaluate(file, ref, this.empty, this.emptySeen).find(acceptOrigin);
    const first = found();
    if (first || !this.sawCut || !this.dropIncomplete()) return first;
    this.sawCut = false;
    return found();
  }

  private dropIncomplete(): boolean {
    let dropped = false;
    for (const [key, saved] of this.memo) {
      if (!saved.complete) {
        this.memo.delete(key);
        dropped = true;
      }
    }
    return dropped;
  }

  private valueKey(value: Value): string {
    const flags = `${value.conditional ? 1 : 0}${value.pending ? 1 : 0}`;
    if (value.kind === "closure")
      return `c${flags}\0${this.id(value.ref)}\0${value.file}\0${this.paramsIdentity(value.params)}`;
    if (value.kind === "namespace") return `n${flags}\0${value.file}\0${value.specifier}`;
    if (value.kind === "merge") {
      return `m${flags}\0${value.file}\0${this.paramsIdentity(value.params)}\0${value.parts.map((part) => this.id(part)).join("\0")}`;
    }
    return `o${flags}\0${value.kind}\0${value.source}\0${value.name}\0${value.steps.join("\0")}`;
  }

  private distinct(values: Value[]): Value[] {
    if (values.length < 2) return values;
    const seen = new Set<string>();
    const out: Value[] = [];
    for (const value of values) {
      const key = this.valueKey(value);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out.length === values.length ? values : out;
  }

  private evaluate(
    file: string,
    ref: DatabaseRef,
    params: Params,
    seen: Set<string | DatabaseRef>,
  ): Value[] {
    if (!this.memoEnabled) return this.distinct(this.evaluateOnce(file, ref, params, seen));
    const key = `${file}\0${this.id(ref)}\0${this.paramsIdentity(params)}`;
    const hit = this.memo.get(key);
    // A result cut short by a call still in progress is reused only while that
    // call is in progress. A later query starts with nothing in progress and
    // traces the helper again.
    if (hit && (hit.complete || this.working.size > 0)) {
      if (!hit.complete) {
        if (this.working.size === 0) idleShortReuses++;
        this.sawCut = true;
        this.cuts?.add(key);
      }
      return hit.values;
    }
    if (this.working.has(key)) {
      this.sawCut = true;
      this.cuts?.add(key);
      return [];
    }
    this.working.add(key);
    const mine = new Set<string>();
    const parent = this.cuts;
    this.cuts = mine;
    const result = this.distinct(this.evaluateOnce(file, ref, params, seen));
    this.cuts = parent;
    this.working.delete(key);
    const complete = mine.size === 0;
    this.memo.set(key, { values: result, complete });
    if (!complete) for (const cut of mine) parent?.add(cut);
    return result;
  }

  private evaluateOnce(
    file: string,
    ref: DatabaseRef,
    params: Params,
    seen: Set<string | DatabaseRef>,
  ): Value[] {
    if (tracing) traceSteps++;
    if ("specifier" in ref) {
      if (ref.localTable)
        return [{ kind: "table", source: ref.localTable, name: ref.name, steps: [] }];
      if (ref.name === "*") {
        if (ref.commonJS) {
          const target = this.resolver.resolve(file, ref.specifier);
          if (target.kind === "internal" && this.modules.get(target.filePath)?.commonJSValue)
            return this.export(target.filePath, "default", seen);
        }
        return [{ kind: "namespace", file, specifier: ref.specifier }];
      }
      return this.import(file, ref.specifier, ref.name, seen);
    }
    switch (ref.kind) {
      case "function":
      case "record":
        return [{ kind: "closure", ref, file, params }];
      case "merge":
        if (seen.has(ref)) return [];
        return [{ kind: "merge", ref, parts: ref.parts, file, params }];
      case "parameter": {
        const argument = params.get(ref.id);
        if (argument) return this.evaluate(argument.file, argument.ref, argument.params, seen);
        const key = `param:${file}:${ref.id}`;
        if (params.has(ref.id) || seen.has(key)) return [];
        const args = this.modules.get(file)?.databaseArguments.get(ref.id) ?? [];
        const path = this.withSeen(seen, key);
        const local = args.flatMap((arg) => this.evaluate(file, arg, this.empty, path));
        const remote = this.importedArguments.get(key) ?? [];
        return local.concat(
          remote.flatMap((arg) =>
            this.evaluate(arg.file, arg.ref, arg.params, path).map((v) => ({
              ...v,
              conditional: true as const,
            })),
          ),
        );
      }
      case "choice":
        return ref.values.flatMap((item) =>
          this.evaluate(file, item, params, seen).map((v) => ({
            ...v,
            conditional: true as const,
          })),
        );
      case "await":
        return this.evaluate(file, ref.value, params, seen).map(
          ({ pending: _pending, ...resolved }) => resolved,
        );
      case "callback":
        return this.callback(file, ref.callee, ref.index, params, seen);
      case "member":
      case "invoke": {
        const bases = this.evaluate(
          file,
          ref.kind === "member" ? ref.object : ref.callee,
          params,
          seen,
        );
        return bases.flatMap((base) => {
          if (base.pending) return [];
          let results: Value[];
          if (base.kind === "merge") {
            results = ref.kind === "member" ? this.lookupMerge(base, ref.name, seen) : [];
          } else if (base.kind === "namespace") {
            results =
              ref.kind === "member" ? this.import(base.file, base.specifier, ref.name, seen) : [];
          } else if (base.kind !== "closure") {
            results = [
              {
                ...base,
                steps: [
                  ...base.steps,
                  ref.kind === "member" ? `.${ref.name}` : ref.construct ? "new" : "call",
                ],
                ...(ref.kind === "invoke" && base.kind === "package" && !base.steps.length
                  ? { args: ref.args.map((arg) => arg && { file, ref: arg, params }) }
                  : {}),
              },
            ];
          } else if (ref.kind === "member" && base.ref.kind === "record") {
            const field = base.ref.fields.get(ref.name);
            const key = `field:${this.id(base.ref)}:${ref.name}`;
            results =
              field && !seen.has(key)
                ? this.evaluate(base.file, field, base.params, this.withSeen(seen, key))
                : [];
          } else if (
            ref.kind === "invoke" &&
            !ref.construct &&
            base.ref.kind === "function" &&
            base.ref.result
          ) {
            const nested = this.bindParams(
              base.params,
              base.ref.params.map((parameter, index) => {
                const arg = ref.args[index];
                return [parameter, arg ? { file, ref: arg, params } : undefined];
              }),
            );
            const key = `call:${this.id(ref)}:${this.id(base.ref)}`;
            if (seen.has(key)) return [];
            results = this.evaluate(base.file, base.ref.result, nested, this.withSeen(seen, key));
            if (base.ref.async) results = results.map((v) => ({ ...v, pending: true }));
          } else results = [];
          return base.conditional
            ? results.map((v) => ({ ...v, conditional: true as const }))
            : results;
        });
      }
    }
  }

  /**
   * The table behind `db.query.<key>`: the value under `key` in the `schema` option given to
   * `drizzle()` (relational queries v1, https://orm.drizzle.team/docs/relations-v1-v2).
   * `root` is the traced `db.query`.
   */
  relationalTables(root: Origin, key: string): Origin[] {
    const found: Origin[] = [];
    for (const arg of root.args ?? []) {
      if (!arg) continue;
      const schema: DatabaseRef = { kind: "member", object: arg.ref, name: "schema" };
      for (const value of this.evaluate(
        arg.file,
        { kind: "member", object: schema, name: key },
        arg.params,
        new Set(),
      )) {
        if (value.pending || value.kind !== "table" || value.steps.length) continue;
        found.push(root.conditional ? { ...value, conditional: true } : value);
      }
      if (found.length) break;
    }
    const bySource = new Map<string, Origin>();
    for (const table of found) {
      const previous = bySource.get(table.source);
      bySource.set(
        table.source,
        previous?.conditional || table.conditional
          ? { ...table, conditional: true }
          : (previous ?? table),
      );
    }
    return [...bySource.values()];
  }

  /**
   * The value of `key` in a spread schema object. Later parts override earlier ones, which is
   * how `{ ...schema1, ...schema2 }` works. A part we cannot see makes an earlier table likely.
   */
  private lookupMerge(
    merge: Extract<Value, { kind: "merge" }>,
    name: string,
    seen: Set<string | DatabaseRef>,
  ): Value[] {
    if (seen.has(merge.ref)) return [];
    const path = new Set(seen).add(merge.ref);
    let laterUnknown = false;
    for (let index = merge.parts.length - 1; index >= 0; index -= 1) {
      const part = merge.parts[index];
      if (!part) continue;
      const values = this.evaluate(merge.file, part, merge.params, path);
      if (values.length === 0) {
        laterUnknown = true;
        continue;
      }
      const hits: Value[] = [];
      let present = false;
      let unknown = false;
      for (const value of values) {
        if (value.pending) {
          unknown = true;
          continue;
        }
        if (value.kind === "namespace") {
          const target = this.resolver.resolve(value.file, value.specifier);
          if (target.kind !== "internal" || !this.modules.has(target.filePath)) {
            unknown = true;
            continue;
          }
          const found = this.import(value.file, value.specifier, name, path);
          if (found.length === 0) continue;
          const tables = found.filter(
            (item): item is Origin => !item.pending && item.kind === "table" && !item.steps.length,
          );
          if (tables.length === found.length) hits.push(...tables);
          else present = true;
        } else if (value.kind === "merge") {
          const found = this.lookupMerge(value, name, path);
          if (found.length) hits.push(...found);
          else unknown = true;
        } else if (value.kind === "closure" && value.ref.kind === "record") {
          if (!value.ref.fields.has(name)) continue;
          const field = value.ref.fields.get(name);
          const found = field ? this.evaluate(value.file, field, value.params, path) : [];
          const tables = found.filter(
            (item): item is Origin => !item.pending && item.kind === "table" && !item.steps.length,
          );
          if (tables.length) hits.push(...tables);
          else present = true;
        } else unknown = true;
      }
      if (hits.length) {
        return laterUnknown || unknown
          ? hits.map((item) => ({ ...item, conditional: true as const }))
          : hits;
      }
      if (present) return [];
      if (unknown) laterUnknown = true;
    }
    return [];
  }

  private callback(
    file: string,
    callee: DatabaseRef,
    index: number,
    params: Params,
    seen: Set<string | DatabaseRef>,
  ): Value[] {
    return this.evaluate(file, callee, params, seen).flatMap<Value>((base) => {
      if (base.pending) return [];
      if (base.kind === "package" && index === 0) {
        const method = base.steps.at(-1);
        const client = { ...base, steps: base.steps.slice(0, -1) };
        if (
          (method === ".$transaction" && isPrismaClient(client)) ||
          (method === ".transaction" && isDrizzleClient(client))
        )
          return [client];
      }
      if (base.kind !== "closure" || base.ref.kind !== "function" || seen.has(base.ref)) return [];
      const { result } = base.ref;
      if (!result || !("kind" in result) || result.kind !== "invoke") return [];
      const parameter = base.ref.params[index];
      const next = result.args.findIndex(
        (arg) => arg && "kind" in arg && arg.kind === "parameter" && arg.id === parameter,
      );
      if (next < 0) return [];
      const matches = this.callback(
        base.file,
        result.callee,
        next,
        base.params,
        this.withSeen(seen, base.ref),
      );
      return matches.map((v) => ({ ...v, conditional: true as const }));
    });
  }

  private import(
    file: string,
    specifier: string,
    name: string,
    seen: Set<string | DatabaseRef>,
  ): Value[] {
    const target = this.resolver.resolve(file, specifier);
    if (
      name === "PrismaClient" &&
      this.generatedEntries.size &&
      this.resolver.isGeneratedEntry(file, specifier, this.generatedEntries, target)
    ) {
      return [
        {
          kind: "package",
          source: "@prisma/client",
          name,
          steps: [],
        },
      ];
    }
    if (target.kind === "external")
      return [
        {
          kind: "package",
          source: specifier,
          name,
          steps: [],
        },
      ];
    return target.kind === "internal" ? this.export(target.filePath, name, seen) : [];
  }

  private export(file: string, name: string, seen: Set<string | DatabaseRef>): Value[] {
    const key = `${file}::${name}`;
    if (seen.has(key)) return [];
    const cached = this.cache.get(key);
    if (cached) return cached;
    const mod = this.modules.get(file);
    if (!mod) return [];
    const path = this.withSeen(seen, key);
    const local = mod.databaseExports.get(name);
    const named = mod.reExports.find((r) => r.exportedName === name);
    let origin: Value[] = [];
    if (local) origin = this.evaluate(file, local, this.empty, path);
    else if (named && !named.isType)
      origin = this.import(file, named.specifier, named.importedName, path);
    else if (mod.definedExports.includes(name))
      origin = [{ kind: "unknown", source: file, name, steps: [] }];
    else if (!named && name !== "default") {
      const matches = mod.starExports.flatMap((star) => {
        if (star.isType || star.namespaceAlias) return [];
        const found = this.import(file, star.specifier, name, path);
        return found.length ? [found] : [];
      });
      if (matches.length === 1) origin = matches[0] ?? [];
    }
    if (!seen.size) this.cache.set(key, origin);
    return origin;
  }
}

export function isPrismaClient(origin: Origin | undefined): boolean {
  if (
    !origin ||
    origin.kind !== "package" ||
    (origin.source !== "@prisma/client" && origin.source !== "@prisma/client/edge") ||
    origin.name !== "PrismaClient"
  )
    return false;
  const [first, ...rest] = origin.steps;
  if (first !== "new") return false;
  if (rest.at(-1) === "transactionClient") rest.pop();
  while (rest.length) if (rest.shift() !== ".$extends" || rest.shift() !== "call") return false;
  return true;
}

const tableWrites = new Set(["insert", "update", "delete", "$count"]);
const joins = new Set([
  "leftJoin",
  "leftJoinLateral",
  "rightJoin",
  "innerJoin",
  "innerJoinLateral",
  "fullJoin",
  "crossJoin",
  "crossJoinLateral",
]);
export function takesDrizzleTable(operation: string): boolean {
  return operation === "from" || tableWrites.has(operation) || joins.has(operation);
}

export function isDrizzleQuery(origin: Origin | undefined, operation: string): boolean {
  if (
    !origin ||
    origin.kind !== "package" ||
    !origin.source.startsWith("drizzle-orm/") ||
    origin.name !== "drizzle"
  )
    return false;
  const [driver, select, call, from, firstTable, ...rest] = origin.steps;
  if (driver !== "call") return false;
  if (tableWrites.has(operation)) return !select;
  if (select !== ".select" && select !== ".selectDistinct" && select !== ".selectDistinctOn")
    return false;
  if (call !== "call") return false;
  if (operation === "from") return !from;
  if (from !== ".from" || firstTable !== "call" || !joins.has(operation)) return false;
  while (rest.length) {
    const member = rest.shift();
    if (!member?.startsWith(".") || !joins.has(member.slice(1)) || rest.shift() !== "call")
      return false;
  }
  return true;
}

export function isDrizzleClient(origin: Origin) {
  return isDrizzleQuery(origin, "insert");
}

export function isDrizzleRelationalRoot(origin: Origin): boolean {
  return (
    origin.steps.at(-1) === ".query" &&
    isDrizzleClient({ ...origin, steps: origin.steps.slice(0, -1) })
  );
}
