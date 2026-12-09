import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const out = process.argv[2] ?? path.join(import.meta.dirname, "runtime/dist");
const fromAnalyzer = createRequire(import.meta.resolve("@gittopo/analyzer"));
const parser = fromAnalyzer.resolve("oxc-parser");
const resolver = fromAnalyzer.resolve("oxc-resolver");
await mkdir(out, { recursive: true });

await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ["src/main.ts"],
  outfile: path.join(out, "index.mjs"),
  platform: "node",
  target: "node24",
  format: "esm",
  bundle: true,
  plugins: [
    {
      name: "shipped-native-packages",
      setup(build) {
        build.onResolve({ filter: /^oxc-(parser|resolver)$/ }, ({ path: name }) => ({
          path: name === "oxc-parser" ? "./parser/index.js" : "./resolver.cjs",
          external: true,
        }));
      },
    },
  ],
});

await cp(path.dirname(parser), path.join(out, "parser"), {
  recursive: true,
  filter: (file) => !file.endsWith(".ts"),
});
await writeFile(path.join(out, "parser/package.json"), '{"type":"module"}\n');
await copyFile(resolver, path.join(out, "resolver.cjs"));

const targets = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-gnu",
  "linux-x64-gnu",
  "win32-arm64-msvc",
  "win32-x64-msvc",
];
for (const [kind, entry, directory] of [
  ["parser", parser, path.join(out, "parser")],
  ["resolver", resolver, out],
]) {
  const fromPackage = createRequire(entry);
  for (const target of targets) {
    const binding = fromPackage.resolve(`@oxc-${kind}/binding-${target}`);
    await copyFile(binding, path.join(directory, path.basename(binding)));
  }
}

const licenseFiles = [
  ["oxc-parser", path.resolve(path.dirname(parser), "../LICENSE")],
  ["oxc-resolver", path.join(path.dirname(resolver), "LICENSE")],
  ["zod", fileURLToPath(new URL("./LICENSE", import.meta.resolve("zod/package.json")))],
];
const licenses = await Promise.all(
  licenseFiles.map(async ([name, file]) => `${name}\n\n${await readFile(file, "utf8")}`),
);
await writeFile(path.join(out, "LICENSES.txt"), licenses.join("\n"));
