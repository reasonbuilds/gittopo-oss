import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const publishing = args.includes("--publish");
const root = path.resolve(
  args.find((arg) => arg !== "--publish") ?? path.join(import.meta.dirname, ".."),
);

const manifests = readdirSync(path.join(root, "packages"))
  .map((dir) => path.join(root, "packages", dir, "package.json"))
  .filter((file) => existsSync(file))
  .map((file) => JSON.parse(readFileSync(file, "utf8")));
const names = new Set(manifests.map((manifest) => manifest.name));
const published = manifests.filter((manifest) => manifest.private !== true);
const problems = [];

const versions = new Set(manifests.map((manifest) => manifest.version));
if (versions.size !== 1) {
  const found = manifests.map((manifest) => `${manifest.name}@${manifest.version}`).join(", ");
  problems.push(
    `GitTopo packages must share one version, because gittopo and gittopo-mcp ship the code of the others and gittopo -v prints the analyzer's version. Found: ${found}.`,
  );
}

for (const manifest of manifests) {
  if (manifest.name.startsWith("@gittopo/") && manifest.private !== true) {
    problems.push(
      `${manifest.name} must be private. Nobody owns the name group @gittopo on the registry, so no @gittopo package may be published.`,
    );
  }
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [dep, spec] of Object.entries(manifest[field] ?? {})) {
      if (names.has(dep) && manifest.private !== true) {
        problems.push(
          `${manifest.name} lists ${dep} in ${field}. A published package must carry that code in its bundle, with ${dep} only in devDependencies.`,
        );
      } else if (names.has(dep) && spec !== "workspace:*") {
        problems.push(`${manifest.name} depends on ${dep} "${spec}". Use "workspace:*".`);
      } else if (!names.has(dep) && manifest.private !== true && !/^\d+\.\d+\.\d+$/.test(spec)) {
        problems.push(
          `${manifest.name} depends on ${dep} "${spec}". A published package names the exact version the lock file holds.`,
        );
      }
    }
  }
  for (const [dep, spec] of Object.entries(manifest.devDependencies ?? {})) {
    if (names.has(dep) && spec !== "workspace:*") {
      problems.push(`${manifest.name} depends on ${dep} "${spec}". Use "workspace:*".`);
    }
  }
}

if (publishing) {
  if (!process.env.npm_config_user_agent?.startsWith("pnpm/")) {
    problems.push(
      "Publish with pnpm run release from the repository root, which builds, tests and checks the packages first.",
    );
  }
  const own = JSON.parse(readFileSync("package.json", "utf8"));
  const entries = [
    ...Object.values(own.bin ?? {}),
    ...Object.values(own.exports ?? {}).flatMap((entry) => Object.values(entry)),
  ];
  for (const file of entries) {
    if (!existsSync(file)) {
      problems.push(
        `${own.name}: ${file} is missing. Run pnpm run release from the repository root, which builds before it publishes.`,
      );
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error("See PUBLISHING.md.");
  process.exit(1);
}
console.log(
  `${manifests.length} packages share version ${[...versions][0]}. pnpm run release would publish: ${published.map((manifest) => manifest.name).join(", ")}.`,
);
