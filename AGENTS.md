# AGENTS.md

Multi-language monorepo (Rust CLI + TypeScript library) using PNPM workspaces, Turbo Repo, and Cargo workspace.

**CRITICAL**: Run `cargo build`, `cargo test`, `cargo clippy --all-targets -- -D warnings`, `pnpm --filter @typed-clickhouse/lib test`, and the generator's tests (`pnpm --filter @typed-clickhouse/lib build && pnpm --filter @typed-clickhouse/core build && pnpm --filter @typed-clickhouse/generator test`) before committing. When changing the serverless library or the generator, verify the golden schema baseline still reproduces (see "Golden gate" under Testing Philosophy). Logs: `~/.tch/*-cli.log`. Always format the code.

## Build & Development Commands

### All Languages
- **Build all**: `pnpm build` (Turbo orchestrates builds)
- **Lint all**: `pnpm lint`
- **Format**: `pnpm format` (Prettier for TS/JS)

### Rust
- **Build**: `cargo build`
- **Test**: `cargo test`
- **Lint**: `cargo clippy --all-targets -- -D warnings` (REQUIRED pre-commit, no warnings allowed)
- **Format**: `cargo fmt`
- Toolchain is pinned by `rust-toolchain.toml`. Never pass an explicit
  `toolchain:` to `actions-rust-lang/setup-rust-toolchain` — it shadows the pin
  and lints on a different compiler than the one that builds releases.

### TypeScript
- **Test lib**: `cd packages/lib && pnpm test` (mocha, registered by `packages/lib/ts-node-register-for-mocha.mjs`; no compiler plugin is involved). One file: `pnpm exec mocha --timeout 15000 -r ./ts-node-register-for-mocha.mjs tests/<file>.test.ts`
- **Typecheck**: `cd packages/lib && pnpm typecheck`
- **Build serverless library**: `pnpm --filter @typed-clickhouse/core build`
- **Test generator**: `pnpm --filter @typed-clickhouse/lib build && pnpm --filter @typed-clickhouse/core build && pnpm --filter @typed-clickhouse/generator test` (mocha). Build lib first, with declarations: lib's `test` runs `tsup --no-dts`, which wipes them, and the generator's end-to-end tests type-check a project against them. Then build core: the tests load generated files with core's built package, as a project does.
- **Typecheck generator**: `pnpm --filter @typed-clickhouse/generator typecheck`
- **Run the generator on a project**: build the bundles (`pnpm --filter @typed-clickhouse/lib exec tsup --no-dts && pnpm --filter @typed-clickhouse/cli build`), then `node apps/cli-npm/dist/tch-generate.js [--check]` or `tch-build.js` in the project directory. The same two files are the `tch-generate` and `tch-build` binaries of `@typed-clickhouse/cli`.

## Code Style Guidelines

### TypeScript/JavaScript
- **Imports**: Group by external deps, internal modules, types; use named exports from barrel files (`index.ts`)
- **Naming**: camelCase for vars/functions, PascalCase for types/classes/components, UPPER_SNAKE_CASE for constants
- **Types**: Prefer interfaces for objects, types for unions/intersections; explicit return types on public APIs
- **Unused vars**: Prefix with `_` (e.g., `_unusedParam`) to bypass linting errors
- **Formatting**: Prettier with `experimentalTernaries: true`; auto-formats on commit (Husky + lint-staged)
- **ESLint**: flat config at `eslint.config.js`; `@typescript-eslint/no-explicit-any` disabled

### Rust
- **Error handling**: Use `thiserror` with `#[derive(thiserror::Error)]`; define errors near fallibility unit (NO global `Error` type); NEVER use `anyhow::Result`
- **Naming**: snake_case for functions/vars, PascalCase for types/traits, SCREAMING_SNAKE_CASE for constants
- **Constants**: Place in `constants.rs` at appropriate module level
- **Newtypes**: Use tuple structs with validation constructors (e.g., `struct UserId(String)`)
- **Tests**: Inline with `#[cfg(test)]` modules
- **Documentation**: Required for all public APIs

## Repository Structure

- **`apps/cli/`**: the Rust CLI
- **`apps/cli-npm/`**: npm wrapper that ships the CLI binaries
- **`packages/lib/`**: TypeScript library source
- **`packages/generator/`**: the model generator (`generate models` / `tch-generate`, and `tch-build`). Private: `apps/cli-npm` bundles it, and it reads types with TypeScript 7, never with the project's compiler
- **`packages/core/`**: the published serverless library
- **`packages/ts-config/`**: shared TypeScript config
- **`packages/protobuf/`**: `.proto` definitions; `apps/cli/build.rs` generates Rust from these

## Testing Philosophy

- **Library tests** (`packages/lib/tests/`): unit tests colocated with the library
- **Generator tests** (`packages/generator/tests/`): read types from small
  temporary projects and check the columns, validation trees and generated file
  they produce, the `tch-build` compile, and the validators against the
  parity corpus (`packages/lib/tests/parity/`)
- **Golden gate** (`packages/core/tests/golden.test.sh`): builds a fixture with
  `tch-build` and asserts the schema it emits does not drift from the captured
  baseline (`golden/baseline.json`). It packs core and the CLI, installs both
  with the project's own TypeScript, runs the installed `tch-build`, and checks
  it compiled with that TypeScript. CI runs it once per supported compiler:
  `PROJECT_TS=6.0.3` and `PROJECT_TS=7.1.2` (6.0.3 by default), and once more
  on Node 20.19.0. The CLI's tarball packs its bundles, so build first:
  `pnpm --filter @typed-clickhouse/lib exec tsup --no-dts && pnpm --filter
  @typed-clickhouse/core build && pnpm --filter @typed-clickhouse/cli build`.
  `packages/core/tests/hoisting-regression.sh` does the same under pnpm's
  strict layout.
- **Live-server tests** (`apps/cli/src/infrastructure/olap/clickhouse/*_live.rs`):
  run against a real ClickHouse and are skipped unless `TC_LIVE_CLICKHOUSE=1`.
  Start one with `docker compose -f docker-compose.test.yml up -d --wait`, then
  `TC_LIVE_CLICKHOUSE=1 cargo test live_ -- --test-threads=1`. CI runs
  `live_reality` (the planner round-trip) on every PR; `mutations_live` is
  manual.
- There are no templates in this repository. The downstream consumer pins
  published versions.

## Key Technologies

Rust (CLI), TypeScript (lib), ClickHouse (OLAP)

## Identifiers deliberately left alone

These still read `moose` and must stay that way. `MIGRATION.md` explains each to
users; the short version for contributors:

- `_MOOSE_STATE` — the ClickHouse state table. Renaming orphans stored state.
- `[MOOSE_METADATA:DO_NOT_MODIFY]` — the column-comment prefix written into live
  ClickHouse tables and parsed back out.
- `moose_rls_role` / `moose_rls_user` / `SQL_moose_rls_*` — ClickHouse role, user
  and setting names baked into row policies in live databases.
- `MOOSE_RLS_ROLE`, `MOOSE_RLS_USER`, `MOOSE_RLS_SETTING_PREFIX`,
  `MOOSE_RUNTIME_ENV_PREFIX`, `mooseRuntimeEnv`, `mooseEnvSecrets` — the six
  `@typed-clickhouse/core` exports that still carry the old name. Published to
  npm since 0.1.0 and pinned by `packages/core/tests/golden/exports.json`, so
  renaming them is now a breaking change for consumers. Their *values* are
  worse: `moose_rls_role` and `SQL_moose_rls_*` are the ClickHouse role and
  setting names compiled into row policies in live databases, and RLS is a
  security boundary — a rename can leave policies attached to the old role
  while the app sets the new setting names, which can fail open.
- `moose_version` — proto field 19, kept as provenance beside
  `data_model_version`.
- `MOOSE_CLI_VERSION` — the build-time version contract between `build.rs` and
  the release workflow.
- `OLD_PROJECT_CONFIG_FILE = "moose.config.toml"` — the fallback that keeps
  existing projects loading.
- `@514labs/moose-lib` — a real, third-party published package. `release.yaml`
  fails a release whose `packages/core/dist/` still refers to it, and
  `.github/workflows/release.test.sh` pins that guard. The name also appears in
  a stack-trace fixture (`packages/lib/tests/stackTrace.test.ts`), a packaging
  assertion that core's tsup config no longer reads its `dist/`
  (`packages/core/tests/packaging.test.ts`) and a comment in `flake.nix`.

## Release

`release.yaml` builds and publishes on push of a `v*.*.*` tag, or via manual
dry run (`workflow_dispatch`).

### Invariants

- **`THIRD-PARTY-NOTICES.md` is generated at publish time**, not committed
  stale. The published artifacts redistribute other people's code: the Rust
  binary statically links its full dependency tree, tsup bundles
  `commander` into `dist/`, and the validator checks in
  `packages/lib/src/validation/` are ported from typia. Those licences —
  predominantly MIT and Apache-2.0 — require their notices to travel with the
  binary, and Apache-2.0 propagates any upstream `NOTICE`. The `third-party-notices` job runs
  `scripts/gen-third-party-notices.sh` on every run, including dry runs: it
  uses `cargo-about` for the crates, resolves `commander` for the bundle and
  embeds typia's licence text (typia is not a dependency, so there is no
  file to resolve).
  The result is uploaded as a build artifact and downloaded by both
  `build-binaries` and `publish-library` before they publish, and
  it is listed in the `files` allowlist of `packages/core/package.json` and
  `apps/cli-npm/package.json.tmpl` — so every release regenerates it fresh
  rather than carrying a stale copy.
- **The CLI and the library version in lockstep.** `bin.rs` compares the CLI's
  version to `tch-runner print-version` with strict equality, so both packages
  must publish from the same tag. `release.yaml`'s `version` job computes it
  once and every publishing job consumes that output.
- **Publishing is all-or-nothing per artifact class.** `build-binaries` packs a
  tarball per target and uploads it; `publish-binaries` publishes all three
  together, and asserts it has all three first. Nothing publishes from inside
  the build matrix -- a failure on one leg after another had published would
  burn the version, since npm versions are immutable.
- **Publishing the library is idempotent.** It skips when the exact
  `name@version` is already on the registry, so a release that half-published
  can be re-run to completion instead of being abandoned for a version bump.
- **Tarballs are published by `./`-prefixed path.** npm reads a bare
  `dir/file.tgz` as the GitHub shorthand `owner/repo` and tries to clone it.

### Provenance

npm provenance is **on**: `NPM_CONFIG_PROVENANCE: "true"` in `publish-binaries`,
`publish-wrapper` and `publish-library`, each of which also has
`id-token: write`. It signs every package with a verifiable link back to the
commit and workflow that built it.

It requires a public source repository. npm rejects the attestation from a
private one with `422 Unprocessable Entity`, and that failure burned a version
number on the predecessor project after some artifacts had already published.
If this repository is ever made private again, unset it in all three jobs
first, or the next release will fail mid-publish.
