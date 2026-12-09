# The GitTopo analyzer (packages/analyzer)

Build a map of the files, services and database tables in a local JavaScript or TypeScript repository. The analyzer reads the checkout without running its application.

It is not published. Use it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell. These steps build it in `~/gittopo-oss`, the documented location. If you build it in another folder, put that folder in place of `~/gittopo-oss` in every command below, or the commands stop with Node's MODULE_NOT_FOUND error.

```sh
git clone https://github.com/reasonbuilds/gittopo-oss.git ~/gittopo-oss
npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile
npx -y pnpm@12.26.0 --dir ~/gittopo-oss build
```

Then, in the folder you want to map, save this as `map.mjs` and run `node map.mjs`:

```js
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const analyzer = pathToFileURL(path.join(os.homedir(), "gittopo-oss/packages/analyzer/dist/index.js"));
const { analyzeRepository } = await import(analyzer.href);

const map = await analyzeRepository({
  rootDir: ".",
  owner: "your-name",
  name: "your-project",
  commitSha: "1234567",
});
console.log(map.stats);
```

Set `rootDir`, `owner`, `name` and `commitSha` to match the checkout you want to map.
