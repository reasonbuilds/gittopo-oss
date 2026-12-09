import { readdir } from "node:fs/promises";
import path from "node:path";

const IGNORED_DIRS = new Set([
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

export function mapInputKind(relPath: string): "code" | "sql" | "prisma" | undefined {
  if (
    relPath
      .split("/")
      .slice(0, -1)
      .some((dir) => IGNORED_DIRS.has(dir))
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

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => compareLex(a.name, b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const rel = toPosixPath(path.relative(resolvedRoot, fullPath));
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
      }
    }
  }

  await walk(resolvedRoot);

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
  };
}
