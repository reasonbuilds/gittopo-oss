#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/packages" "$scratch/consumer"
pnpm -r --filter './packages/*' pack --pack-destination "$scratch/packages"
cd "$scratch/consumer"
npm init --yes >/dev/null
npm install ../packages/*.tgz

fixture="$root/fixtures/next-saas-demo"
bin=./node_modules/.bin
"$bin/gittopo" analyze "$fixture" --out graph.json
"$bin/gittopo" blast graph.json --changed lib/invoicing.ts --json >blast.json
"$bin/gittopo" check "$fixture" --json >check.json
"$bin/gittopo" score "$fixture" --json >score.json
"$bin/gittopo" context "$fixture" --out context.md

printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"package-test","version":"1"}}}' |
  "$bin/gittopo-mcp" --ir graph.json >initialize.json

node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseGraphIR } from "@gittopo/graph-ir";
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const manifest = (name) => json(`node_modules/@gittopo/${name}/package.json`);
for (const name of readdirSync("node_modules/@gittopo")) {
  const dir = path.join("node_modules/@gittopo", name);
  const pkg = manifest(name);
  assert.equal(pkg.publishConfig?.access, "public", pkg.name);
  assert(pkg.repository?.url && pkg.homepage && pkg.bugs?.url && pkg.engines?.node, pkg.name);
  assert(readFileSync(path.join(dir, "README.md"), "utf8").trim(), pkg.name);
  for (const file of readdirSync(path.join(dir, "dist"), { recursive: true })) {
    if (!file.endsWith(".map")) continue;
    const map = path.join(dir, "dist", file);
    for (const source of json(map).sources) {
      assert(existsSync(path.resolve(path.dirname(map), source)), `${map}: ${source}`);
    }
  }
}
const graph = parseGraphIR(json("graph.json"));
assert(graph.stats.totalFiles > 0);
assert.equal(graph.analyzerVersion, manifest("analyzer").version);
const { serverInfo } = json("initialize.json").result;
assert.equal(serverInfo.name, manifest("mcp-local").name);
assert.equal(serverInfo.version, manifest("mcp-local").version);
console.log(`Installed commands mapped ${graph.stats.totalFiles} files and started ${serverInfo.name} ${serverInfo.version}.`);
JS
