import path from "node:path";
import type { ExtractedForeignKey, ExtractedTable } from "./types.js";

export interface PrismaExtractionResult {
  clientEntries: string[];
  tables: ExtractedTable[];
  foreignKeys: ExtractedForeignKey[];
  /** Maps camelCase and lowercase Prisma model delegates (e.g. `user`, `subscription`) -> table node ID */
  delegateToTableId: Map<string, string>;
}

interface ParsedPrismaField {
  name: string;
  baseType: string;
  hasOwningRelation: boolean;
  line: number;
}

interface ParsedPrismaModel {
  name: string;
  mappedTableName: string | null;
  fields: ParsedPrismaField[];
}

function toCamelCase(modelName: string): string {
  const first = modelName.charAt(0);
  return first ? first.toLowerCase() + modelName.slice(1) : modelName;
}

export function normalizeTableId(tableName: string): string {
  return `table:${tableName.trim().toLowerCase()}`;
}

/**
 * Strips Prisma `//`, `///`, and block comments while preserving newlines so line numbers remain exact.
 */
function stripPrismaCommentsPreservingLines(source: string): string {
  let out = "";
  let i = 0;
  let inString: '"' | "'" | null = null;

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
        }
        i += 1;
      }
      i = Math.min(source.length, i + 2);
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function countLinesUpTo(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

function findMatchingBrace(text: string, openBraceIndex: number): number {
  let depth = 0;
  let inString: '"' | "'" | null = null;

  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (inString) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

const BLOCK_HEADER_RE = /\b(?:model|view)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
const BLOCK_MAP_RE = /@@map\(\s*(?:name\s*:\s*)?["']([^"']+)["']\s*\)/;
const FIELD_LINE_RE =
  /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[\]|\?)?(?:\s+(.*))?$/;
const RELATION_WITH_FIELDS_RE = /@relation\s*\([^)]*\bfields\s*:/;

function parsePrismaModels(sourceText: string): ParsedPrismaModel[] {
  const cleaned = stripPrismaCommentsPreservingLines(sourceText);
  const models: ParsedPrismaModel[] = [];

  BLOCK_HEADER_RE.lastIndex = 0;
  let match = BLOCK_HEADER_RE.exec(cleaned);
  while (match !== null) {
    const modelName = match[1];
    const openBraceIdx = match.index + match[0].length - 1;
    const closeBraceIdx = findMatchingBrace(cleaned, openBraceIdx);
    if (!modelName || closeBraceIdx === -1) {
      break;
    }

    const bodyStartLine = countLinesUpTo(cleaned, openBraceIdx + 1);
    const body = cleaned.slice(openBraceIdx + 1, closeBraceIdx);
    const mapMatch = BLOCK_MAP_RE.exec(body);
    const mappedTableName = mapMatch?.[1]?.trim() || null;

    const fields: ParsedPrismaField[] = [];
    const lines = body.split("\n");
    for (let offset = 0; offset < lines.length; offset += 1) {
      const trimmed = (lines[offset] ?? "").trim();
      if (!trimmed || trimmed.startsWith("@@")) {
        continue;
      }
      const fieldMatch = FIELD_LINE_RE.exec(trimmed);
      if (!fieldMatch?.[1] || !fieldMatch[2]) {
        continue;
      }
      const rest = fieldMatch[3] ?? "";
      fields.push({
        name: fieldMatch[1],
        baseType: fieldMatch[2],
        hasOwningRelation: RELATION_WITH_FIELDS_RE.test(rest),
        line: bodyStartLine + offset,
      });
    }

    models.push({ name: modelName, mappedTableName, fields });
    BLOCK_HEADER_RE.lastIndex = closeBraceIdx + 1;
    match = BLOCK_HEADER_RE.exec(cleaned);
  }

  return models;
}

export function extractPrismaSchema(filePath: string, sourceText: string): PrismaExtractionResult {
  const tables: ExtractedTable[] = [];
  const foreignKeys: ExtractedForeignKey[] = [];
  const delegateToTableId = new Map<string, string>();
  const modelNameToTableId = new Map<string, string>();

  const models = parsePrismaModels(sourceText);

  for (const model of models) {
    const tableName = model.mappedTableName ?? model.name;
    const tableId = normalizeTableId(tableName);
    modelNameToTableId.set(model.name, tableId);
    delegateToTableId.set(toCamelCase(model.name), tableId);
    delegateToTableId.set(model.name.toLowerCase(), tableId);

    tables.push({
      id: tableId,
      name: tableName,
      source: "prisma",
      filePath,
      modelName: model.name,
    });
  }

  // Extract @relation foreign keys on owning-side fields declaring `fields: [...]`
  for (const model of models) {
    const sourceTableId = modelNameToTableId.get(model.name);
    if (!sourceTableId) continue;

    for (const field of model.fields) {
      if (!field.hasOwningRelation) continue;
      const targetTableId = modelNameToTableId.get(field.baseType);
      if (!targetTableId || targetTableId === sourceTableId) continue;

      foreignKeys.push({
        sourceTableId,
        targetTableId,
        symbol: field.name,
        line: field.line,
      });
    }
  }

  const clientEntries: string[] = [];
  const clean = stripPrismaCommentsPreservingLines(sourceText);
  for (const [, block] of clean.matchAll(/^\s*generator\s+\w+\s*\{([^}]*)\}/gm)) {
    if (!block) continue;
    const provider = /^\s*provider\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    const output = /^\s*output\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    if (output && (provider === "prisma-client" || provider === "prisma-client-js")) {
      clientEntries.push(
        path.posix.join(
          path.posix.dirname(filePath),
          output,
          provider === "prisma-client" ? "client" : "index",
        ),
      );
    }
  }
  return { tables, foreignKeys, delegateToTableId, clientEntries };
}
