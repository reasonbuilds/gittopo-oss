# @gittopo/cli

Use the installed `gittopo` command to map a JavaScript or TypeScript checkout on your machine.

```sh
gittopo analyze . --out gittopo.graph.json
gittopo blast gittopo.graph.json --changed src/index.ts
gittopo check .
```

Replace `src/index.ts` with a file from your map. Run `gittopo --help` for all commands and options.

Unless you pass `--branch` or GitHub's matching event identifies the default, the map's `defaultBranch` is what the clone last recorded for `origin/HEAD`. That name can match your checked-out branch. After a rename on the server, the old name can remain until you refresh the clone's recorded default. If that reference or its target is missing, the field is absent. GitTopo makes no network request to check.
