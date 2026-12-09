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

/** Character classes that git's wildmatch.c accepts inside brackets, such as [[:digit:]]. */
const NAMED_CLASSES: Record<string, string> = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\n\\r\\f\\v",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
};

function escapeClassChar(char: string): string {
  return /[\\\]\[^-]/.test(char) ? `\\${char}` : char;
}

/**
 * Reads a bracket expression that starts at `start`, following git's wildmatch.c: `!` or `^`
 * negates, a first `]` is literal, a backslash escapes, `a-z` is a range (a reversed range
 * matches nothing), and `[:name:]` is a named class. A slash never matches. Returns null for a
 * pattern that git treats as never matching: an unclosed bracket or an unknown class name.
 */
function bracketToRegex(pattern: string, start: number): { source: string; end: number } | null {
  let i = start + 1;
  const negated = pattern[i] === "!" || pattern[i] === "^";
  if (negated) i++;
  let body = "";
  let previous: string | null = null;
  let first = true;
  while (first || pattern[i] !== "]") {
    first = false;
    let char = pattern[i];
    if (char === undefined) return null;
    if (char === "\\") {
      i++;
      char = pattern[i];
      if (char === undefined) return null;
      body += escapeClassChar(char);
      previous = char;
    } else if (
      char === "-" &&
      previous !== null &&
      pattern[i + 1] !== undefined &&
      pattern[i + 1] !== "]"
    ) {
      i++;
      let high = pattern[i] as string;
      if (high === "\\") {
        i++;
        const escaped = pattern[i];
        if (escaped === undefined) return null;
        high = escaped;
      }
      if (previous <= high) body += `${escapeClassChar(previous)}-${escapeClassChar(high)}`;
      previous = null;
    } else if (char === "[" && pattern[i + 1] === ":") {
      const close = pattern.indexOf("]", i + 2);
      if (close === -1) return null;
      if (pattern[close - 1] !== ":" || close - 1 < i + 2) {
        body += escapeClassChar("[");
        previous = "[";
      } else {
        const named = NAMED_CLASSES[pattern.slice(i + 2, close - 1)];
        if (named === undefined) return null;
        body += named;
        i = close;
        previous = null;
      }
    } else {
      body += escapeClassChar(char);
      previous = char;
    }
    i++;
  }
  const source = negated ? `[^/${body}]` : body === "" ? "(?!)" : `(?!/)[${body}]`;
  return { source, end: i };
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
      const bracket = bracketToRegex(pattern, i);
      if (bracket === null) return null;
      out += bracket.source;
      i = bracket.end + 1;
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
    let regex: RegExp;
    try {
      regex = new RegExp(`^${source}$`);
    } catch {
      continue;
    }
    rules.push({ base, negated, directoryOnly, regex, anchored });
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
