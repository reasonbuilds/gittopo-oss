import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { type GitignoreRule, isIgnored, parseGitignore } from "./gitignore.js";

/** Folders of tools, builds and caches. They are skipped at the top of the scanned folder only. */
const TOP_LEVEL_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".output",
  "dist",
  "build",
  "out",
  ".turbo",
  "coverage",
  ".vercel",
  ".cache",
  ".pnpm-store",
  ".yarn",
  "vendor",
  "__pycache__",
  ".venv",
]);

/**
 * Skipped at every depth. Git keeps its own data in .git, and package managers install packages
 * into a node_modules folder inside each package of a workspace. Neither holds the project's code.
 */
const ALWAYS_IGNORED_DIRS = new Set([".git", "node_modules"]);

/**
 * Source: next 15.5.8 dist/build/get-babel-config-file.js. Next.js uses Babel instead of SWC when
 * one exists, and then its webpack builds (15.5.8 and 16.5.1) keep guarded imports on both
 * `typeof window` and `process.env.NEXT_RUNTIME`.
 */
export const BABEL_CONFIG_FILES = [
  ".babelrc",
  ".babelrc.json",
  ".babelrc.js",
  ".babelrc.mjs",
  ".babelrc.cjs",
  "babel.config.js",
  "babel.config.json",
  "babel.config.mjs",
  "babel.config.cjs",
];

const BABEL_CONFIG_NAMES: ReadonlySet<string> = new Set(BABEL_CONFIG_FILES);

/** Files a run reads for its settings, so they are not counted as files of other types. */
const SETTINGS_FILE_NAMES = new Set([".gitignore", "tsconfig.json"]);

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"]);

export interface ScannedRepository {
  codeFiles: string[];
  prismaFiles: string[];
  sqlFiles: string[];
  packageJsonFiles: string[];
  /** Babel config files in the scanned folders (Next.js then builds with Babel instead of SWC). */
  babelConfigFiles: string[];
  totalFilesDiscovered: number;
  truncated: boolean;
  droppedCodeFiles: number;
  /** Folders not read: listed in a .gitignore file, or a tool folder (the .git folder is not counted). */
  skippedFolders: number;
  /** Folders skipped because a .gitignore file lists them, not because of a fixed tool-folder name. */
  ignoredFolders: string[];
  /** Folders whose listing could not be opened. */
  unreadableFolders: string[];
  /** tsconfig.json files the scan could not open. Only names already in a directory listing are opened. */
  unreadableTsconfigs: string[];
  /** Directories whose tsconfig.json opened. Used so later lookups do not stat every folder again. */
  readableTsconfigDirs: string[];
  /** How many tsconfig.json files this scan tried to open. A missing name is not an attempt. */
  tsconfigOpenAttempts: number;
  /** Files and symbolic links listed in a .gitignore file. */
  ignoredFiles: number;
  /** Symbolic links, which are not followed because a link can lead back into its own folder without end. */
  skippedLinks: number;
  /**
   * Files that are not TypeScript, JavaScript, SQL or Prisma files, such as images or type
   * declaration files. package.json, tsconfig.json and .gitignore files are read and not counted.
   */
  otherTypeFiles: number;
}

export class UnreadableIgnoreFileError extends Error {
  readonly filePath: string;

  constructor(filePath: string) {
    super(
      `Cannot read ${filePath}. The ignore rules are unknown, so this run stopped and wrote no map.`,
    );
    this.name = "UnreadableIgnoreFileError";
    this.filePath = filePath;
  }
}

function isOpenError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EIO" ||
    code === "ELOOP" ||
    code === "EISDIR" ||
    code === "ENOTDIR"
  );
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(relPath: string): string {
  return relPath.split(path.sep).join("/");
}

export function isSupportedCodeFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return false;
  }
  const ext = path.extname(lower);
  return CODE_EXTENSIONS.has(ext);
}

function isIgnoredDirName(name: string, atTopLevel: boolean): boolean {
  return ALWAYS_IGNORED_DIRS.has(name) || (atTopLevel && TOP_LEVEL_IGNORED_DIRS.has(name));
}

export function mapInputKind(relPath: string): "code" | "sql" | "prisma" | undefined {
  if (
    relPath
      .split("/")
      .slice(0, -1)
      .some((dir, index) => isIgnoredDirName(dir, index === 0))
  )
    return undefined;
  if (relPath.endsWith(".sql")) return "sql";
  if (relPath.endsWith(".prisma")) return "prisma";
  return isSupportedCodeFile(relPath) ? "code" : undefined;
}

export async function scanRepositoryFiles(
  rootDir: string,
  maxFiles?: number,
): Promise<ScannedRepository> {
  if (maxFiles !== undefined && (!Number.isSafeInteger(maxFiles) || maxFiles < 0)) {
    throw new Error("maxFiles must be a non-negative whole number");
  }
  const resolvedRoot = path.resolve(rootDir);
  const codeFiles: string[] = [];
  const prismaFiles: string[] = [];
  const sqlFiles: string[] = [];
  const packageJsonFiles: string[] = [];
  const babelConfigFiles: string[] = [];

  let skippedFolders = 0;
  const ignoredFolders: string[] = [];
  const unreadableFolders: string[] = [];
  const unreadableTsconfigs: string[] = [];
  const readableTsconfigDirs: string[] = [];
  let tsconfigOpenAttempts = 0;
  let ignoredFiles = 0;
  let skippedLinks = 0;
  let otherTypeFiles = 0;

  async function readRules(currentDir: string, relDir: string): Promise<GitignoreRule[]> {
    const relFile = relDir === "" ? ".gitignore" : `${relDir}/.gitignore`;
    try {
      const content = await readFile(path.join(currentDir, ".gitignore"), "utf8");
      return parseGitignore(content, relDir);
    } catch (err) {
      if (isOpenError(err)) throw new UnreadableIgnoreFileError(relFile);
      throw err;
    }
  }

  async function noteTsconfig(fullPath: string, rel: string, relDir: string): Promise<void> {
    tsconfigOpenAttempts++;
    try {
      await readFile(fullPath);
      readableTsconfigDirs.push(relDir === "" ? "." : relDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      if (isOpenError(err)) unreadableTsconfigs.push(rel);
      else throw err;
    }
  }

  async function walk(currentDir: string, inheritedRules: GitignoreRule[]): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true }).catch((err: unknown) => {
      if (!isOpenError(err)) throw err;
      const rel = toPosixPath(path.relative(resolvedRoot, currentDir));
      unreadableFolders.push(rel === "" ? "." : rel);
      return undefined;
    });
    if (!entries) return;
    entries.sort((a, b) => compareLex(a.name, b.name));
    const relDir = toPosixPath(path.relative(resolvedRoot, currentDir));
    const hasGitignore = entries.some((e) => e.name === ".gitignore" && e.isFile());
    const rules = hasGitignore
      ? [...inheritedRules, ...(await readRules(currentDir, relDir))]
      : inheritedRules;

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const rel = toPosixPath(path.relative(resolvedRoot, fullPath));

      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        const fixedName = isIgnoredDirName(entry.name, relDir === "");
        const ignoredByFile = isIgnored(rules, rel, true);
        if (fixedName || ignoredByFile) {
          skippedFolders++;
          if (ignoredByFile) ignoredFolders.push(rel);
          continue;
        }
        await walk(fullPath, rules);
        continue;
      }

      if (isIgnored(rules, rel, false)) {
        ignoredFiles++;
        continue;
      }

      if (entry.name === "tsconfig.json") {
        await noteTsconfig(fullPath, rel, relDir);
      }

      if (entry.isSymbolicLink()) {
        skippedLinks++;
        continue;
      }

      if (!entry.isFile()) {
        otherTypeFiles++;
        continue;
      }

      const kind = mapInputKind(rel);
      if (BABEL_CONFIG_NAMES.has(entry.name)) babelConfigFiles.push(rel);
      if (entry.name === "package.json") {
        packageJsonFiles.push(rel);
      } else if (kind === "prisma") {
        prismaFiles.push(rel);
      } else if (kind === "sql") {
        sqlFiles.push(rel);
      } else if (kind === "code") {
        codeFiles.push(rel);
      } else if (!SETTINGS_FILE_NAMES.has(entry.name)) {
        otherTypeFiles++;
      }
    }
  }

  await walk(resolvedRoot, []);

  codeFiles.sort(compareLex);
  prismaFiles.sort(compareLex);
  sqlFiles.sort(compareLex);
  packageJsonFiles.sort(compareLex);
  babelConfigFiles.sort(compareLex);

  const totalFilesDiscovered = codeFiles.length + prismaFiles.length + sqlFiles.length;
  const droppedCodeFiles = maxFiles === undefined ? 0 : Math.max(0, codeFiles.length - maxFiles);
  if (maxFiles !== undefined && droppedCodeFiles > 0) codeFiles.length = maxFiles;

  return {
    codeFiles,
    prismaFiles,
    sqlFiles,
    packageJsonFiles,
    babelConfigFiles,
    totalFilesDiscovered,
    truncated: droppedCodeFiles > 0,
    droppedCodeFiles,
    skippedFolders,
    ignoredFolders: ignoredFolders.sort(compareLex),
    unreadableFolders: unreadableFolders.sort(compareLex),
    unreadableTsconfigs: unreadableTsconfigs.sort(compareLex),
    readableTsconfigDirs,
    tsconfigOpenAttempts,
    ignoredFiles,
    skippedLinks,
    otherTypeFiles,
  };
}
