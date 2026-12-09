# The GitTopo map format (packages/graph-ir)

Read and validate a GitTopo architecture map before you use it. This folder also provides TypeScript types and functions for finding cycles and tracing which files a change affects.

It is not published. Use it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell. These steps build it in `~/gittopo-oss`, the documented location. If you build it in another folder, put that folder in place of `~/gittopo-oss` in every command below, or the commands stop with Node's MODULE_NOT_FOUND error.

```sh
git clone https://github.com/reasonbuilds/gittopo-oss.git ~/gittopo-oss
npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile
npx -y pnpm@12.26.0 --dir ~/gittopo-oss build
```

Create a map of your project from its folder:

```sh
node ~/gittopo-oss/packages/cli/dist/cli.js analyze . --out gittopo.graph.json
```

Then, in the same folder, save this as `read-map.mjs` and run `node read-map.mjs`:

```js
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const graphIr = pathToFileURL(path.join(os.homedir(), "gittopo-oss/packages/graph-ir/dist/index.js"));
const { parseGraphIR } = await import(graphIr.href);

const map = parseGraphIR(JSON.parse(await readFile("gittopo.graph.json", "utf8")));
console.log(map.repo.name, map.stats.totalFiles);
```
