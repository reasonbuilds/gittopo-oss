# GitTopo

**Explore a codebase as a map, follow connections between files, and see what a pull request affects.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/reasonbuilds/gittopo-oss/actions/workflows/ci.yml/badge.svg)](https://github.com/reasonbuilds/gittopo-oss/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![GraphIR v1](https://img.shields.io/badge/GraphIR-v1-6366f1.svg)](packages/graph-ir)

GitTopo turns any TypeScript, JavaScript, or Next.js repository into a deterministic architectural map you can zoom like Google Maps, query from AI coding agents over MCP, and diff on every pull request—without uploading a single line of private source code.

- **Source-based connections:** GitTopo reads source files. A database query link is certain when the code shows which client and table it uses. A likely link reaches the code that makes the client but has a step GitTopo cannot prove. A matching table name or a table import alone gives no query link.
- **Google-Maps semantic zoom (`L0`–`L3`):** Enforces a hard `<= 150` mounted node budget. When a map is read, a file is set aside as a shared helper only when its path is named like one (`utils`, `helpers`, `common`, `shared`, `constants`, `types`, `logger`, `logging`, `formatters`, `cn`, `components/ui`, or `ui/primitives`) and at least 8 files link to it at run time, or 5% of the code files, whichever is larger. A link that imports types only does not count. That floor is the gravity-sink floor already used by the scorer. A stored helper mark or a folder name alone does not hide a file. `env` is not a helper name. Change impact still follows a path through a helper.
- **Deterministic PR blast radius & cycle detection:** N-hop upstream/downstream BFS impact analysis and Tarjan SCC circular dependency checks run locally, in CI, or on GitHub PRs.
- **Zero-trust private CI:** Run the MIT GitHub Action inside your own runner—`0 bytes` of source code leave your environment, and only sanitized `GraphIR` metadata is uploaded via short-lived GitHub OIDC.

---

## Instant URL-Swap Demo

Swap `github.com` for **`gittopo.com`** on any public repository or pull request:

| GitHub URL | GitTopo Interactive Map |
| --- | --- |
| `github.com/dubinc/dub` | **`gittopo.com/dubinc/dub`** |
| `github.com/vercel/ai` | **`gittopo.com/vercel/ai`** |
| `github.com/owner/repo/pull/123` | **`gittopo.com/owner/repo/pull/123`** |

Add a live architecture map badge to your README:

```markdown
[![Architecture Map](https://gittopo.com/api/badge/<owner>/<repo>)](https://gittopo.com/<owner>/<repo>)
```

---

## Command Line Tool

For Prisma, the map follows a [client import](https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/generating-prisma-client) to a model in the schema. This includes [custom model methods](https://www.prisma.io/docs/orm/prisma-client/client-extensions/model) and the client passed to an [interactive transaction](https://www.prisma.io/docs/orm/prisma-client/queries/transactions#interactive-transactions). If a cache or helper can supply another value, a trace to the client constructor can support a likely link, not a proven one. Likely links count toward scores and change risk. Reports say when a result uses one.

Some real Prisma client forms give no link yet: a helper that makes the client once and keeps it in a module variable, a client read from a field of a class instance outside its class, a client wrapped in a `Proxy`, a helper that passes the client to a callback, a client taken from a parameter default, and a client imported from the `edge`, `default` or `wasm` entry of a generated `prisma-client-js` folder. The analysis report counts each such call as a possible database call without a table link.

For Drizzle, GitTopo distinguishes [defining a table](https://orm.drizzle.team/docs/sql-schema-declaration) from passing it to a [select](https://orm.drizzle.team/docs/select), [join](https://orm.drizzle.team/docs/joins), [count](https://orm.drizzle.team/docs/query-utils), [insert](https://orm.drizzle.team/docs/insert), [update](https://orm.drizzle.team/docs/update), or [delete](https://orm.drizzle.team/docs/delete) on a traced client. A [relational query](https://orm.drizzle.team/docs/relations-v1-v2) such as `db.query.users.findMany()` links to the table stored under `users` in the `schema` option given to `drizzle()`. A schema built by spreading schema modules, `{ ...schema1, ...schema2 }`, including that object kept in a variable, links the same way. A later key wins when that later value is proven. A schema chosen by a branch links every table that key can name, and each of those links is likely. A later spread that cannot be resolved makes an earlier key likely, not certain. Drizzle documents that spread for a schema split into files ([changelog](https://github.com/drizzle-team/drizzle-orm/blob/main/changelogs/drizzle-orm/0.26.0.md)). A schema that could be another value makes the link likely. Without a `schema` option, the call counts as a possible database call without a table link. Displaying a table or using its type is not a query. The analysis report counts recognized calls it could not link, including [Prisma raw queries](https://www.prisma.io/docs/orm/prisma-client/using-raw-sql/raw-queries) and [Drizzle raw queries](https://orm.drizzle.team/docs/goodies). It does not guess a table from raw SQL, or a database client from a type annotation.

Table relations come from the Prisma schema, Drizzle `.references()` and SQL files. A Prisma schema [split into several files](https://www.prisma.io/docs/orm/prisma-schema/overview/location#multi-file-prisma-schema) is read as one: a relation finds its model in the same file, else in the nearest folder above that defines a model of that name, and never outside the nearest `prisma` folder that contains the file. Prisma's default schema location is that folder ([schema location](https://www.prisma.io/docs/orm/prisma-schema/overview/location)), so another application's schema is not a target. Two different models of that name in that folder give no relation. SQL files are applied in version order when a file or folder name starts with a number. That leading number is the migration version ([golang-migrate](https://github.com/golang-migrate/migrate/blob/master/MIGRATIONS.md), [dbmate](https://github.com/amacneil/dbmate#creating-migrations)), so `1`, `2`, `10` run in that order, not dictionary order. A fixed-width timestamp, such as a Prisma migration folder, matches path order. A name with no leading number stays in path order. In a standard PostgreSQL string a backslash is an ordinary character, so a quote after it ends the string and the next statement is still read ([lexical syntax](https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-STRINGS)). A backslash escapes a quote in an escape string (`E'...'`). It also escapes a quote in an ordinary string after the file has quoted an identifier with backticks, which is MySQL's identifier syntax and MySQL's string rule ([string literals](https://dev.mysql.com/doc/refman/8.4/en/string-literals.html)). A backtick inside a comment, a dollar quote, a double-quoted identifier, or a bracket-quoted identifier is not that syntax and does not change a later string. A `#` comment and a `--` comment run to the end of the line. MySQL starts a `--` comment only when a space follows the dashes ([comments](https://dev.mysql.com/doc/refman/8.4/en/comments.html)), so `` `--`authors` `` is an identifier and later ordinary strings use MySQL escapes. Block comments nest ([comments](https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-COMMENTS)), so a statement still inside the outer comment is not applied. A dollar quote is literal text. A function body written as a dollar quote is not applied. A [`DO` block](https://www.postgresql.org/docs/current/sql-do.html) is applied, including when spaces or a comment sit between `DO` and the quote, and when the body is an ordinary string. A string inside that body is not a statement. A down migration is not applied. That is a file named `down.sql` or ending in `.down.sql` ([Diesel](https://github.com/diesel-rs/diesel/blob/main/diesel_cli/README.md), [golang-migrate](https://github.com/golang-migrate/migrate/blob/master/MIGRATIONS.md)), and the `-- migrate:down` or `-- +goose Down` section of a one-file migration ([dbmate](https://github.com/amacneil/dbmate#creating-migrations), [goose](https://pressly.github.io/goose/blog/2022/overview-sql-file/)). `DROP TABLE` removes a table and `ALTER TABLE ... RENAME TO` or `RENAME TABLE` renames it. A table in a named schema such as `auth.users` stays apart from `users`; the default schemas `public` and `dbo` are left out of the name.

Score any local repository, write a short architecture summary for coding agents, simulate blast radius before opening a PR, or gate CI on circular dependencies.

GitTopo is not on npm yet ([PUBLISHING.md](PUBLISHING.md) says why), so you run it from a build of this repository on your machine. You need Node.js 22.12 or newer and git. The commands are for a bash or zsh shell: macOS, Linux, WSL, or Git Bash on Windows.

Build it once. This puts the source code in `~/gittopo-oss`, the documented location, and builds it with the package manager version this repository pins. Every command below and every text GitTopo writes into a shared file, such as CLAUDE.md, uses that folder. If you build it in another folder, put that folder in place of `~/gittopo-oss` in every command in this README, or the commands stop with Node's MODULE_NOT_FOUND error. What GitTopo prints on the screen already names the folder it runs from.

```bash
git clone https://github.com/reasonbuilds/gittopo-oss.git ~/gittopo-oss
npx -y pnpm@12.26.0 --dir ~/gittopo-oss install --frozen-lockfile
npx -y pnpm@12.26.0 --dir ~/gittopo-oss build
```

To update it later, run `git -C ~/gittopo-oss pull`, then the last two lines again.

Then run it from the folder of the project you want to map:

```bash
# Score the project and list its top issues (the same as `node ~/gittopo-oss/packages/cli/dist/cli.js score .`)
node ~/gittopo-oss/packages/cli/dist/cli.js

# Print the score of a folder as JSON
node ~/gittopo-oss/packages/cli/dist/cli.js score . --json

# Write a short architecture summary for Claude Code, Codex, and MCP agents
# (see below for what happens when CLAUDE.md already exists)
node ~/gittopo-oss/packages/cli/dist/cli.js context . --out CLAUDE.md

# 1. Extract deterministic GraphIR v1 JSON (zero source code bodies)
node ~/gittopo-oss/packages/cli/dist/cli.js analyze . --out gittopo.graph.json

# Preview sanitized payload without writing to disk (or hide every name with --redact)
GITTOPO_REDACT_KEY="$MY_SECRET" node ~/gittopo-oss/packages/cli/dist/cli.js analyze . --dry-run --redact

# 2. Find callers and dependencies of changed files
node ~/gittopo-oss/packages/cli/dist/cli.js blast gittopo.graph.json \
  --changed src/lib/auth.ts,src/db/schema.ts

# 3. Check domain boundary health & fail CI if circular dependencies exist
node ~/gittopo-oss/packages/cli/dist/cli.js check . --fail-on-cycles
```

`context --out` writes the summary between the lines `<!-- gittopo-context:start -->` and `<!-- gittopo-context:end -->`. When the file already exists, the first run adds the section at the end and does not touch the text before it. Later runs replace only the section: GitTopo reads the file, then writes it back with everything outside the section as it read it, so do not edit the file in another program while the command runs. The command stops with exit code 1 and leaves the file as it was when the file has only one of the two lines, has one of them twice or in the wrong order, is not UTF-8 text, holds a NUL character, is too large to read, or cannot be read or written. If writing stops half-way, for example because the disk is full, GitTopo puts the file back as it was, or removes the file it was creating. When it cannot do that, its message says what is left in the file.

Replace the example paths after `--changed` with files from your map. Run `node ~/gittopo-oss/packages/cli/dist/cli.js --help` for every command and option.

### Large repositories and memory

GitTopo reads every supported code file unless you choose a limit. On December 9, 2026, GitTopo's maintainers measured the `check` command on `vercel/ai` at commit `88a4b68` and on larger trees made from copies of that checkout. All runs used Node 24.22.3 on Linux cloud machines with four CPUs and 15.6 GiB of RAM.

| Input | Code files | Time | Peak memory |
| --- | ---: | ---: | ---: |
| Original checkout | 8,457 | 6.59 seconds | 421 MiB |
| 20 copies | 169,140 | 144 seconds | 2.24 GiB |
| 40 copies | 338,280 | 284 seconds | 3.20 GiB |

These are measurements, not limits or guarantees for other repositories.

If Node runs out of JavaScript heap, it stops and prints a diagnostic containing `JavaScript heap out of memory`. To get a partial map, pass `--max-files N` to the CLI or local tool server, or set the Action's `max-files` input. To keep all files, use a machine with enough free memory and raise [Node's `--max-old-space-size` setting](https://nodejs.org/docs/latest-v22.x/api/cli.html#--max-old-space-sizesize-in-mib) through `NODE_OPTIONS`. Choose a size in MiB that leaves room for the rest of the process and the operating system.

---

## MCP Setup for Coding Agents

Give Claude Code, Codex, or MCP agents deterministic architectural awareness instead of grepping blindly across hundreds of files. The GitTopo tool server runs locally over `stdio` and caps every tool response for clean context budgets. It uses the build from [Command Line Tool](#command-line-tool), so build that first.

### Claude Code

```bash
claude mcp add gittopo -- node ~/gittopo-oss/packages/mcp-local/dist/bin.js --dir .
```

Or check `.mcp.json` into your repository. A config file does not expand `~`, so it starts the server through `sh`, which macOS and Linux have. Each person who uses the file needs the build in `~/gittopo-oss`.

```json
{
  "mcpServers": {
    "gittopo": {
      "command": "sh",
      "args": ["-c", "exec node ~/gittopo-oss/packages/mcp-local/dist/bin.js --dir ."]
    }
  }
}
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.gittopo]
command = "sh"
args = ["-c", "exec node ~/gittopo-oss/packages/mcp-local/dist/bin.js --dir ."]
```

### Antigravity

Add to your Antigravity MCP config (`~/.gemini/antigravity/mcp_config.json`):

```json
{
  "mcpServers": {
    "gittopo": {
      "command": "sh",
      "args": ["-c", "exec node ~/gittopo-oss/packages/mcp-local/dist/bin.js --dir ."]
    }
  }
}
```

> **Pre-built graph mode:** Pass `--ir gittopo.graph.json` instead of `--dir .` to skip startup analysis on large monorepos.

### Available MCP Tools

| Tool | What it answers deterministically |
| --- | --- |
| `get_architecture_overview` | L0/L1/L2 semantic-zoom domains, DB tables, external SDKs, top super-edges, and canvas deep-link |
| `get_blast_radius` | N-hop impacted routes, API endpoints, server actions, DB tables, SDKs, and risk level for target files |
| `trace_path` | Shortest directed BFS dependency path between any two files, routes, tables, or SDKs with imported symbols |
| `get_pr_architecture_diff` | Full GraphIR diff or blast-radius report for PR changed files, introduced cycles, and new cross-domain edges |
| `check_boundary_health` | Tarjan SCC circular dependencies, `'use client'` → server/DB leaks, and top 10 highest-coupling nodes |

---

## Zero-Trust GitHub Action (`0 bytes` of source code uploaded)

For private repositories, AST parsing runs **inside your own GitHub Actions runner**. GitTopo validates `assertZeroSourceCodeEgress(ir)` before any network call and authenticates using a short-lived **GitHub OIDC JWT**—no static API keys, no source code egress.

The Action includes its dependencies. No package install or build step is needed on GitHub's Ubuntu, macOS or Windows runners for x64 and Arm64.

The `v1` tag has not been published. Until then, replace `FULL_COMMIT_SHA` below with a reviewed commit that includes `action/runtime/dist/index.mjs`. Create `.github/workflows/gittopo.yml`:

```yaml
name: GitTopo Architecture Sync

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  id-token: write # Required for keyless GitHub OIDC auth

jobs:
  architecture-sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # Compare the pull request with its base without a network call

      - name: Analyze & Sync Sanitized GraphIR
        id: gittopo
        uses: reasonbuilds/gittopo-oss/action@FULL_COMMIT_SHA
        with:
          working-directory: "."
          redact: "false" # Set "true" to hide every name with a keyed hash
          redact-key: ${{ secrets.GITTOPO_REDACT_KEY }} # Optional; keeps hidden ids the same between runs
          fail-on-cycles: "false" # Set "true" to gate PRs on circular dependencies
          fail-on-leaks: "false" # Set "true" to fail when client code uses server code
          fail-on-upload-error: "false"
          dry-run: "false" # Set "true" to audit payload offline with zero network calls
          workspace-token: ${{ secrets.GITTOPO_WORKSPACE_TOKEN }} # Optional
```

**Redact key (optional):** with `redact` set to `"true"`, the Action hides file paths, symbol names and the names of tables, areas, apps and outside packages before upload. Each name becomes an HMAC-SHA-256 hash ([RFC 2104](https://www.rfc-editor.org/rfc/rfc2104)) keyed with `redact-key`, kept to 128 bits as section 5 of RFC 2104 recommends. Store a secret value as a GitHub secret (here `GITTOPO_REDACT_KEY`) and pass it as `redact-key`: runs with the same key give the same ids, so two maps can be compared. The Action registers the value with `add-mask`, removes it from its own environment before it starts any program, and never writes it to the map, an output, the step summary or a log. Without a key, each run hides names with a key of its own, its ids match no other run, and the step warns. The command line tool reads the key from the `GITTOPO_REDACT_KEY` environment variable and prints the same warning when it is not set. The repository owner and name, the branch and the commit stay readable, because the upload is filed under them. File endings (such as `.tsx`), line numbers, counts, kinds and the `"use client"` and `"use server"` marks stay too.

**Workspace token (optional):** `workspace-token` is a GitTopo workspace token that you store as a GitHub secret (here `GITTOPO_WORKSPACE_TOKEN`). The Action sends it in the `x-gittopo-workspace-token` header of the upload request, and nowhere else. It is not sent to GitHub, in a dry run, or when the upload is skipped, and the Action removes it from its own environment before it starts any program, so `git` and other programs it starts do not receive it. The Action registers a valid value with GitHub's [`add-mask` command](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#masking-a-value-in-a-log) before it prints anything, and it never writes the value to an output, the step summary or `out-file`. If a server repeats the exact value in an error message, the Action prints `[redacted]` instead. The Action hides only an exact repeat of the token. A changed form of it (upper case, URL-encoded, base64, or only a part of it) is not hidden by the Action. If the input is empty or missing, no header is sent and the upload is the same as before. By default GitHub passes no secrets to workflows triggered by pull requests from forks, so no header is sent there. A private repository can turn on ["Send secrets to workflows from pull requests"](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#enabling-workflows-for-forks-of-private-repositories); then the secret reaches those runs and the header is sent as on any other run. Spaces at the start or end of the value are removed; nothing else is changed. A value with a line break, another control character or a non-ASCII character is refused with a plain message that does not print it. If the server answers HTTP 431 or 494 (headers too large; 494 is the status Vercel lists for its REQUEST_HEADER_TOO_LARGE error, see [Vercel errors](https://vercel.com/docs/errors)), the Action says so, names the `workspace-token` input as a possible cause with its character count, and shows no part of it. Other answers to a large header, such as HTTP 400 or 413, or a closed connection, get the usual messages. This page only describes what the Action sends.

The Action reads every supported code file by default, just like the CLI and local tool server. To read fewer files, set the `max-files` input to a whole number, or pass `--max-files N` to a local scan. The first N code files in path order are kept. Zero keeps none. The limit does not apply to SQL or Prisma files.

**Action outputs:** `node-count`, `edge-count`, `cycle-count`, `risk-level`, and `map-url`. When a limit leaves files out, `dropped-files` gives the number missing from the current map. `base-dropped-files` gives the number missing from the pull request base when that comparison was cut. The log and summary also report the cut. A saved partial map made by this version records that files were dropped, but not how many.

With `fail-on-upload-error: "false"` an upload failure warns and the build can continue; the default `"true"` fails the step.

The summary names the files where client code uses server code. Set `fail-on-leaks: "true"` to fail the step on those findings, even if no page uses the client file yet. To fix an import, keep the server code in a server route or Server Action and call it from the client. The [Action guide](action/README.md) shows how to list every pair locally without uploading anything.

On `pull_request`, `risk-level` measures the files changed inside `working-directory`. For a deleted file it includes the code that used the file before deletion.

On `pull_request_target`, or if a `pull_request` run analyzes a plain folder or the wrong checkout, GitTopo still counts the nodes, connections and cycles in that folder. It writes `risk-level=unknown`, warns, and does not request identity or upload. Use `pull_request` with the default `actions/checkout` ref and point `working-directory` inside that checkout.

A pull request head checked out instead of GitHub’s test merge can be scored locally. If its commit differs from the event commit, GitTopo skips the upload rather than attaching a map to the wrong commit.

* `high` means the change reaches a sensitive file or table, or spans several areas or routes.
* `medium` means the change reaches a route or external service, or crosses two areas.
* `low` means the mapped change reaches none of those.
* `unknown` means GitTopo could not score a change. It warns when no changed file matches the map, when history is missing, or when the run has no pull request change list. For missing history, set `fetch-depth: 0` on `actions/checkout`. GitTopo never fetches missing commits.

Events such as `push` and `workflow_dispatch` always get `unknown`. The cycle count is separate from risk.
The four local results are available even if the upload fails. Only a confirmed upload produces a map link.

### How GitTopo finds affected files

`blast` and the local `get_blast_radius` tool follow callers and dependencies until neither walk finds another node. A path through a shared helper is never dropped. `blast` and `get_blast_radius` do not take a switch to drop one. The loop check still leaves out a true shared helper unless you pass `--include-utilities` to `check`, or set `exclude_utilities` to false on `check_boundary_health`. That flag and that setting change only the loop check and, for the tool, the coupling list. Use `--hops` to limit caller steps or `--downstream-hops` to limit dependency steps. In the tool, use `max_hops` or `downstream_hops`. Each limit applies only to its own direction. The report shows the limit and whether it stopped the walk before it followed all connections in that direction. In JSON, see `hopLimits`.

An import link marked `typeOnly` in the map carries only types, so TypeScript removes it from the built code. It never counts as a run-time import: not in the risk level, the import loop check, the client-to-server check, the hotspot and cross-area counts, the shared-helper caller count or the score. Callers that depend on a change only through such a link are listed as a build-time impact: the change can break their build, but it does not change what runs. A caller that also uses the change at run time is listed with the run-time results only. `blast` prints build-time callers under `Build-time Impact`, the local tools return them as `buildTimeImpact` (and `trace_path` marks such a step), and the Action names them in its summary. In JSON, see `buildTimeImpact`. The caller step limit applies to this walk too.

A file marked `testFile` in the map is a test file, with real names and with names hidden by `redact`. Its imports do not make another file high-impact, and the score and the `context` file say how many test files were left out. The number of files that use a high-impact file leaves test files out, in the score, the `context` file and the fix prompts. Links from test files do not make a file a shared helper. The coupling list of `check_boundary_health` leaves out links to and from test files and says how many test files were left out. A test file still counts in change impact and in the risk level. `blast` lists the test files a change reaches under `Tests Touched`, the local tools return them as `testImpact`, and the Action lists them under "Tests touched" in its summary. The client-to-server check does not read this mark (see below). The analyzer does not write this mark yet, so maps made today give the same answers as before.

Client files in tests, stories and fixtures are outside the scope of the client-to-server check, except as below. The map's `redacted` flag picks the rule. When it is false or absent, the path decides: a file in a test, story or fixture folder, or with a test or story name, is test material, and marks are ignored. When it is true, only the `testMaterial` mark decides, because hidden names have no path. A map with hidden names is read as its writer made it: someone who edits one by hand can hide a warning with this mark, as they could by deleting a link. The same holds for a map that keeps real paths and says `redacted: true`, which only a hand edit makes. A file is never test material by its path when the served rule (`isServedByNextjs`) takes it. Below a folder named `app` it takes the routing files (pages, layouts, route handlers and the rest) and the metadata files made by code (`icon`, `apple-icon`, `opengraph-image` and `twitter-image`, each also with a number, `sitemap`, `robots` and `manifest`), outside private `_` folders. Below a folder named `pages` it takes every file. Each must end in `.tsx`, `.ts`, `.jsx` or `.js`. Any folder named `app` or `pages` counts, also one that Next.js does not route, unless a test, story or fixture folder stands before it: that makes it a test app, whose files are test material. The check still covers a file in test material when the map records a run-time import of it, or of a file it imports, from a file outside test material, directly or through a chain (an import of a server action file counts). The map records an import of a name that a file re-exports as a link to the file that defines the name, and a file that only re-exports has the kind utility, route or API route and records no links of its own. So the check also covers a file when a file it imports has one of these kinds, or is not in the map. This rests only on the imports GitTopo records. GitTopo does not record an import with a computed path, an alias set only in the build configuration, an import from a file it does not read (such as an `.mdx` page), a Worker started from a URL, or an import through a chain of more than 25 index files. The map also does not record a custom `pageExtensions` setting. A client file in tests that is reached only in one of these ways, or a page that Next.js serves only through a custom ending, is left out. A map that says its run did not read every code file it would have read (the file limit, a syntax error, a file, folder, `package.json` or `tsconfig.json` that could not be opened, or a stopped chain of index files) leaves out no file. The analyzer writes only the file limit into the map today; it prints the other counts beside the map. The score, the `context` file, `check_boundary_health` and the Action summary say how many client files in tests, stories or fixtures the check left out.

A map with hidden names (`redacted: true`) can carry marks that say what a rule decided from a real name before it was hidden. On boxes: `helperName` (named like a shared helper), `testOrExample` (in a test, story, fixture or example folder, or with a test or story name), `hotspotExemptName` (a path or area that is never a high-impact file), `sensitiveName` (a path part that raises the risk to `high`, see below) and `aiSdk` (an AI package). On links: `serverClientUse` (the names a file uses from an outside package prove server code). On areas: `sharedArea` (a shared or foundation area). The readers use a mark only when the flag is true, and only in addition to the names the map still shows, so a map without marks gives the same answers as before. On a map with real names the marks are ignored. A map with hidden names is read as its writer made it: someone who edits one by hand can change an answer with a mark, as they could by deleting a link. The analyzer writes these marks when it hides names.

An affected path raises risk to `high` if any slash-separated part starts with `auth`, `middleware`, `proxy`, `billing`, `payment`, `stripe`, `security`, `rbac` or `session`, ignoring case, unless its first word is on the [exception list](packages/graph-ir/src/blast-radius.ts): `author`, `authors`, `authoring`, `authored`, `authorship`, `stripes`, `striped` or `proxyquire`.
`sessions-list` stays high so real session files are not missed; `auth-js.tsx`, `mailhog.ts`, `cube-settings.tsx` and the `session-lifecycle` files can also stay high through their own names or connected files.
This is a guess from a name: it can flag unrelated code or miss real sign-in or payment code such as `login.ts` or `checkout.ts`.

---

## Architecture

```text
  Source Repo (JS/TS/Next.js + Prisma/Drizzle/SQL + SDKs)
                         │
                         ▼
         packages/analyzer (oxc-parser + oxc-resolver)
                         │  zero source bodies (assertZeroSourceCodeEgress)
                         ▼
         packages/graph-ir (GraphIR v1 Zod Schema)
         ├─ Semantic Zoom Projector (L0–L3, <= 150 mounted nodes)
         ├─ Shared helpers (named like one, and linked from enough files) move to the dock
         ├─ N-Hop Blast-Radius BFS + PR Architecture Diff
         └─ Tarjan SCC Cycle Detection
                         │
       ┌─────────────────┼─────────────────┬──────────────────────┐
       ▼                 ▼                 ▼                      ▼
  packages/cli    packages/mcp-local  action              GitTopo Cloud
  (local CLI)     (stdio MCP server)  (Zero-Trust OIDC)   (gittopo.com)
```

### Folders

Nothing from this repository is published on npm today. [PUBLISHING.md](PUBLISHING.md) says why and how a later publish works.

| Folder | Description |
| --- | --- |
| [`packages/graph-ir`](packages/graph-ir) | Versioned GraphIR v1 Zod contract, zero-egress validator, N-hop blast-radius BFS, PR architecture diff, Tarjan SCC cycle detection, gravity-sink scorer, and L0–L3 semantic zoom projector. |
| [`packages/analyzer`](packages/analyzer) | Fast Oxc AST extractor for JS/TS/Next.js App & Pages Router, Prisma/Drizzle/SQL tables, external SDKs, and keyed HMAC-SHA-256 hiding of every name. |
| [`packages/cli`](packages/cli) | The command line tool with the commands score (the default), context, analyze, blast and check. See [Command Line Tool](#command-line-tool). |
| [`packages/mcp-local`](packages/mcp-local) | Local stdio MCP server exposing 5 deterministic architecture tools to AI coding agents. See [MCP Setup for Coding Agents](#mcp-setup-for-coding-agents). |
| [`packages/gittopo`](packages/gittopo) | Builds the command line tool into one file for a later npm publish. Not published today. |
| [`packages/gittopo-mcp`](packages/gittopo-mcp) | Builds the tool server into one file for a later npm publish. Not published today. |
| [`action`](action) | Zero-trust GitHub Action that parses inside CI and uploads sanitized GraphIR via GitHub OIDC. |

---

## Open-Source (MIT) vs GitTopo Cloud

Everything that parses code, builds graphs, computes blast radius, checks cycles, or runs local MCP/CI is **100% open source under MIT** in this repository.

| Capability | GitTopo OSS (MIT — Free Forever) | GitTopo Cloud (`gittopo.com`) |
| --- | --- | --- |
| Oxc AST analyzer + GraphIR v1 engine | Included | Included |
| CLI (`score`, `context`, `analyze`, `blast`, `check`) | Included | Included |
| Local stdio MCP server | Included | Included + Hosted Streamable HTTP MCP |
| Zero-trust OIDC GitHub Action | Included | Included |
| Interactive L0–L3 Web Canvas & URL-swap (`gittopo.com/o/r`) | — | **Free** for all public repos |
| PR Blast-Radius Bot + Live SVG Badges + OG Cards | — | **Free** for all public repos |
| Private repositories (paid plans) | — | Plans, prices, and whether they are on sale yet: see [Pricing on gittopo.com](https://gittopo.com/#pricing) |

---

## Local Development

Requires **Node.js 22+** and **pnpm 12+**.

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

Nothing is published to npm today. [PUBLISHING.md](PUBLISHING.md) says why and how a later publish works.

## License

[MIT](LICENSE)
