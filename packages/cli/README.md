# @gittopo/cli

Use the installed `gittopo` command to map a JavaScript or TypeScript checkout on your machine.

```sh
gittopo analyze . --out gittopo.graph.json
gittopo blast gittopo.graph.json --changed src/index.ts
gittopo check .
```

Replace `src/index.ts` with a file from your map. Run `gittopo --help` for all commands and options.
