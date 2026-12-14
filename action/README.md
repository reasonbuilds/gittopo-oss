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

The step summary lists where client code imports server code, loads a server client directly, or uses a database table. GitTopo reads the source and does not run the build, so it cannot tell whether a build keeps that server code out of the browser. By default this does not fail the step. To fail when GitTopo finds any of them, even in a dry run, set `fail-on-leaks`:

```yaml
- uses: reasonbuilds/gittopo-oss/action@FULL_COMMIT_SHA
  with:
    fail-on-leaks: "true"
```

An import whose names the file uses only as types does not count, so it does not fail the step.
With `fail-on-leaks` on, a client file that uses server code fails the step even if no page uses that client file yet.
If `max-files` leaves code files out, those files are not checked, so a pass covers only the files that were read.
`true`, `True` and `TRUE` turn the input on; `false`, `False` and `FALSE` turn it off. Spaces around the value are ignored, and leaving it out or empty means `false`. Any other value, such as `yes`, `1`, only spaces or a typo, stops the run.

The summary shows up to ten pairs. When the gate fails, the step log shows every pair. To see them all locally with real file names and no upload, run the bundled Action from a GitTopo checkout:

```sh
INPUT_WORKING_DIRECTORY=/path/to/your/project INPUT_DRY_RUN=true INPUT_FAIL_ON_LEAKS=true INPUT_REDACT=false node action/runtime/dist/index.mjs
```

To send a GitTopo workspace token with the upload, store it as a GitHub secret and pass it to the optional `workspace-token` input:

```yaml
- uses: reasonbuilds/gittopo-oss/action@FULL_COMMIT_SHA
  with:
    workspace-token: ${{ secrets.GITTOPO_WORKSPACE_TOKEN }}
```

The Action sends the value in the `x-gittopo-workspace-token` header of the upload request only. It does not send the value to GitHub, in a dry run, or when the upload is skipped. It removes the value from its own environment before it starts any program, so `git` and other programs it starts do not receive it. It registers a valid value with GitHub's [`add-mask` command](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#masking-a-value-in-a-log) before it prints anything, and never writes it to an output, the step summary or `out-file`, or to a log line other than that masking command. If a server repeats the exact value in an error, the Action prints `[redacted]` instead. The Action hides only an exact repeat of the token. A changed form of it (upper case, URL-encoded, base64, or only a part of it) is not hidden by the Action. An empty or missing input sends no header. By default GitHub gives no secrets to pull requests from forks, so they send none. A private repository can turn on ["Send secrets to workflows from pull requests"](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#enabling-workflows-for-forks-of-private-repositories); then the secret reaches those runs and the header is sent as on any other run. Spaces around the value are removed; nothing else is changed. A value with a line break, another control character or a non-ASCII character is refused, and the message does not print it. If the server answers HTTP 431 or 494 (headers too large; [Vercel lists 494](https://vercel.com/docs/errors) for REQUEST_HEADER_TOO_LARGE), the Action says so, names the `workspace-token` input as a possible cause with its character count, and shows no part of it. Other answers to a large header, such as HTTP 400 or 413, or a closed connection, get the usual messages. This page only describes what the Action sends.

By default every code file is read. To cap the work, set `max-files` to a whole number, for example `max-files: 2000`. Code files are kept in alphabetical order and the rest are dropped; `0` keeps none. A value that is not a whole number, such as `3abc` or `1.9`, fails the step with `max-files must be a non-negative whole number` before anything is analyzed or uploaded.

When the current map is cut, the warning and step summary say how many code files were dropped. The `dropped-files` output gives that count. If a pull request base comparison drops files, the warning and summary explain that too, and `base-dropped-files` gives the base count. Each output is absent when no files were dropped from that map. Uploads follow the same rules as before. A saved partial map made by this version records that files were dropped, but not how many.

GitHub starts the file named in `action.yml` without installing packages. Commit the generated JavaScript and the parser and import resolver for each GitHub runner platform together.

To rebuild from the repository root:

```sh
pnpm install --frozen-lockfile --os linux,darwin,win32 --cpu x64,arm64 --libc glibc
pnpm --filter "{./action}..." build
pnpm --filter ./action bundle
```

The install flags fetch the locked native packages for GitHub's Linux, macOS and Windows runners. They are only needed when rebuilding the shipped files. Pull requests compare a fresh build with `action/runtime/dist` and run the checked-in Action on the demo without an install.

The bundle uses Oxc's portable JavaScript parser interface with the matching native library instead of its WebAssembly binding. Node loads the parser and resolver from beside the entry file, not from the repository being analyzed.
