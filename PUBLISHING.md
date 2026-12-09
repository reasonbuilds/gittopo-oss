# Publishing the GitTopo packages

## Nothing is published today

Nothing from this repository is on npm. Users build GitTopo from its source code with git and Node, as the [README](README.md#command-line-tool) shows.

The reason is npm's rule for publishing. On 2026-12-09 npm refused the first publish from the owner's account with HTTP 403 and this message: "Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages." npm's page [Requiring 2FA for package publishing and settings modification](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification) says: "All packages now require two-factor authentication (2FA) or a granular access tokens with bypass 2FA enabled for creating and publishing packages."

One step lifts the block, on npm's website: turn on two-factor authentication for the npm account that publishes, or make a granular access token with "Bypass two-factor authentication" turned on.

After the first publish, a separate change switches the one place in the code that holds the run command (`packages/graph-ir/src/install-command.ts`), the READMEs and the test that guards them to the commands that run the published packages through npx. Until that change is merged, no text may tell users to run or install a GitTopo package from npm (a test enforces this).

## What gets published later

Two packages: gittopo (the command line tool) and gittopo-mcp (the tool server for coding agents).
Each holds the code of the workspace packages it uses (`@gittopo/cli` or `@gittopo/mcp-local`, with `@gittopo/analyzer` and `@gittopo/graph-ir`), built into one file by `scripts/bundle-command.mjs`. Outside packages such as the parser stay ordinary dependencies, with the exact versions the lock file holds. The build stops if code from an outside package would end up inside the file, so no outside licence ships inside it.

Nobody owns the npm name group `@gittopo`. The four `@gittopo/...` packages are private: they live in this repository, `gittopo-cloud` and the GitHub Action use them from here, and they are never published. The two published packages do not depend on any `@gittopo` package, and no text may tell a user to install one (a test enforces this).

All six packages in `packages/` keep the same version number, because the `-v` option of the command line tool prints the version of `@gittopo/analyzer` and the tool server reports the version of `@gittopo/mcp-local`.

## What npm asks for today

These points come from npm's documents, read on 2026-12-09. Check them again before each publish, because npm is changing them.

- Every publish, including the first one that creates a package, needs two-factor authentication or a granular access token with "Bypass two-factor authentication" turned on ([Requiring 2FA for package publishing](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification)).
- npm supports only granular access tokens. You make them on the npm website, not with the npm command ([About access tokens](https://docs.npmjs.com/about-access-tokens), [Creating and viewing access tokens](https://docs.npmjs.com/creating-and-viewing-access-tokens)).
- "Bypass two-factor authentication" is off by default when you make a token. With it off, a publish asks for the second sign-in step of the account. npm's pages describe a security key, such as Touch ID, Windows Hello or a hardware key, that you confirm in the browser page npm opens, or a one-time password from an authenticator app for accounts set up with one ([About two-factor authentication](https://docs.npmjs.com/about-two-factor-authentication), [Accessing npm using two-factor authentication](https://docs.npmjs.com/accessing-npm-using-2fa)). pnpm takes a one-time password from `--otp` or the `PNPM_CONFIG_OTP` variable, or asks for it. When the registry asks for a sign-in in the browser, pnpm prints the address and a QR code ([pnpm publish](https://pnpm.io/cli/publish)).
- Give the token "Read and write (publish and stage)" under "Packages and scopes".
- npm will remove publishing new versions directly with a granular access token in January 2027. npm asks users to move to a "stage only" token and `npm stage publish`, after which a maintainer with two-factor authentication approves each version ([About access tokens](https://docs.npmjs.com/about-access-tokens)). These steps use direct publishing and must be rewritten before then.

## Once, before the first publish

No npm organization is needed, because neither gittopo nor gittopo-mcp starts with `@gittopo`.

1. Lift npm's block: on the npm website, turn on two-factor authentication for the account, or make the token below with "Bypass two-factor authentication" turned on.
2. Sign in to npm on the machine that publishes, either with `npm login` or with a token. For a token: on the npm website, open your profile picture, then Access Tokens, then Generate New Token. Under "Packages and scopes", choose "Read and write (publish and stage)" and "All Packages". Choose an expiration date. Turn on "Bypass two-factor authentication" if the account has no two-factor authentication, or if the publish must run where nobody can confirm the second sign-in step. Put the token in your user npm settings file (`~/.npmrc`), never in this repository:

   ```
   //registry.npmjs.org/:_authToken=${NPM_TOKEN}
   ```

   Then set `NPM_TOKEN` in your shell.
3. `npm whoami` must print your npm account.

## Publish a version

1. Check out `main` at the commit to publish and bring it up to date with GitHub. `git status` must show no changes.
2. From the repository root, run:

   ```
   pnpm run release
   ```

   It installs the locked dependencies, builds, runs every test, packs gittopo and gittopo-mcp, installs them in a fresh folder and runs them there with no `@gittopo` package installed (`scripts/test-packages.sh`), checks the versions and that every `@gittopo` package is private (`scripts/check-release.mjs`), and then runs `pnpm -r --filter gittopo --filter gittopo-mcp publish`.
   pnpm publishes gittopo, then gittopo-mcp, and skips a package whose version is already on npm.
   pnpm checks that the checkout has no changes, that the branch is `main` and that `main` matches GitHub. Without a terminal it stops when a check fails. In a terminal it can ask "Do you want to continue?". Answer `n`, fix the checkout, and run the command again.
   While the build and the tests run, pnpm can print "Failed to replace env in config: ${NPM_TOKEN}". Only the publish step reads the token, so this warning does not matter.
3. Run `npm view gittopo version` and `npm view gittopo-mcp version`. Each prints the new version.
4. After the first publish only: make the separate change described at the top of this file.

## Make a new version

1. On a new branch, from the repository root, set all six packages in `packages/` to the same new version, format the files, and rebuild the Action, because the built Action holds the version of `@gittopo/analyzer`:

   ```
   pnpm -r --filter "./packages/*" exec npm version 0.1.1 --no-git-tag-version
   pnpm lint:fix
   pnpm install --frozen-lockfile --os linux,darwin,win32 --cpu x64,arm64 --libc glibc
   pnpm --filter @gittopo/action... build
   pnpm --filter @gittopo/action bundle
   ```

2. Commit the six `package.json` files and `action/runtime/dist`, open a pull request, merge it when its checks pass, then follow "Publish a version".

CI fails when the six versions differ, when an `@gittopo` package is not private, when gittopo or gittopo-mcp names an `@gittopo` package outside `devDependencies` or an outside package by a range, when one GitTopo package names another with anything other than `workspace:*`, or when `action/runtime/dist` does not match a fresh build.

## If a publish stops half-way

- Do not change a version and do not publish one package by hand.
- Fix the cause (for example the token or the second sign-in step), then run `pnpm run release` again from the same commit. pnpm skips the package that is already on npm and publishes the other.
- The two packages do not depend on each other. If only gittopo is on npm, `npm view gittopo-mcp version` fails with `E404` until the second run publishes it.
- If a published package is broken, npm never accepts the same name and version again ([npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish)). Make a new version and publish both packages. Then mark the broken version of each, for example `npm deprecate gittopo@0.1.0 "Broken release. Use 0.1.1."`.

## Never

- Never publish an `@gittopo/...` package. They are private, so npm and pnpm refuse to publish them.
- Never run `npm publish` inside a package folder. It skips the build, the tests and the checks of `pnpm run release`. The `prepublishOnly` check of gittopo and gittopo-mcp stops it.
- Never publish without a build. `pnpm run release` builds first, and the `prepublishOnly` check stops a package whose built file is missing.
- Never give the packages different versions.
