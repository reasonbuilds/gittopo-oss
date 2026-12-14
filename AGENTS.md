# AGENTS.md — gittopo-oss

Engineering guardrails for AI coding agents working in `gittopo-oss`.

## Package Layout & Entrypoints

- **Tooling**: `pnpm@12.26.0` (workspace file `pnpm-workspace.yaml`), Node `>=22.0.0`, ESM-only (`"type": "module"`), Turborepo (`turbo.json`), Biome (`biome.json`), shared TS base (`tsconfig.base.json`).

- **Workspace packages**:
  - `packages/graph-ir` (`@gittopo/graph-ir`, `packages/graph-ir/src/index.ts`):
    - `GraphIRSchema` (`1.0.0`), `parseGraphIR`, `assertZeroSourceCodeEgress` (`src/validate.ts`).
    - `computeBlastRadius`, `computePrArchitectureDiff` (`src/blast-radius.ts`), `detectCycles` (Tarjan SCC, `src/cycles.ts`), `scoreUtilities` (`src/utility-scorer.ts`), `projectSemanticZoom` (`L0`–`L3`, `MAX_MOUNTED_NODES = 150`, `src/projection.ts`).
  - `packages/analyzer` (`@gittopo/analyzer`, `packages/analyzer/src/index.ts`):
    - `analyzeRepository` (`src/analyze.ts`), `extractModuleInfo` (`src/oxc-extractor.ts`), `extractPrismaSchema` (`src/prisma-extractor.ts`), `extractDrizzleSchemas` (`src/drizzle-extractor.ts`), `extractSqlSchema` (`src/sql-extractor.ts`).
    - `redactGraphIR` (`src/redactor.ts`), `classifyCodeFile` & `formatDomainLabel` (`src/classifier.ts`), `BarrelSymbolResolver` (`src/barrel-resolver.ts`).
  - `packages/cli` (`@gittopo/cli`, `packages/cli/src/cli.ts`, `src/index.ts`, bin named gittopo):
    - `analyze`, `blast`, `check` commands (`src/commands.ts`), repo metadata detection (`src/git-meta.ts`).
  - `packages/mcp-local` (`@gittopo/mcp-local`, `packages/mcp-local/src/bin.ts`, `src/index.ts`, bin named gittopo-mcp):
    - Stdio MCP server (`src/server.ts`) exposing `get_architecture_overview`, `get_blast_radius`, `trace_path`, `get_pr_architecture_diff`, and `check_boundary_health` (`src/tools.ts`, every answer valid JSON within `MAX_TOOL_OUTPUT_BYTES = 10_000`; a shortened list gives its total and the `list` and `offset` that ask for the rest).
  - `action` (`@gittopo/action`, `action/src/main.ts`, `src/index.ts`, `action/action.yml`):
    - Zero-trust GitHub OIDC CI uploader (`src/runner.ts`, `src/oidc.ts`).
- **Fixtures & ELK layout boundary**:
  - Integration fixture lives in `fixtures/next-saas-demo`.
  - `gittopo-oss` owns semantic-zoom projection (`packages/graph-ir/src/projection.ts`); ELK coordinate layout (`apps/web/src/lib/elk-core.ts` and `apps/web/src/lib/__tests__/elk-layout.test.ts`) lives in `gittopo-cloud` and consumes `ProjectedGraph` / `ProjectedNode` from `@gittopo/graph-ir`.

## Verification Commands

Run from repo root before committing (mirrors `.github/workflows/ci.yml`):

- **Lint**: `pnpm lint` (`biome check .`)
- **Typecheck**: `pnpm typecheck` (`turbo run typecheck`)
- **Test**: `pnpm test` (`turbo run test --concurrency=1`; `packages/cli` runs `tsc -p tsconfig.json && vitest run`)
- **Build**: `pnpm build` (`turbo run build`)
- **Publish**: only `pnpm run release` from the root of a clean `main` checkout, as `PUBLISHING.md` describes. Never `npm publish` inside a package folder.

## Pure ESM Vercel Lambda Safety Contract

`@gittopo/analyzer` and `@gittopo/graph-ir` are vendored into `gittopo-cloud` and execute inside Vercel serverless / Fluid Compute Lambdas:

- **ZERO `createRequire` calls** anywhere in runtime code.
- **ZERO CJS-only or `ERR_REQUIRE_ESM`-prone dependencies** (never re-introduce `@mrleebo/prisma-ast` or use `oxc-parser`'s `Visitor` class).
- **Keep pure ESM implementations**:
  - `packages/analyzer/src/prisma-extractor.ts`: zero-dependency pure ESM Prisma schema parser.
  - `packages/analyzer/src/oxc-extractor.ts`: iterative pre-order ESTree `walkAst` walker (no `oxc-parser` `Visitor`).
- Keep explicit `.js` extensions on all relative ESM imports under `src/`.

## Preserved GraphIR & Layout Consumer Contracts

- **Projection & ELK consumer contract**: preserve `ARCH_LANE_PARTITION` (`ui: 0`, `api: 1`, `domain: 2`, `data: 3`, `external: 4`), `MAX_MOUNTED_NODES` (`150`), and `ProjectedNode` fields (`id`, `kind`, `partition`, `parentId`, `isGhost`) verified in `packages/graph-ir/tests/projection.test.ts`. Downstream `gittopo-cloud` (`elk-core.ts` / `elk-layout.test.ts`) maps `node.kind`, `node.isGhost`, `node.parentId`, and `node.partition` directly to fixed node dimensions and ELK partitions. An area view (`L2`) shows the area it is given, or else the first area the map lists, or `domain:core` on a map that lists none. It lists the area box, then the area's own files, then outside items (`isGhost`: items outside the area that link to its files or that its files link to) in the boxes left, and `hiddenGhostCount` says how many outside items it left out. Below a budget of one box it shows no box and counts the area box as hidden. When the map has no such area, the view returns no boxes and a `notFound` message. Up to its box budget, a file view (`L3`) shows every file it was asked for or that the change impact names, shared helpers too, whatever `includeUtilities` says. Asked for no file, or for no file the map has, it returns no boxes and a `notFound` message. Drawn from a change impact (`blastRadius`) that names no file the map has, it returns no boxes and no `notFound`, and the caller says so in its own words.
- **Zero source-code egress**: `GraphIRSchema.strict()` and `assertZeroSourceCodeEgress` (`packages/graph-ir/src/validate.ts`) block forbidden keys (`sourceCode`, `fileContent`, `envValue`, `secret`, `apiKey`, `token`, `password`) and secret patterns. Extractors may capture env key names only — never env values or raw source code (`packages/analyzer/tests/extractors.test.ts`, `packages/analyzer/src/redactor.ts`).

## User-Facing Output & Project Isolation

- Keep user-facing domain labels (`formatDomainLabel` in `packages/analyzer/src/classifier.ts`), CLI summaries (`packages/cli/src/commands.ts`), Action step summaries (`action/src/runner.ts`), and MCP tool summaries (`packages/mcp-local/src/tools.ts`) clear and plain-English without unnecessary internal jargon.
- **Strict project isolation**: never mention, reference, or link to any unrelated project in code, fixtures, tests, or docs.
