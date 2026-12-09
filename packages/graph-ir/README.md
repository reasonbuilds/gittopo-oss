# @gittopo/graph-ir

Read and validate a GitTopo architecture map before you use it. This package also provides TypeScript types and functions for finding cycles and tracing which files a change affects.

```js
import { readFile } from "node:fs/promises";
import { parseGraphIR } from "@gittopo/graph-ir";

const map = parseGraphIR(JSON.parse(await readFile("gittopo.graph.json", "utf8")));
console.log(map.repo.name, map.stats.totalFiles);
```

Create the input file with `gittopo analyze`.
