import type { ModuleResolver } from "./resolver.js";
import type { DatabaseRef, ParsedModule } from "./types.js";

type Origin = {
  kind: "package" | "table" | "unknown";
  source: string;
  name: string;
  steps: string[];
  conditional?: true;
};

export class DatabaseOrigins {
  private readonly cache = new Map<string, Origin | undefined>();

  constructor(
    private readonly modules: Map<string, ParsedModule>,
    private readonly resolver: ModuleResolver,
    private readonly generatedEntries: Set<string>,
  ) {}

  resolve(file: string, ref: DatabaseRef, seen = new Set<string>()): Origin | undefined {
    if (ref.localTable)
      return {
        kind: "table",
        source: ref.localTable,
        name: ref.name,
        steps: ref.steps,
        ...(ref.conditional ? { conditional: true } : {}),
      };
    const target = this.resolver.resolve(file, ref.specifier);
    if (
      ref.name === "PrismaClient" &&
      this.generatedEntries.size &&
      this.resolver.isGeneratedEntry(file, ref.specifier, this.generatedEntries, target)
    ) {
      return {
        kind: "package",
        source: "@prisma/client",
        name: ref.name,
        steps: ref.steps,
        ...(ref.conditional ? { conditional: true } : {}),
      };
    }
    if (target.kind === "external")
      return {
        kind: "package",
        source: ref.specifier,
        name: ref.name,
        steps: ref.steps,
        ...(ref.conditional ? { conditional: true } : {}),
      };
    if (target.kind !== "internal")
      return { kind: "unknown", source: file, name: ref.name, steps: ref.steps };
    const origin = this.export(target.filePath, ref.name, seen);
    if (!origin) return undefined;
    return {
      ...origin,
      steps: [...origin.steps, ...ref.steps],
      ...(ref.conditional ? { conditional: true } : {}),
    };
  }

  private export(file: string, name: string, seen: Set<string>): Origin | undefined {
    const key = `${file}::${name}`;
    if (seen.has(key)) return undefined;
    if (this.cache.has(key)) return this.cache.get(key);
    const mod = this.modules.get(file);
    if (!mod) return undefined;
    const path = new Set(seen).add(key);
    const local = mod.databaseExports.get(name);
    const named = mod.reExports.find((r) => r.exportedName === name);
    let origin: Origin | undefined;
    if (local) origin = this.resolve(file, local, path);
    else if (named && !named.isType)
      origin = this.resolve(
        file,
        { specifier: named.specifier, name: named.importedName, steps: [] },
        path,
      );
    else if (mod.definedExports.includes(name))
      origin = { kind: "unknown", source: file, name, steps: [] };
    else if (!named && name !== "default") {
      const matches = mod.starExports.flatMap((star) => {
        if (star.isType || star.namespaceAlias) return [];
        const found = this.resolve(file, { specifier: star.specifier, name, steps: [] }, path);
        return found ? [found] : [];
      });
      if (matches.length === 1) origin = matches[0];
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
