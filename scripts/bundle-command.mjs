import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { build } from "esbuild";

const [entry, outfile] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const declared = new Set(Object.keys(manifest.dependencies ?? {}));
const imported = new Set();

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.12",
  metafile: true,
  logLevel: "warning",
  plugins: [
    {
      name: "outside-packages-stay-dependencies",
      setup(builder) {
        builder.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("@gittopo/") || isBuiltin(args.path)) return undefined;
          const parts = args.path.split("/");
          imported.add(args.path.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
          return { path: args.path, external: true };
        });
      },
    },
  ],
});

const problems = [];
for (const input of Object.keys(result.metafile.inputs)) {
  if (input.split(/[\\/]/).includes("node_modules")) {
    problems.push(
      `${input} is code from an outside package. Keep outside packages as dependencies.`,
    );
  }
}
for (const name of imported) {
  if (!declared.has(name))
    problems.push(`${manifest.name} imports ${name} but does not list it in dependencies.`);
}
for (const name of declared) {
  if (!imported.has(name))
    problems.push(
      `${manifest.name} lists ${name} in dependencies but its code does not import it.`,
    );
}
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(
  `${manifest.name}: bundled ${path.relative(process.cwd(), outfile)} with outside packages ${[...imported].sort().join(", ")}.`,
);
