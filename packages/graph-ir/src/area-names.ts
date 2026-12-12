import type { GraphDomain, GraphIR } from "./schema.js";

/**
 * Reads the two forms of area id. Before an area id carried its app it was
 * `domain:<area>`. With its app it is `domain:<app>:<area>`, where the app is
 * `main` for the root folder or the top folder and the app folder, such as
 * `apps:web`. An area name never holds a colon, so the area is the part after
 * the last colon in both forms.
 */
function idBody(domainId: string): string {
  return domainId.startsWith("domain:") ? domainId.slice("domain:".length) : domainId;
}

/** The area part of an area id: `billing` for `domain:billing` and for `domain:apps:web:billing`. */
export function areaNameFromId(domainId: string): string {
  const body = idBody(domainId);
  const colon = body.lastIndexOf(":");
  return colon === -1 ? body : body.slice(colon + 1);
}

/** The app part of an area id that carries one, such as `apps:web`. */
function appKeyFromId(domainId: string): string | undefined {
  const body = idBody(domainId);
  const colon = body.lastIndexOf(":");
  return colon === -1 ? undefined : body.slice(0, colon);
}

/**
 * How the root folder of a repository is named to a person. It holds a space, so no
 * app named after a folder can be shown the same way.
 */
const ROOT_FOLDER_NAME = "root folder";

/** The top folders whose folders are apps when an area id carries its app. */
const APP_ROOT_FOLDERS: ReadonlySet<string> = new Set(["apps", "packages", "services"]);

function folderSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "core";
}

/**
 * The app part that an area id with its app gives the file at this path: `apps:web`
 * for `apps/web/lib/a.ts`, `services:billing` for `services/billing/src/a.ts`, and
 * `main` for a file of the root folder such as `lib/a.ts` or `apps/a.ts`.
 */
export function appKeyOfFilePath(filePath: string): string {
  const parts = filePath.split("/");
  const root = parts[0] ?? "";
  const name = parts[1] ?? "";
  return APP_ROOT_FOLDERS.has(root) && name && parts.length > 2
    ? `${root}:${folderSlug(name)}`
    : "main";
}

function appKeyName(appKey: string, rootFolderOnly: boolean): string {
  if (appKey === "main") return rootFolderOnly ? ROOT_FOLDER_NAME : appKey;
  return appKey.replaceAll(":", "/");
}

/**
 * How an app is named to a person: `app:web` is `web` and `app:apps:web` is `apps/web`.
 * `app:main` is "root folder" when every file of that app is in the root folder, and
 * "main" otherwise: a map whose area ids do not carry their app also puts the folders
 * apps/main, packages/main and services/* into that app.
 */
export function appDisplayName(appId: string, rootFolderOnly: boolean): string {
  return appKeyName(appId.replace(/^app:/, ""), rootFolderOnly);
}

/**
 * Whether the map shows that every file of the app `app:main` is in the root folder:
 * by area ids that carry the app `main`, or by file paths when the map has them.
 */
export function rootAppHoldsOnlyRootFiles(ir: GraphIR): boolean {
  return ir.nodes.every((node) => {
    if ((node.appId ?? "app:main") !== "app:main") return true;
    if (node.kind === "db_table" || node.kind === "external_sdk") return true;
    if (node.domainId && appKeyFromId(node.domainId) === "main") return true;
    return (
      !ir.redacted && node.filePath !== undefined && appKeyOfFilePath(node.filePath) === "main"
    );
  });
}

/**
 * The name to show for each area of a map. An area whose name is unique in the
 * map is shown by that name. An area whose name another area also has is shown
 * with its app, such as "Billing (apps/web)". If that still repeats, the area id
 * is shown with the name.
 */
export function areaDisplayNames(domains: readonly GraphDomain[]): Map<string, string> {
  const nameCounts = countBy(domains.map((domain) => domain.label.toLowerCase()));
  const names = new Map<string, string>();
  for (const domain of domains) {
    if (nameCounts.get(domain.label.toLowerCase()) === 1) {
      names.set(domain.id, domain.label);
      continue;
    }
    const appKey = appKeyFromId(domain.id);
    const app = appKey
      ? appKeyName(appKey, true)
      : domain.appId
        ? appDisplayName(domain.appId, false)
        : undefined;
    names.set(domain.id, app ? `${domain.label} (${app})` : domain.label);
  }
  const shownCounts = countBy([...names.values()].map((name) => name.toLowerCase()));
  for (const domain of domains) {
    const shown = names.get(domain.id) ?? domain.label;
    if ((shownCounts.get(shown.toLowerCase()) ?? 0) > 1) {
      names.set(domain.id, `${domain.label} (${domain.id})`);
    }
  }
  return names;
}

/** The shown name of one area id, also for an id the map lists no area for. */
export function areaDisplayName(names: ReadonlyMap<string, string>, domainId: string): string {
  return names.get(domainId) ?? areaNameFromId(domainId);
}

function countBy(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
