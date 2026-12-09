# @gittopo/mcp-local

Give an MCP client local tools for exploring a GitTopo map and tracing the effect of a change. Configure the client to launch the installed `gittopo-mcp` command over standard input and output.

```json
{
  "command": "gittopo-mcp",
  "args": ["--dir", "/path/to/checkout"]
}
```

Replace the example path with your local checkout. To read a saved map instead, pass `--ir` followed by the path to the JSON file from `gittopo analyze`.

A saved map with the `local` owner marker never gets a public map link. Use the checkout to confirm the origin if the actual GitHub account is named `local`.

Git remote addresses do not say whether a repository is public. If you know your GitHub repository is public, add `--public-github` to include map links without an online lookup. For a folder, the server also checks that its origin is on github.com and matches the map. A matching public GitHub Actions event enables links automatically for a checkout. A folder inside another repository is mapped as a local folder, not as the whole repository.
