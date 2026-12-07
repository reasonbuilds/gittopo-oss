import { normalizeTableId } from "./prisma-extractor.js";
import type { ExtractedForeignKey, ExtractedTable } from "./types.js";

export interface SqlExtractionResult {
  tables: ExtractedTable[];
  foreignKeys: ExtractedForeignKey[];
}

function stripSqlComments(sql: string): string {
  // Replace comments with spaces/newlines preserving line count
  let out = "";
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (!inDoubleQuote && ch === "'" && !inSingleQuote) {
      inSingleQuote = true;
      out += ch;
      i += 1;
      continue;
    }
    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      i += 1;
      continue;
    }

    if (!inSingleQuote && ch === '"' && !inDoubleQuote) {
      inDoubleQuote = true;
      out += ch;
      i += 1;
      continue;
    }
    if (inDoubleQuote) {
      out += ch;
      if (ch === '"') {
        inDoubleQuote = false;
      }
      i += 1;
      continue;
    }

    // Line comment --
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        if (sql[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function cleanSqlIdentifier(raw: string): string {
  const parts = raw
    .trim()
    .split(".")
    .map((segment) => segment.trim().replace(/^[`"\[]|[`"\]]$/g, ""));
  return parts[parts.length - 1] ?? raw.trim();
}

function countLinesUpTo(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findMatchingParen(sql: string, openParenIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = openParenIdx; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(body: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      segments.push(body.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(body.slice(start));
  return segments;
}

const IDENT_PATTERN = `(?:["\`\\[]?[A-Za-z_][A-Za-z0-9_$]*["\`\\]]?(?:\\s*\\.\\s*["\`\\[]?[A-Za-z_][A-Za-z0-9_$]*["\`\\]]?)?)`;

export function extractSqlSchema(filePath: string, sourceText: string): SqlExtractionResult {
  const cleaned = stripSqlComments(sourceText);
  const tables: ExtractedTable[] = [];
  const foreignKeys: ExtractedForeignKey[] = [];
  const seenTableIds = new Set<string>();

  const createTableRegex = new RegExp(
    `\\bCREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:TEMP(?:ORARY)?\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_PATTERN})\\s*\\(`,
    "gi",
  );

  for (const match of cleaned.matchAll(createTableRegex)) {
    const rawTableName = match[1];
    const matchIndex = match.index;
    if (!rawTableName || matchIndex === undefined) continue;

    const tableName = cleanSqlIdentifier(rawTableName);
    const sourceTableId = normalizeTableId(tableName);

    if (!seenTableIds.has(sourceTableId)) {
      seenTableIds.add(sourceTableId);
      tables.push({
        id: sourceTableId,
        name: tableName,
        source: "sql",
        filePath,
      });
    }

    const openParenIdx = matchIndex + match[0].length - 1;
    const closeParenIdx = findMatchingParen(cleaned, openParenIdx);
    if (closeParenIdx === -1) continue;

    const body = cleaned.slice(openParenIdx + 1, closeParenIdx);
    const baseLine = countLinesUpTo(cleaned, openParenIdx);
    const clauses = splitTopLevelCommas(body);

    for (const clause of clauses) {
      const trimmed = clause.trim();
      if (!trimmed) continue;

      // Table-level FOREIGN KEY (col) REFERENCES target_table (target_col)
      const fkRegex = new RegExp(
        `(?:CONSTRAINT\\s+${IDENT_PATTERN}\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(${IDENT_PATTERN})`,
        "i",
      );
      const fkMatch = trimmed.match(fkRegex);
      if (fkMatch?.[1] && fkMatch[2]) {
        const fkCol = cleanSqlIdentifier(fkMatch[1].split(",")[0] ?? "fk");
        const targetTable = cleanSqlIdentifier(fkMatch[2]);
        const targetTableId = normalizeTableId(targetTable);
        if (targetTableId !== sourceTableId) {
          foreignKeys.push({
            sourceTableId,
            targetTableId,
            symbol: fkCol,
            line: baseLine,
          });
        }
        continue;
      }

      // Column-level inline REFERENCES target_table (col)
      const inlineRefRegex = new RegExp(
        `^(${IDENT_PATTERN})\\s+[\\s\\S]*?\\bREFERENCES\\s+(${IDENT_PATTERN})`,
        "i",
      );
      const inlineMatch = trimmed.match(inlineRefRegex);
      if (inlineMatch?.[1] && inlineMatch[2]) {
        const colName = cleanSqlIdentifier(inlineMatch[1]);
        const targetTable = cleanSqlIdentifier(inlineMatch[2]);
        const targetTableId = normalizeTableId(targetTable);
        if (targetTableId !== sourceTableId) {
          foreignKeys.push({
            sourceTableId,
            targetTableId,
            symbol: colName,
            line: baseLine,
          });
        }
      }
    }
  }

  // ALTER TABLE source ADD [CONSTRAINT ...] FOREIGN KEY (col) REFERENCES target
  const alterFkRegex = new RegExp(
    `\\bALTER\\s+TABLE\\s+(?:ONLY\\s+)?(${IDENT_PATTERN})\\s+ADD\\s+(?:CONSTRAINT\\s+${IDENT_PATTERN}\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(${IDENT_PATTERN})`,
    "gi",
  );
  for (const match of cleaned.matchAll(alterFkRegex)) {
    const rawSource = match[1];
    const rawCol = match[2];
    const rawTarget = match[3];
    const matchIndex = match.index;
    if (!rawSource || !rawCol || !rawTarget || matchIndex === undefined) continue;

    const sourceTableId = normalizeTableId(cleanSqlIdentifier(rawSource));
    const targetTableId = normalizeTableId(cleanSqlIdentifier(rawTarget));
    if (targetTableId !== sourceTableId) {
      foreignKeys.push({
        sourceTableId,
        targetTableId,
        symbol: cleanSqlIdentifier(rawCol.split(",")[0] ?? "fk"),
        line: countLinesUpTo(cleaned, matchIndex),
      });
    }
  }

  return { tables, foreignKeys };
}
