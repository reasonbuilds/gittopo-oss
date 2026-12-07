import { type BlockAttribute, type Field, type Model, getSchema } from "@mrleebo/prisma-ast";
import type { ExtractedForeignKey, ExtractedTable } from "./types.js";

export interface PrismaExtractionResult {
  tables: ExtractedTable[];
  foreignKeys: ExtractedForeignKey[];
  /** Maps camelCase and lowercase Prisma model delegates (e.g. `user`, `subscription`) -> table node ID */
  delegateToTableId: Map<string, string>;
}

function unquote(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toCamelCase(modelName: string): string {
  const first = modelName.charAt(0);
  return first ? first.toLowerCase() + modelName.slice(1) : modelName;
}

function extractMappedTableName(model: Model): string {
  for (const prop of model.properties) {
    if (prop.type === "attribute" && (prop as BlockAttribute).name === "map") {
      const attr = prop as BlockAttribute;
      const firstArg = attr.args[0];
      if (firstArg) {
        const raw =
          typeof firstArg.value === "object" && firstArg.value !== null && "value" in firstArg.value
            ? unquote(firstArg.value.value)
            : unquote(firstArg.value);
        if (raw) {
          return raw;
        }
      }
    }
  }
  return model.name;
}

export function normalizeTableId(tableName: string): string {
  return `table:${tableName.trim().toLowerCase()}`;
}

export function extractPrismaSchema(filePath: string, sourceText: string): PrismaExtractionResult {
  const tables: ExtractedTable[] = [];
  const foreignKeys: ExtractedForeignKey[] = [];
  const delegateToTableId = new Map<string, string>();
  const modelNameToTableId = new Map<string, string>();

  let schema: ReturnType<typeof getSchema>;
  try {
    schema = getSchema(sourceText);
  } catch {
    return { tables, foreignKeys, delegateToTableId };
  }

  const models: Model[] = [];
  for (const block of schema.list) {
    if (block.type === "model") {
      models.push(block);
      const tableName = extractMappedTableName(block);
      const tableId = normalizeTableId(tableName);
      modelNameToTableId.set(block.name, tableId);
      delegateToTableId.set(toCamelCase(block.name), tableId);
      delegateToTableId.set(block.name.toLowerCase(), tableId);

      tables.push({
        id: tableId,
        name: tableName,
        source: "prisma",
        filePath,
        modelName: block.name,
      });
    }
  }

  // Extract @relation foreign keys on fields that declare `fields: [...]`
  for (const model of models) {
    const sourceTableId = modelNameToTableId.get(model.name);
    if (!sourceTableId) continue;

    for (const prop of model.properties) {
      if (prop.type !== "field") continue;
      const field = prop as Field;
      if (typeof field.fieldType !== "string") continue;

      const targetTableId = modelNameToTableId.get(field.fieldType);
      if (!targetTableId || targetTableId === sourceTableId) continue;

      const relationAttr = field.attributes?.find((a) => a.name === "relation");
      if (!relationAttr) continue;

      const hasFieldsArg =
        relationAttr.args?.some(
          (arg) =>
            typeof arg.value === "object" &&
            arg.value !== null &&
            "type" in arg.value &&
            arg.value.type === "keyValue" &&
            arg.value.key === "fields",
        ) ?? false;

      // Only emit FK from the owning side (the model holding `fields: [...]`) to avoid inverted duplicates
      if (!hasFieldsArg) continue;

      foreignKeys.push({
        sourceTableId,
        targetTableId,
        symbol: field.name,
        ...(field.location?.startLine ? { line: field.location.startLine } : {}),
      });
    }
  }

  return { tables, foreignKeys, delegateToTableId };
}
