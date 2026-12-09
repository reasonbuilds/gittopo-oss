/**
 * Rules of one .gitignore file, read as gitignore(5) describes them
 * (https://git-scm.com/docs/gitignore, section "PATTERN FORMAT").
 */
export interface GitignoreRule {
  /** Folder of the .gitignore file, relative to the scanned root ("" for the root). */
  base: string;
  negated: boolean;
  directoryOnly: boolean;
  /** Matched against the path relative to `base`, or against the last name when not anchored. */
  regex: RegExp;
  anchored: boolean;
}

function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i--) backslashes++;
    if (backslashes % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function escapeRegex(char: string): string {
  return /[\\^$.*+?()[\]{}|/-]/.test(char) ? `\\${char}` : char;
}

/** Converts one wildcard pattern to a regular expression source, or null for an invalid pattern. */
function patternToRegex(pattern: string): string | null {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i] as string;
    if (char === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return null;
      out += escapeRegex(next);
      i += 2;
      continue;
    }
    if (char === "*") {
      let end = i;
      while (pattern[end] === "*") end++;
      const atStart = i === 0 || pattern[i - 1] === "/";
      const atEnd = end === pattern.length || pattern[end] === "/";
      if (end - i >= 2 && atStart && atEnd) {
        if (end === pattern.length) {
          out += ".*";
          i = end;
        } else {
          out += "(?:.*/)?";
          i = end + 1;
        }
        continue;
      }
      out += "[^/]*";
      i = end;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (char === "[") {
      let j = i + 1;
      if (pattern[j] === "!" || pattern[j] === "^") j++;
      if (pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j >= pattern.length) {
        out += "\\[";
        i++;
        continue;
      }
      let body = pattern.slice(i + 1, j);
      const negated = body.startsWith("!") || body.startsWith("^");
      if (negated) body = body.slice(1);
      const cls = body.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/\[/g, "\\[");
      out += negated ? `[^/${cls}]` : `[${cls}]`;
      i = j + 1;
      continue;
    }
    out += escapeRegex(char);
    i++;
  }
  return out;
}

export function parseGitignore(content: string, base: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = trimTrailingSpaces(rawLine);
    if (line === "" || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    const directoryOnly = line.endsWith("/") && !line.endsWith("\\/");
    if (directoryOnly) line = line.slice(0, -1);
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const source = patternToRegex(line);
    if (source === null) continue;
    rules.push({ base, negated, directoryOnly, regex: new RegExp(`^${source}$`), anchored });
  }
  return rules;
}

/**
 * True when the rules ignore `relPath` (relative to the scanned root). Rules are in reading order,
 * outer .gitignore files first, so the last rule that matches decides. The caller does not look
 * inside ignored folders, so a file in an ignored folder cannot be taken back by a later rule.
 */
export function isIgnored(rules: GitignoreRule[], relPath: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    let subject: string;
    if (rule.base === "") {
      subject = relPath;
    } else if (relPath.startsWith(`${rule.base}/`)) {
      subject = relPath.slice(rule.base.length + 1);
    } else {
      continue;
    }
    if (!rule.anchored) subject = subject.slice(subject.lastIndexOf("/") + 1);
    if (rule.regex.test(subject)) ignored = !rule.negated;
  }
  return ignored;
}
