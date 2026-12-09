# Building the GitHub Action

For pull request analysis, give GitTopo the history it needs to compare the proposed changes with their common ancestor:

```yaml
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  - uses: reasonbuilds/gittopo-oss/action@FULL_COMMIT_SHA
```

Use this with `pull_request`. If history is missing, no changed files match the map, or the run has no pull request change list, `risk-level` is `unknown` and the step warns rather than guessing. The [repository README](../README.md) explains each risk level.

On `pull_request_target`, or when `pull_request` analyzes a plain folder or an unrelated checkout, the step writes the local counts and `risk-level=unknown` without uploading. Use the default `actions/checkout` ref and a working directory inside that checkout.

To send a GitTopo workspace token with the upload, store it as a GitHub secret and pass it to the optional `workspace-token` input:

```yaml
- uses: reasonbuilds/gittopo-oss/action@FULL_COMMIT_SHA
  with:
    workspace-token: ${{ secrets.GITTOPO_WORKSPACE_TOKEN }}
```

The Action sends the value in the `x-gittopo-workspace-token` header of the upload request only. It does not send the value to GitHub, in a dry run, or when the upload is skipped. It removes the value from the environment of every program it starts, such as `git`. It registers the value with GitHub's [`add-mask` command](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#masking-a-value-in-a-log) before it prints anything, and never writes it to an output, the step summary or `out-file`, or to a log line other than that masking command. If a server repeats the exact value in an error, the Action prints `[redacted]` instead. The Action hides only an exact repeat of the token. A changed form of it (upper case, URL-encoded, base64, or only a part of it) is not hidden by the Action. An empty or missing input sends no header. Pull requests from forks get no secrets from GitHub, so they send none. Spaces around the value are removed; nothing else is changed. A value with a line break, another control character or a non-ASCII character is refused, and the message does not print it. If the server answers HTTP 431 because the headers are too large, the Action says the `workspace-token` input is too long and shows no part of it. This page only describes what the Action sends.

GitHub starts the file named in `action.yml` without installing packages. Commit the generated JavaScript and the parser and import resolver for each GitHub runner platform together.

To rebuild from the repository root:

```sh
pnpm install --frozen-lockfile --os linux,darwin,win32 --cpu x64,arm64 --libc glibc
pnpm --filter @gittopo/action... build
pnpm --filter @gittopo/action bundle
```

The install flags fetch the locked native packages for GitHub's Linux, macOS and Windows runners. They are only needed when rebuilding the shipped files. Pull requests compare a fresh build with `action/runtime/dist` and run the checked-in Action on the demo without an install.

The bundle uses Oxc's portable JavaScript parser interface with the matching native library instead of its WebAssembly binding. Node loads the parser and resolver from beside the entry file, not from the repository being analyzed.
