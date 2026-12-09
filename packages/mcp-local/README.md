# The GitTopo tool server (packages/mcp-local)

Give an MCP client local tools for exploring a GitTopo map and tracing the effect of a change. The server answers over standard input and output. GitTopo is not on npm yet, so you run it from a build of this repository. You need Node.js 22.12 or newer and git, in a bash or zsh shell.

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

For a client that reads a JSON config, start the server through `sh`, because a config file does not expand `~`:

```json
{
  "command": "sh",
  "args": ["-c", "exec node ~/gittopo-oss/packages/mcp-local/dist/bin.js --dir ."]
}
```

The server reads every code file in the folder. To read only the first files, add `--max-files` followed by a whole number, for example `--max-files 100`. Zero keeps no code files. The option cannot be used with `--ir`, because a saved map is not scanned again.

Whenever code files were dropped, every answer includes a `fileLimitNotice` such as `File limit: 7 code files dropped.`. A saved map that was cut before the count was recorded says the count is not recorded. A pull request comparison adds `baseFileLimitNotice` when the older map was cut too. The notice stays in the answer even when a long answer is shortened.

To read a saved map instead, pass `--ir` followed by the path to the JSON file from `node ~/gittopo-oss/packages/cli/dist/cli.js analyze`. The [repository README](../../README.md#mcp-setup-for-coding-agents) shows the configs for other clients.

A saved map with the `local` owner marker never gets a public map link. Use the checkout to confirm the origin if the actual GitHub account is named `local`.

Git remote addresses do not say whether a repository is public. If you know your GitHub repository is public, add `--public-github` to include map links without an online lookup. For a folder, the server also checks that its origin is on github.com and matches the map. A matching public GitHub Actions event enables links automatically for a checkout. A folder inside another repository is mapped as a local folder, not as the whole repository.
