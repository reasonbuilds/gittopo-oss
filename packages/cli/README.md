# The GitTopo command line tool (packages/cli)

Map a JavaScript or TypeScript checkout on your machine. GitTopo is not published yet, so you run it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.

Build it once in `~/gittopo-oss`, the documented location. If you build it in another folder, put that folder in place of `~/gittopo-oss` in every command below, or the commands stop with Node's MODULE_NOT_FOUND error.

```sh
git clone https://github.com/reasonbuilds/gittopo-oss.git ~/gittopo-oss
npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile
npx -y pnpm@12.26.0 --dir ~/gittopo-oss build
```

Then run it from the checkout you want to map:

```sh
node ~/gittopo-oss/packages/cli/dist/cli.js
node ~/gittopo-oss/packages/cli/dist/cli.js score . --json
node ~/gittopo-oss/packages/cli/dist/cli.js context . --out CLAUDE.md
node ~/gittopo-oss/packages/cli/dist/cli.js analyze . --out gittopo.graph.json
node ~/gittopo-oss/packages/cli/dist/cli.js blast gittopo.graph.json --changed src/index.ts
node ~/gittopo-oss/packages/cli/dist/cli.js check .
```

The first line alone is the same as `node ~/gittopo-oss/packages/cli/dist/cli.js score .`. If CLAUDE.md already exists, `context` adds a GitTopo section to it or updates that section, and keeps the rest of the file. Replace `src/index.ts` with a file from your map. Run `node ~/gittopo-oss/packages/cli/dist/cli.js --help` for all commands and options. The [repository README](../../README.md#command-line-tool) has the details.

Unless you pass `--branch` or GitHub's matching event identifies the default, the map's `defaultBranch` is what the clone last recorded for `origin/HEAD`. That name can match your checked-out branch. After a rename on the server, the old name can remain until you refresh the clone's recorded default. If that reference or its target is missing, the field is absent. GitTopo makes no network request to check.
