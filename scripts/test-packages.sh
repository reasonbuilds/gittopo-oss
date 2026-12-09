#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/packages" "$scratch/consumer"
pnpm -r --filter gittopo --filter gittopo-mcp pack --pack-destination "$scratch/packages"
cd "$scratch/consumer"
npm init --yes >/dev/null
npm install ../packages/*.tgz

fixture="$root/fixtures/next-saas-demo"
bin=./node_modules/.bin
"$bin/gittopo" --version >version.txt
"$bin/gittopo" analyze "$fixture" --out graph.json
"$bin/gittopo" blast graph.json --changed lib/invoicing.ts --json >blast.json
"$bin/gittopo" check "$fixture" --json >check.json
"$bin/gittopo" score "$fixture" --json >score.json
"$bin/gittopo" context "$fixture" --out context.md

printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"package-test","version":"1"}}}' |
  "$bin/gittopo-mcp" --ir graph.json >initialize.json

graph_ir="$root/packages/graph-ir/dist/index.js"
if command -v cygpath >/dev/null; then graph_ir=$(cygpath -m "$graph_ir"); fi
GITTOPO_GRAPH_IR="$graph_ir" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { parseGraphIR } = await import(pathToFileURL(process.env.GITTOPO_GRAPH_IR).href);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
assert(!existsSync("node_modules/@gittopo"), "no @gittopo package may be installed");
const versions = new Set();
for (const [name, bin] of [
  ["gittopo", "dist/cli.js"],
  ["gittopo-mcp", "dist/bin.js"],
]) {
  const dir = `node_modules/${name}`;
  const pkg = json(`${dir}/package.json`);
  versions.add(pkg.version);
  assert.equal(pkg.publishConfig?.access, "public", name);
  assert(pkg.repository?.url && pkg.homepage && pkg.bugs?.url && pkg.engines?.node, name);
  assert(readFileSync(`${dir}/README.md`, "utf8").trim(), name);
  assert(readFileSync(`${dir}/LICENSE`, "utf8").includes("MIT"), name);
  assert.deepEqual(Object.values(pkg.bin), [`./${bin}`], name);
  assert.deepEqual(readdirSync(`${dir}/dist`), [bin.slice("dist/".length)], name);
  for (const [dep, spec] of Object.entries(pkg.dependencies)) {
    assert(!dep.startsWith("@gittopo/"), `${name} depends on ${dep}`);
    assert.match(spec, /^\d+\.\d+\.\d+$/, `${name} depends on ${dep} ${spec}`);
  }
  assert(!readFileSync(`${dir}/package.json`, "utf8").includes("workspace:"), name);
}
assert.equal(versions.size, 1);
const [version] = versions;
assert.equal(readFileSync("version.txt", "utf8").trim(), version);
const graph = parseGraphIR(json("graph.json"));
assert(graph.stats.totalFiles > 0);
assert.equal(graph.analyzerVersion, version);
assert.equal(json("check.json").hasCycles, true);
assert.equal(typeof json("score.json").health.score, "number");
assert(readFileSync("context.md", "utf8").includes("<!-- gittopo-context:end -->"));
const { serverInfo } = json("initialize.json").result;
assert.equal(serverInfo.name, "gittopo");
assert.equal(serverInfo.version, version);
console.log(`Installed gittopo ${version} mapped ${graph.stats.totalFiles} files and gittopo-mcp started ${serverInfo.name} ${serverInfo.version}, with no @gittopo package installed.`);
JS
