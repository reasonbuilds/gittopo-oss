# Building the GitHub Action

GitHub starts the file named in `action.yml` without installing packages. Commit the generated JavaScript and the parser and import resolver for each GitHub runner platform together.

To rebuild from the repository root:

```sh
pnpm install --frozen-lockfile --os linux,darwin,win32 --cpu x64,arm64 --libc glibc
pnpm --filter @gittopo/action... build
pnpm --filter @gittopo/action bundle
```

The install flags fetch the locked native packages for GitHub's Linux, macOS and Windows runners. They are only needed when rebuilding the shipped files. Pull requests compare a fresh build with `action/runtime/dist` and run the checked-in Action on the demo without an install.

The bundle uses Oxc's portable JavaScript parser interface with the matching native library instead of its WebAssembly binding. Node loads the parser and resolver from beside the entry file, not from the repository being analyzed.
