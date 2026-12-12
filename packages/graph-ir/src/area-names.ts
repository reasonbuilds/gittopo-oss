import type { GraphDomain } from "./schema.js";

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

/**
 * How an app is named to a person: `app:web` is `web`, `app:apps:web` is `apps/web`,
 * and `app:main`, the root folder of the repository, is "root folder".
 */
export function appDisplayName(appId: string): string {
  const key = appId.replace(/^app:/, "");
  return key === "main" ? ROOT_FOLDER_NAME : key.replaceAll(":", "/");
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
    const app = appKeyFromId(domain.id) ?? domain.appId;
    names.set(domain.id, app ? `${domain.label} (${appDisplayName(app)})` : domain.label);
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
