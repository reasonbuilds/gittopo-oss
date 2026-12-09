import { fileURLToPath } from "node:url";

function loadBinding(name) {
  const abi = { linux: "-gnu", win32: "-msvc", darwin: "" }[process.platform];
  if (abi === undefined || !["x64", "arm64"].includes(process.arch)) {
    throw new Error(`GitTopo does not include a parser for ${process.platform} ${process.arch}.`);
  }
  const file = `${name}.${process.platform}-${process.arch}${abi}.node`;
  const binding = { exports: {} };
  process.dlopen(binding, fileURLToPath(new URL(file, import.meta.url)));
  return binding.exports;
}

export const { parse, parseSync } = loadBinding("parser");
export const { ResolverFactory } = loadBinding("resolver");
