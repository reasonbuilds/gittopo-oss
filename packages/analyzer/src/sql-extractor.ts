import { normalizeTableId } from "./prisma-extractor.js";
import type { ExtractedForeignKey, ExtractedTable } from "./types.js";

export interface SqlExtractionResult {
  tables: ExtractedTable[];
  foreignKeys: ExtractedForeignKey[];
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

function isDownMigrationFile(filePath: string): boolean {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  return base === "down.sql" || base.endsWith(".down.sql");
}

/** `$tag$` or `$$`. The tag follows an identifier and cannot contain `$` (https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-DOLLAR-QUOTING). */
function dollarOpen(sql: string, index: number): { tag: string; end: number } | undefined {
  if (sql[index] !== "$") return undefined;
  if (index > 0 && /[A-Za-z0-9_]/.test(sql[index - 1] ?? "")) return undefined;
  if (sql[index + 1] === "$") return { tag: "$$", end: index + 2 };
  let end = index + 1;
  if (!/[A-Za-z_]/.test(sql[end] ?? "")) return undefined;
  end += 1;
  while (/[A-Za-z0-9_]/.test(sql[end] ?? "")) end += 1;
  if (sql[end] !== "$") return undefined;
  return { tag: sql.slice(index, end + 1), end: end + 1 };
}

/**
 * SQL with comments, string literals, and down-migration sections blanked, offsets kept.
 * A backslash quote is an escaped quote in MySQL strings and PostgreSQL escape strings
 * (https://dev.mysql.com/doc/refman/8.4/en/string-literals.html,
 * https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-STRINGS).
 * Dollar quotes copy their body literally, including apostrophes.
 * `-- migrate:down` (https://github.com/amacneil/dbmate#creating-migrations) and
 * `-- +goose Down` (https://pressly.github.io/goose/blog/2022/overview-sql-file/) start a
 * down section, which a forward map does not apply. `-- migrate:up` and `-- +goose Up`
 * resume the forward section.
 */
function keywordAt(sql: string, index: number, word: string): boolean {
  if (index > 0 && /[A-Za-z0-9_]/.test(sql[index - 1] ?? "")) return false;
  if (sql.slice(index, index + word.length).toLowerCase() !== word.toLowerCase()) return false;
  return !/[A-Za-z0-9_]/.test(sql[index + word.length] ?? "");
}

function escapeStringAt(sql: string, quote: number): boolean {
  const mark = sql[quote - 1];
  if (mark !== "E" && mark !== "e") return false;
  return !/[A-Za-z0-9_]/.test(sql[quote - 2] ?? "");
}

function readString(sql: string, quote: number, escapes: boolean): { body: string; end: number } {
  let body = "";
  let i = quote + 1;
  while (i < sql.length) {
    if (escapes && sql[i] === "\\" && i + 1 < sql.length) {
      body += sql[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (sql[i] === "'" && sql[i + 1] === "'") {
      body += "'";
      i += 2;
      continue;
    }
    if (sql[i] === "'") return { body, end: i + 1 };
    body += sql[i] ?? "";
    i += 1;
  }
  return { body, end: i };
}

function sqlForStatements(sql: string): string {
  let out = "";
  let i = 0;
  let forward = true;
  let executedDollar: string | undefined;
  // DO [ LANGUAGE name ] code. The body is a string literal and it runs
  // (https://www.postgresql.org/docs/current/sql-do.html).
  let pendingDo = false;
  // Set only when a backtick-quoted identifier is read as code. MySQL uses that
  // quoting, and then a backslash escapes a quote in an ordinary string
  // (https://dev.mysql.com/doc/refman/8.4/en/string-literals.html). A backtick
  // inside a comment, a dollar quote, or a double-quoted identifier does not.
  let mysqlEscapes = false;
  const write = (text: string, keep: boolean) => {
    for (const ch of text) out += keep && forward ? ch : ch === "\n" ? "\n" : " ";
  };
  const blankTo = (end: number) => {
    write(sql.slice(i, end), false);
    i = end;
  };
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if (ch === "-" && next === "-" && /[\s]/.test(sql[i + 2] ?? "")) {
      // MySQL starts a -- comment only when a space follows the dashes
      // (https://dev.mysql.com/doc/refman/8.4/en/comments.html). `--`authors`` is an identifier.
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? sql.length : nl;
      const marker = /^--\s*(?:migrate:(up|down)|\+goose\s+(up|down))\b/i.exec(sql.slice(i, end));
      if (marker) forward = (marker[1] ?? marker[2] ?? "").toLowerCase() !== "down";
      blankTo(end);
      continue;
    }
    if (ch === "#") {
      // MySQL # comments run to the end of the line (https://dev.mysql.com/doc/refman/8.4/en/comments.html).
      const nl = sql.indexOf("\n", i);
      blankTo(nl === -1 ? sql.length : nl);
      continue;
    }
    if (ch === "[") {
      // A bracket-quoted identifier (https://learn.microsoft.com/en-us/sql/t-sql/language-elements/delimited-identifiers-transact-sql).
      // A backtick inside it is not a MySQL identifier quote.
      let end = i + 1;
      while (end < sql.length) {
        if (sql[end] === "]" && sql[end + 1] === "]") {
          end += 2;
          continue;
        }
        if (sql[end] === "]") {
          end += 1;
          break;
        }
        end += 1;
      }
      write(sql.slice(i, end), true);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      // Block comments nest (https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-COMMENTS).
      let depth = 1;
      write(sql.slice(i, i + 2), false);
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          write(sql.slice(i, i + 2), false);
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          write(sql.slice(i, i + 2), false);
          i += 2;
          continue;
        }
        write(sql[i] ?? "", false);
        i += 1;
      }
      continue;
    }
    if (
      executedDollar &&
      sql.startsWith(executedDollar, i) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1] ?? ""))
    ) {
      blankTo(i + executedDollar.length);
      executedDollar = undefined;
      continue;
    }
    const dollar = dollarOpen(sql, i);
    if (dollar) {
      if (pendingDo) {
        pendingDo = false;
        executedDollar = dollar.tag;
        blankTo(dollar.end);
        continue;
      }
      const close = sql.indexOf(dollar.tag, dollar.end);
      blankTo(close === -1 ? sql.length : close + dollar.tag.length);
      continue;
    }
    if (ch === "'") {
      const escapes = escapeStringAt(sql, i) || mysqlEscapes;
      if (pendingDo) {
        const body = readString(sql, i, escapes);
        out += sqlForStatements(body.body);
        i = body.end;
        pendingDo = false;
        continue;
      }
      const end = readString(sql, i, escapes).end;
      blankTo(end);
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let end = i + 1;
      while (end < sql.length) {
        if (sql[end] === quote && sql[end + 1] === quote) {
          end += 2;
          continue;
        }
        if (sql[end] === quote) {
          end += 1;
          break;
        }
        end += 1;
      }
      write(sql.slice(i, end), true);
      if (quote === "`") mysqlEscapes = true;
      i = end;
      continue;
    }
    if (!executedDollar && keywordAt(sql, i, "DO")) {
      blankTo(i + 2);
      pendingDo = true;
      continue;
    }
    if (pendingDo && keywordAt(sql, i, "LANGUAGE")) {
      i += "LANGUAGE".length;
      while (/\s/.test(sql[i] ?? "")) i += 1;
      while (/[A-Za-z0-9_]/.test(sql[i] ?? "")) i += 1;
      continue;
    }
    write(ch, true);
    i += 1;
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
    if (isDownMigrationFile(filePath)) continue;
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
  const cleaned = sqlForStatements(sourceText);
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
