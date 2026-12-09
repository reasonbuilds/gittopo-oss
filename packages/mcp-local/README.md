# @gittopo/mcp-local

Give an MCP client local tools for exploring a GitTopo map and tracing the effect of a change. Configure the client to launch the installed `gittopo-mcp` command over standard input and output.

```json
{
  "command": "gittopo-mcp",
  "args": ["--dir", "/path/to/checkout"]
}
```

Replace the example path with your local checkout. To read a saved map instead, pass `--ir` followed by the path to the JSON file from `gittopo analyze`.
