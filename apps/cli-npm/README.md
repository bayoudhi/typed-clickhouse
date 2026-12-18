# @typed-clickhouse/cli

[![npm](https://img.shields.io/npm/v/@typed-clickhouse/cli.svg)](https://www.npmjs.com/package/@typed-clickhouse/cli)
[![MIT license](https://img.shields.io/badge/license-MIT-yellow.svg)](https://github.com/bayoudhi/typed-clickhouse/blob/main/LICENSE)

npm wrapper that installs and runs the `typed-clickhouse` CLI binary — a type-safe,
code-first migration and query tool for ClickHouse. See the
[repository README](https://github.com/bayoudhi/typed-clickhouse#readme)
for what the tool does.

## Usage

Install it as a dev dependency, next to `@typed-clickhouse/core` at the same
version, and run it through `npx`:

```bash
npm install -D @typed-clickhouse/cli
npx typed-clickhouse plan
```

To run it without installing, for example in a CI step, name the command after
the package:

```bash
npx --yes -p @typed-clickhouse/cli@<version> typed-clickhouse plan
```

The package ships three commands, so `npx @typed-clickhouse/cli plan` does not
work: npm cannot tell which one to run and stops with `could not determine
executable to run`.

| Command | What it is |
| --- | --- |
| `typed-clickhouse` | The CLI |
| `tch-generate` | The model generator, which writes `tch.generated.ts` |
| `tch-build` | Generates that file, then compiles the project |

The CLI runs `tch-generate` and `tch-build` itself, so you rarely call them
directly.

The CLI needs Node.js 20.19 or later on Node 20, or 22.12 or later. Upgrading
from 0.3? Follow the
[upgrade guide](https://github.com/bayoudhi/typed-clickhouse/blob/main/MIGRATION.md#upgrading-from-03-to-04).

This package is derived from [514-labs/moosestack](https://github.com/514-labs/moosestack),
MIT licensed. See [`NOTICE`](https://github.com/bayoudhi/typed-clickhouse/blob/main/NOTICE)
for attribution.
