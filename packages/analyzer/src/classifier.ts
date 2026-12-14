import path from "node:path";
import {
  type ArchLane,
  type GraphDomain,
  type GraphNode,
  type NodeKind,
  isServedByNextjs,
} from "@gittopo/graph-ir";
import type { ParsedModule } from "./types.js";

const UTILITY_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|\/)(utils?|helpers?|common|shared|constants?|types?|logger|logging|formatters?|cn)(\/|\.|$)/i,
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i,
];

const UI_UTILITY_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|\/)components\/ui\//i,
  /(^|\/)ui\/primitives?\//i,
];

const NEXT_APP_PAGE_RE = /(^|\/)app\/(?:.*\/)?page\.(?:t|j)sx?$/i;
const NEXT_APP_ROUTE_RE = /(^|\/)app\/(?:.*\/)?route\.(?:t|j)sx?$/i;
const NEXT_APP_LAYOUT_RE =
  /(^|\/)app\/(?:.*\/)?(?:layout|loading|error|not-found|template)\.(?:t|j)sx?$/i;
const NEXT_PAGES_API_RE = /(^|\/)pages\/api\/.*\.(?:t|j)sx?$/i;
const NEXT_PAGES_ROUTE_RE = /(^|\/)pages\/(?!api\/|_app\.|_document\.|_error\.).*\.(?:t|j)sx?$/i;
const MIDDLEWARE_RE = /(^|\/)(?:middleware|proxy)\.(?:t|j)s$/i;
const DATA_PATH_RE = /(^|\/)(?:db|database|prisma|drizzle)\//i;
const PRISMA_FILE_RE = /(^|\/)prisma\.(?:t|j)s$/i;
const SERVICE_PATH_RE = /(^|\/)(?:services?|lib|server|domain|core|api)\//i;
const COMPONENT_PATH_RE = /(^|\/)components\//i;

export interface FileClassification {
  kind: NodeKind;
  lane: ArchLane;
  label: string;
  appId: string;
  domainId: string;
  isUtility?: boolean;
  testFile?: boolean;
  apiRoutePattern?: string;
}

const TEST_FILE_NAME_RE = /^.+\.(?:test|spec)\.[^/]+$/;

/**
 * A test file is named *.test.* or *.spec.*, or sits in a __tests__ folder, unless Next.js serves
 * it. What Next.js serves is the one rule isServedByNextjs in @gittopo/graph-ir, which the
 * testMaterial mark and the client-to-server check use too: its routing files, route handlers,
 * every file under pages/ (pages/api included) and its metadata files, outside a test app. So a
 * test kept under pages/, such as pages/about.test.js, stays a served route, while a pages folder
 * that itself sits in a __tests__ folder is a test app.
 */
export function isTestFilePath(filePath: string): boolean {
  const segments = filePath.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  const inTestsFolder = segments.slice(0, -1).includes("__tests__");
  if (!TEST_FILE_NAME_RE.test(fileName) && !inTestsFolder) return false;
  return !isServedByNextjs(filePath);
}

function slugify(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "core";
}

export function formatDomainLabel(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function stripExtension(fileName: string): string {
  return fileName.replace(/\.(?:[cm]?[tj]sx?)$/i, "");
}

function deriveAppAndInnerPath(filePath: string): {
  appId: string;
  monorepoPackage: string | null;
  innerPath: string;
} {
  const parts = filePath.split("/");
  if ((parts[0] === "apps" || parts[0] === "packages") && parts[1]) {
    const pkgSlug = slugify(parts[1]);
    const rest = parts.slice(2).join("/");
    return {
      appId: `app:${pkgSlug}`,
      monorepoPackage: parts[0] === "packages" ? pkgSlug : null,
      innerPath: rest.replace(/^src\//, ""),
    };
  }
  return {
    appId: "app:main",
    monorepoPackage: null,
    innerPath: filePath.replace(/^src\//, ""),
  };
}

export function extractApiRoutePattern(filePath: string): string | undefined {
  const appMatch = filePath.match(/(?:^|\/)app\/(.*\/)?route\.(?:t|j)sx?$/i);
  if (appMatch) {
    const segments = (appMatch[1] ?? "")
      .split("/")
      .filter((seg) => seg.length > 0 && !(seg.startsWith("(") && seg.endsWith(")")));
    const joined = segments.join("/");
    return joined ? `/${joined}` : "/";
  }

  const pagesMatch = filePath.match(/(?:^|\/)pages\/(api\/.+)\.(?:t|j)sx?$/i);
  if (pagesMatch?.[1]) {
    const cleaned = pagesMatch[1].replace(/\/index$/i, "");
    return `/${cleaned}`;
  }

  return undefined;
}

export function matchApiRouteUrl(fetchPath: string, routePattern: string): boolean {
  const normFetch = fetchPath.replace(/\/+$/, "") || "/";
  const normPattern = routePattern.replace(/\/+$/, "") || "/";

  if (normFetch === normPattern) {
    return true;
  }

  const fetchSegs = normFetch.split("/").filter(Boolean);
  const patternSegs = normPattern.split("/").filter(Boolean);

  let fi = 0;
  let pi = 0;
  while (pi < patternSegs.length) {
    const pSeg = patternSegs[pi] ?? "";
    // Optional catch-all [[...slug]] or catch-all [...slug]
    if (pSeg.startsWith("[[...") && pSeg.endsWith("]]")) {
      return true;
    }
    if (pSeg.startsWith("[...") && pSeg.endsWith("]")) {
      return fi < fetchSegs.length;
    }

    const fSeg = fetchSegs[fi];
    if (fSeg === undefined) {
      return false;
    }

    if (pSeg.startsWith("[") && pSeg.endsWith("]")) {
      fi += 1;
      pi += 1;
      continue;
    }

    if (fSeg === pSeg) {
      fi += 1;
      pi += 1;
      continue;
    }

    return false;
  }

  return fi === fetchSegs.length;
}

function deriveDomainSlug(
  innerPath: string,
  monorepoPackage: string | null,
  isUtility: boolean,
): string {
  const parts = innerPath.split("/").filter(Boolean);
  const first = parts[0] ?? "";

  // Monorepo library packages (e.g. packages/graph-ir/src/...) group cleanly by package name
  if (
    monorepoPackage &&
    first !== "app" &&
    first !== "pages" &&
    first !== "features" &&
    first !== "modules"
  ) {
    return monorepoPackage;
  }

  if (first === "app") {
    const rest = parts.slice(1).filter((s) => !(s.startsWith("(") && s.endsWith(")")));
    if (rest[0] === "api") {
      const seg = rest[1];
      if (seg && !/^route\.(t|j)sx?$/i.test(seg)) {
        return slugify(seg.replace(/^\[+|\]+$/g, ""));
      }
      return "api";
    }
    if (rest[0] === "actions" && rest[1]) {
      return slugify(stripExtension(rest[1]));
    }
    const seg = rest[0];
    if (seg && !/^(page|layout|route|loading|error|template)\.(t|j)sx?$/i.test(seg)) {
      return slugify(seg.replace(/^\[+|\]+$/g, ""));
    }
    return "core";
  }

  if (first === "pages") {
    if (parts[1] === "api" && parts[2]) {
      return slugify(stripExtension(parts[2]));
    }
    if (parts[1]) {
      return slugify(stripExtension(parts[1]));
    }
    return "core";
  }

  if ((first === "features" || first === "modules" || first === "domains") && parts[1]) {
    return slugify(stripExtension(parts[1]));
  }

  if (first === "components") {
    if (parts[1] === "ui") return "shared";
    if (parts.length >= 3 && parts[1]) {
      return slugify(parts[1]);
    }
    return "ui";
  }

  if (first === "db" || first === "database" || first === "prisma" || first === "drizzle") {
    return "data";
  }

  if (first === "lib" || first === "services" || first === "server") {
    if (isUtility) return "shared";
    if (parts[1]) {
      const stem = stripExtension(parts[1]);
      if (stem === "index") return "shared";
      if (stem === "prisma" || stem === "db" || stem === "database") return "data";
      return slugify(stem);
    }
    return "core";
  }

  if (isUtility) {
    return "shared";
  }

  if (parts.length >= 2 && first) {
    return slugify(first);
  }

  return "core";
}

function buildNodeLabel(filePath: string, kind: NodeKind): string {
  const parts = filePath.split("/");
  const base = parts[parts.length - 1] ?? filePath;

  if (kind === "route" || kind === "api_route") {
    const appIdx = parts.lastIndexOf("app");
    if (appIdx !== -1 && appIdx < parts.length - 1) {
      return parts.slice(appIdx + 1).join("/");
    }
    const pagesIdx = parts.lastIndexOf("pages");
    if (pagesIdx !== -1 && pagesIdx < parts.length - 1) {
      return parts.slice(pagesIdx + 1).join("/");
    }
  }

  if (/^index\.(?:[cm]?[tj]sx?)$/i.test(base) && parts.length >= 2) {
    const parent = parts[parts.length - 2];
    if (parent === "src" && parts.length >= 3) {
      return `${parts[parts.length - 3]}/src/${base}`;
    }
    return `${parent}/${base}`;
  }

  return base;
}

export function classifyCodeFile(mod: ParsedModule, isPureBarrel: boolean): FileClassification {
  const { filePath } = mod;
  const { appId, monorepoPackage, innerPath } = deriveAppAndInnerPath(filePath);

  let kind: NodeKind;
  let lane: ArchLane;
  let isUtility = false;
  let apiRoutePattern: string | undefined;

  if (NEXT_APP_ROUTE_RE.test(filePath) || NEXT_PAGES_API_RE.test(filePath)) {
    kind = "api_route";
    lane = "api";
    apiRoutePattern = extractApiRoutePattern(filePath);
  } else if (NEXT_APP_PAGE_RE.test(filePath) || NEXT_PAGES_ROUTE_RE.test(filePath)) {
    kind = "route";
    lane = "ui";
  } else if (mod.directive === "use_server" || mod.hasFunctionLevelUseServer) {
    kind = "server_action";
    lane = "api";
  } else if (isPureBarrel) {
    kind = "utility";
    lane = "domain";
    isUtility = true;
  } else if (UTILITY_PATH_PATTERNS.some((re) => re.test(filePath))) {
    kind = "utility";
    lane = UI_UTILITY_PATTERNS.some((re) => re.test(filePath)) ? "ui" : "domain";
    isUtility = true;
  } else if (
    mod.directive === "use_client" ||
    mod.hasJsx ||
    COMPONENT_PATH_RE.test(filePath) ||
    NEXT_APP_LAYOUT_RE.test(filePath) ||
    path.extname(filePath) === ".tsx" ||
    path.extname(filePath) === ".jsx"
  ) {
    kind = "component";
    lane = "ui";
  } else if (
    mod.drizzleTables.length > 0 ||
    DATA_PATH_RE.test(filePath) ||
    PRISMA_FILE_RE.test(filePath)
  ) {
    kind = "service";
    lane = "data";
  } else if (MIDDLEWARE_RE.test(filePath)) {
    kind = "service";
    lane = "api";
  } else if (SERVICE_PATH_RE.test(filePath) || mod.definedExports.length > 0) {
    kind = "service";
    lane = "domain";
  } else {
    kind = "file";
    lane = "domain";
  }

  const domainSlug = deriveDomainSlug(innerPath, monorepoPackage, isUtility);

  return {
    kind,
    lane,
    label: buildNodeLabel(filePath, kind),
    appId,
    domainId: `domain:${domainSlug}`,
    ...(isUtility ? { isUtility: true } : {}),
    ...(isTestFilePath(filePath) ? { testFile: true } : {}),
    ...(apiRoutePattern ? { apiRoutePattern } : {}),
  };
}

const LANE_TIEBREAK: Record<ArchLane, number> = {
  api: 4,
  domain: 3,
  ui: 2,
  data: 1,
  external: 0,
};

export function buildDomains(nodes: GraphNode[]): GraphDomain[] {
  const byDomain = new Map<
    string,
    {
      appId: string | undefined;
      laneCounts: Map<ArchLane, number>;
      nodeCount: number;
    }
  >();

  for (const node of nodes) {
    if (node.kind === "db_table" || node.kind === "external_sdk" || !node.domainId) {
      continue;
    }

    const bucket = byDomain.get(node.domainId) ?? {
      appId: node.appId,
      laneCounts: new Map<ArchLane, number>(),
      nodeCount: 0,
    };
    bucket.nodeCount += 1;
    bucket.laneCounts.set(node.lane, (bucket.laneCounts.get(node.lane) ?? 0) + 1);
    if (!bucket.appId && node.appId) {
      bucket.appId = node.appId;
    }
    byDomain.set(node.domainId, bucket);
  }

  const domains: GraphDomain[] = [];
  for (const [domainId, info] of byDomain) {
    let bestLane: ArchLane = "domain";
    let bestCount = -1;
    for (const [lane, count] of info.laneCounts) {
      if (
        count > bestCount ||
        (count === bestCount && LANE_TIEBREAK[lane] > LANE_TIEBREAK[bestLane])
      ) {
        bestLane = lane;
        bestCount = count;
      }
    }

    const slug = domainId.replace(/^domain:/, "");
    domains.push({
      id: domainId,
      label: formatDomainLabel(slug),
      ...(info.appId ? { appId: info.appId } : {}),
      lane: bestLane,
      nodeCount: info.nodeCount,
    });
  }

  return domains;
}
