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

type SqlName = { schema?: string | undefined; name: string; qualified: boolean };

/**
 * The table name of a possibly schema-qualified identifier. The default schemas `public`
 * (https://www.postgresql.org/docs/current/ddl-schemas.html#DDL-SCHEMAS-PUBLIC) and `dbo`
 * (https://learn.microsoft.com/en-us/sql/relational-databases/security/authentication-access/ownership-and-user-schema-separation#the-dbo-schema)
 * are left out, so `public.users` is `users` and `auth.users` stays `auth.users`.
 */
function sqlName(raw: string): SqlName {
  const parts = [...raw.trim().matchAll(SEGMENT)].map((m) => {
    const segment = m[0];
    if (segment.startsWith('"')) return segment.slice(1, -1).replaceAll('""', '"');
    if (segment.startsWith("`")) return segment.slice(1, -1).replaceAll("``", "`");
    if (segment.startsWith("[")) return segment.slice(1, -1);
    return segment;
  });
  const name = parts.at(-1) ?? raw.trim();
  const schema = parts.length > 1 ? parts.at(-2) : undefined;
  return {
    name,
    qualified: schema !== undefined,
    ...(schema && !DEFAULT_SCHEMAS.has(schema.toLowerCase()) ? { schema } : {}),
  };
}

function tableName(name: SqlName): string {
  return name.schema ? `${name.schema}.${name.name}` : name.name;
}

function cleanSqlIdentifier(raw: string): string {
  return tableName(sqlName(raw));
}

/** Replaces the text inside single-quoted string literals with spaces, keeping every offset. */
function maskStringLiterals(sql: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] ?? "";
    if (!inString) {
      out += ch;
      if (ch === "'") inString = true;
      continue;
    }
    if (ch === "'" && sql[i + 1] === "'") {
      out += "  ";
      i += 1;
    } else if (ch === "'") {
      out += ch;
      inString = false;
    } else out += ch === "\n" ? ch : " ";
  }
  return out;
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

const SEGMENT_PATTERN = '(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)';
const SEGMENT = new RegExp(SEGMENT_PATTERN, "g");
const IDENT_PATTERN = `(?:${SEGMENT_PATTERN}(?:\\s*\\.\\s*${SEGMENT_PATTERN})?)`;
const DEFAULT_SCHEMAS = new Set(["public", "dbo"]);

export function extractSqlSchema(filePath: string, sourceText: string): SqlExtractionResult {
  return extractSqlSchemas([{ filePath, sourceText }]);
}

type SqlStatement =
  | {
      kind: "create";
      table: string;
      schema?: string;
      foreignKeys: { target: string; symbol: string; line: number }[];
    }
  | { kind: "foreignKey"; table: string; target: string; symbol: string; line: number }
  | { kind: "drop"; tables: string[] }
  | { kind: "rename"; from: string; to: SqlName };

/**
 * Applies the statements of every file in the given order, so a table dropped or renamed by a
 * later migration is shown as it is after the last one.
 */
export function extractSqlSchemas(
  files: { filePath: string; sourceText: string }[],
): SqlExtractionResult {
  const tables = new Map<string, ExtractedTable>();
  const schemas = new Map<string, string | undefined>();
  let foreignKeys: ExtractedForeignKey[] = [];
  for (const { filePath, sourceText } of files) {
    for (const statement of sqlStatements(sourceText)) {
      switch (statement.kind) {
        case "create": {
          const sourceTableId = normalizeTableId(statement.table);
          if (!tables.has(sourceTableId)) {
            schemas.set(sourceTableId, statement.schema);
            tables.set(sourceTableId, {
              id: sourceTableId,
              name: statement.table,
              source: "sql",
              filePath,
            });
          }
          for (const fk of statement.foreignKeys) {
            const targetTableId = normalizeTableId(fk.target);
            if (targetTableId !== sourceTableId) {
              foreignKeys.push({ sourceTableId, targetTableId, symbol: fk.symbol, line: fk.line });
            }
          }
          break;
        }
        case "foreignKey": {
          const sourceTableId = normalizeTableId(statement.table);
          const targetTableId = normalizeTableId(statement.target);
          if (targetTableId !== sourceTableId) {
            foreignKeys.push({
              sourceTableId,
              targetTableId,
              symbol: statement.symbol,
              line: statement.line,
            });
          }
          break;
        }
        case "drop": {
          const dropped = new Set(statement.tables.map(normalizeTableId));
          for (const id of dropped) tables.delete(id);
          foreignKeys = foreignKeys.filter((fk) => !dropped.has(fk.sourceTableId));
          break;
        }
        case "rename": {
          const fromId = normalizeTableId(statement.from);
          const table = tables.get(fromId);
          if (!table) break;
          const target = statement.to;
          const name = tableName(
            target.qualified ? target : { ...target, schema: schemas.get(fromId) },
          );
          const toId = normalizeTableId(name);
          tables.delete(fromId);
          schemas.set(toId, target.qualified ? target.schema : schemas.get(fromId));
          tables.set(toId, { ...table, id: toId, name });
          foreignKeys = foreignKeys.flatMap((fk) => {
            const moved = {
              ...fk,
              sourceTableId: fk.sourceTableId === fromId ? toId : fk.sourceTableId,
              targetTableId: fk.targetTableId === fromId ? toId : fk.targetTableId,
            };
            return moved.sourceTableId === moved.targetTableId ? [] : [moved];
          });
        }
      }
    }
  }
  return { tables: [...tables.values()], foreignKeys };
}

/** The table statements of one file, in the order they appear. */
function sqlStatements(sourceText: string): SqlStatement[] {
  const cleaned = maskStringLiterals(stripSqlComments(sourceText));
  const found: { index: number; statement: SqlStatement }[] = [];

  const createTableRegex = new RegExp(
    `\\bCREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:TEMP(?:ORARY)?\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_PATTERN})\\s*\\(`,
    "gi",
  );

  for (const match of cleaned.matchAll(createTableRegex)) {
    const rawTableName = match[1];
    const matchIndex = match.index;
    if (!rawTableName || matchIndex === undefined) continue;

    const name = sqlName(rawTableName);
    const statement: Extract<SqlStatement, { kind: "create" }> = {
      kind: "create",
      table: tableName(name),
      ...(name.schema ? { schema: name.schema } : {}),
      foreignKeys: [],
    };
    found.push({ index: matchIndex, statement });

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
        statement.foreignKeys.push({
          target: cleanSqlIdentifier(fkMatch[2]),
          symbol: cleanSqlIdentifier(fkMatch[1].split(",")[0] ?? "fk"),
          line: baseLine,
        });
        continue;
      }

      // Column-level inline REFERENCES target_table (col)
      const inlineRefRegex = new RegExp(
        `^(${IDENT_PATTERN})\\s+[\\s\\S]*?\\bREFERENCES\\s+(${IDENT_PATTERN})`,
        "i",
      );
      const inlineMatch = trimmed.match(inlineRefRegex);
      if (inlineMatch?.[1] && inlineMatch[2]) {
        statement.foreignKeys.push({
          target: cleanSqlIdentifier(inlineMatch[2]),
          symbol: cleanSqlIdentifier(inlineMatch[1]),
          line: baseLine,
        });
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
    found.push({
      index: matchIndex,
      statement: {
        kind: "foreignKey",
        table: cleanSqlIdentifier(rawSource),
        target: cleanSqlIdentifier(rawTarget),
        symbol: cleanSqlIdentifier(rawCol.split(",")[0] ?? "fk"),
        line: countLinesUpTo(cleaned, matchIndex),
      },
    });
  }

  // DROP TABLE [IF EXISTS] a, b
  const dropRegex = new RegExp(
    `\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_PATTERN}(?:\\s*,\\s*${IDENT_PATTERN})*)`,
    "gi",
  );
  for (const match of cleaned.matchAll(dropRegex)) {
    if (!match[1] || match.index === undefined) continue;
    const names = [...match[1].matchAll(new RegExp(IDENT_PATTERN, "g"))].map((m) =>
      cleanSqlIdentifier(m[0]),
    );
    found.push({ index: match.index, statement: { kind: "drop", tables: names } });
  }

  // ALTER TABLE [IF EXISTS] [ONLY] a RENAME TO|AS b, and RENAME TABLE a TO b [, c TO d]
  const alterRenameRegex = new RegExp(
    `\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${IDENT_PATTERN})\\s+RENAME\\s+(?:TO|AS)\\s+(${IDENT_PATTERN})`,
    "gi",
  );
  for (const match of cleaned.matchAll(alterRenameRegex)) {
    if (!match[1] || !match[2] || match.index === undefined) continue;
    found.push({
      index: match.index,
      statement: {
        kind: "rename",
        from: cleanSqlIdentifier(match[1]),
        to: sqlName(match[2]),
      },
    });
  }
  const pair = `(${IDENT_PATTERN})\\s+TO\\s+(${IDENT_PATTERN})`;
  const pairs = `${IDENT_PATTERN}\\s+TO\\s+${IDENT_PATTERN}`;
  const renameTableRegex = new RegExp(
    `\\bRENAME\\s+TABLE\\s+(${pairs}(?:\\s*,\\s*${pairs})*)`,
    "gi",
  );
  for (const match of cleaned.matchAll(renameTableRegex)) {
    if (!match[1] || match.index === undefined) continue;
    for (const [, from, to] of match[1].matchAll(new RegExp(pair, "gi"))) {
      if (!from || !to) continue;
      found.push({
        index: match.index,
        statement: { kind: "rename", from: cleanSqlIdentifier(from), to: sqlName(to) },
      });
    }
  }

  return found.sort((a, b) => a.index - b.index).map((entry) => entry.statement);
}
