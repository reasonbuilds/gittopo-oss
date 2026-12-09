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

GitHub starts the file named in `action.yml` without installing packages. Commit the generated JavaScript and the parser and import resolver for each GitHub runner platform together.

To rebuild from the repository root:

```sh
pnpm install --frozen-lockfile --os linux,darwin,win32 --cpu x64,arm64 --libc glibc
pnpm --filter @gittopo/action... build
pnpm --filter @gittopo/action bundle
```

The install flags fetch the locked native packages for GitHub's Linux, macOS and Windows runners. They are only needed when rebuilding the shipped files. Pull requests compare a fresh build with `action/runtime/dist` and run the checked-in Action on the demo without an install.

The bundle uses Oxc's portable JavaScript parser interface with the matching native library instead of its WebAssembly binding. Node loads the parser and resolver from beside the entry file, not from the repository being analyzed.
