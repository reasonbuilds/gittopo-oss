# The gittopo-mcp package (packages/gittopo-mcp)

This folder builds the local GitTopo tool server into one file for a later publish on npm. Nothing is published today ([PUBLISHING.md](../../PUBLISHING.md) says why), so run the server from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.

Build it once in `~/gittopo-oss`, the documented location. If you build it in another folder, put that folder in place of `~/gittopo-oss` in every command below, or the commands stop with Node's MODULE_NOT_FOUND error.

```sh
git clone https://github.com/reasonbuilds/gittopo-oss.git ~/gittopo-oss
npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile
npx -y pnpm@12.26.0 --dir ~/gittopo-oss build
```

Then add it to Claude Code from the checkout you want to explore:

```sh
claude mcp add gittopo -- node ~/gittopo-oss/packages/mcp-local/dist/bin.js --dir .
```

To read a saved map instead, pass `--ir` followed by the path to the JSON file from `node ~/gittopo-oss/packages/cli/dist/cli.js analyze`.
