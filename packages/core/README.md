# @typed-clickhouse/core

[![npm](https://img.shields.io/npm/v/@typed-clickhouse/core.svg)](https://www.npmjs.com/package/@typed-clickhouse/core)
[![MIT license](https://img.shields.io/badge/license-MIT-yellow.svg)](https://github.com/bayoudhi/typed-clickhouse/blob/main/LICENSE)

The TypeScript library for **typed-clickhouse**, a type-driven, ClickHouse-only
schema and query toolkit. You declare ClickHouse tables and views as
TypeScript types; the `typed-clickhouse generate models` command derives their
schema from those types and writes it to a file you commit; the
`typed-clickhouse` CLI diffs that schema against a live database, generates a
migration plan, and applies it. This package also provides a typed SQL query
layer for reading and writing that data.

It has no native (C++/Rust) dependencies, so it works in AWS Lambda, Edge
runtimes, and other environments where native addons can't be compiled or
loaded. It does not load the TypeScript compiler either: the schema is read
ahead of time, not when your code runs.

## Installation

```bash
npm install @typed-clickhouse/core
npm install -D @typed-clickhouse/cli typescript
```

The CLI carries the generator. Your project builds with plain `tsc`, version
6.0 or later. The CLI needs Node.js 20.19 or later on Node 20, or 22.12 or
later; this package alone runs on Node 20.

## Generating model metadata

The library cannot see your TypeScript types when your code runs, so the
generator reads them ahead of time. `typed-clickhouse generate models` finds
every `new OlapTable<Row>(...)` and `new MaterializedView<Row>(...)` in your
project and writes `tch.generated.ts` to your source directory: `app` by
default, or `source_dir` in `tch.config.toml`. The file exports one object,
`models`. It holds an entry for each resource: the ClickHouse columns of its
row type and, for a table, the validators that check rows on insert.

Each resource takes its entry as its last argument:

```typescript
import { MaterializedView, OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface Event {
  id: string;
  createdAt: Date;
  label: string;
}

export const events = new OlapTable<Event>(
  "events",
  { orderByFields: ["id", "createdAt"] },
  models.events,
);

export interface EventCount {
  label: string;
  n: number;
}

export const eventCounts = new MaterializedView<EventCount>(
  {
    materializedViewName: "event_counts_mv",
    targetTable: { name: "event_counts" },
    selectTables: [events],
    selectStatement: "SELECT label, count() AS n FROM events GROUP BY label",
  },
  models.event_counts_mv,
);
```

The config argument of an `OlapTable` is required; pass `{}` for the defaults.
In an ES module project, import `./tch.generated.js`, as for any relative
import there.

An entry is found by its key:

| Resource | Key |
| --- | --- |
| `OlapTable` | its `name`, or `` `${name}_${version}` `` when `config.version` is set, as in `models["events_1.0"]` |
| `MaterializedView` | its `materializedViewName` |

The generator finds a resource by its explicit type argument, so write
`new OlapTable<Row>(...)`, with a literal name. A name or version that is not a
literal fails generation, and so does an entry passed under another key. Export
the row type: the entry is then typed with it, and a table built from another
table's entry does not compile. For a row type that is not exported the entry is
`any`. `View` and `SqlResource` need no entry.

### Keep the file up to date

Commit `tch.generated.ts`, and write it again whenever you add a resource or
change a row type:

```bash
npx typed-clickhouse generate models
```

It prints `Wrote app/tch.generated.ts`, or `app/tch.generated.ts is up to date`
when nothing changed. The commands that load your code (`plan`, `migrate` and
the others) also write it before they compile, so the CLI never reads a stale
file. `build` writes it too, but into the copy of your project that it packages
(`.tch/packager`), not into your source tree: the ZIP carries a fresh file and
yours is left as it is. Plain `tsc` and your application do not write it, so
check it in CI:

```bash
npx typed-clickhouse generate models --check
```

`--check` writes nothing. Its exit code says what it found:

| Exit code | Meaning |
| --- | --- |
| `0` | The file is written, or is already up to date |
| `1` | With `--check` only: the file is missing or out of date |
| `2` | An error: no `tch.config.toml` in the directory, a core of another version than the CLI, or no core installed, a type that cannot be generated, a resource with a non-literal name. The message names the file and line when there is one |

The check compares the file byte for byte, so anything that rewrites it makes
it read as out of date. Keep formatters away from it (list it in
`.prettierignore`, for example). Keep its line endings too: a file checked out
with CRLF line endings is stale. Add this to `.gitattributes`:

```
tch.generated.ts text eol=lf
```

### Errors when the file and the code disagree

`typed-clickhouse generate models` fails, with the file and line, when a
resource is given another key's entry:

```
app/index.ts:12: OlapTable "events" was given models["audit"]. Pass models["events"].
```

The type checker catches a missing entry too, but a wrong one only when the
two row types differ: `models.audit` passed to a table of the same row type
type-checks. The generator catches that case, and for code that skips both
(plain JavaScript, a cast, a stale file), the same checks run when the table or
view is constructed, and it throws a `GeneratedMetadataError`:

```
OlapTable "events" has no generated metadata. Run `typed-clickhouse generate models` and pass models["events"] as the last constructor argument.
```

```
OlapTable "events" was given models["audit"]. Pass models["events"].
```

Re-run the generator to find out which side is stale. A `MaterializedView`
throws the same errors, worded with `MaterializedView`.

### Types the generator does not support yet

`generate models` fails, with exit code `2`, on:

- recursive types, including inside a JSON column;
- index signatures and `Record` types whose key is not `string` (number or
  template-literal keys);
- `Map`, `Set`, `RegExp` and typed arrays such as `Uint8Array`.

The message names the property, as in
`app/index.ts:4: index signature [key: number] on m is not supported by typed-clickhouse generate yet`
or, for a type that contains itself,
`app/index.ts:4: recursive type Node on children[] is not supported by typed-clickhouse generate yet`.
A `Record<string, T>` is supported.

### Compiling

Plain `tsc` compiles the project once the file exists. `tch-build` is what the
CLI runs: it writes the file, then compiles with your project's own TypeScript
(6.0 or later), or with the TypeScript 7.1 that ships with the CLI when the
project has none. The generator always reads types with that TypeScript 7.

That TypeScript 7 also opens your `tsconfig.json`, and refuses one that sets an
option it removed, even when your project compiles on 6.0 and
`"ignoreDeprecations": "6.0"` hides the deprecation. `baseUrl`, `outFile` and
`downlevelIteration` fail with TS5102; `"target": "ES5"`,
`"esModuleInterop": false`, `"allowSyntheticDefaultImports": false` and
`"alwaysStrict": false` with TS5108; `"module": "none"` with TS6046. Remove or
change them (`paths` resolve relative to `tsconfig.json` without `baseUrl`).
`"moduleResolution": "node"` is not one of them: `generate models` and
`tch-build` set the module options themselves, though your own `tsc` on 7.1
rejects it.

### Validation tags

Fields can carry validation tags, imported as types from this package:

```typescript
import type { tags } from "@typed-clickhouse/core";

export interface Account {
  id: string & tags.Format<"uuid">;
  seats: number & tags.Type<"uint32">;
  slug: string & tags.Pattern<"^[a-z0-9-]+$">;
}
```

The library exports `tags.Format`, `tags.Type`, `tags.Pattern` and
`tags.TagBase`. They have the same shape as typia 9.7.2's tags, so a model that
still imports typia's own tags works, and the two are interchangeable.
`tags` is type-only: with `verbatimModuleSyntax`, write `import type`.
`tags.Format.Value` and `tags.TagBase.IProps` are not provided.

The generator recognises a tag by its `"typia.tag"` property, wherever it is
declared. That means a tag you write with `tags.TagBase`, whose `validate` is an
expression over `$input`, is checked on insert:

```typescript
type Even = tags.TagBase<{
  target: "number";
  kind: "even";
  value: undefined;
  validate: "$input % 2 === 0";
}>;
```

typia's other tags (`MinLength`, `Minimum` and the rest) are not part of this
package. If you import them from your own typia install, they are still read: a
tag whose check is an expression is honoured. A tag that calls one of typia's
internal helpers which is not ported here, such as `UniqueItems`, fails
generation with `unsupported tag <kind> on <property>`.

## Usage

```typescript
import { OlapTable, sql } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface Event {
  id: string;
  createdAt: Date;
  label: string;
}

// models.events is the metadata the generator wrote for this table: run
// `typed-clickhouse generate models` to write it.
const events = new OlapTable<Event>(
  "events",
  { orderByFields: ["id", "createdAt"] },
  models.events,
);

await events.insert([{ id: "1", createdAt: new Date(), label: "signup" }]);

const recent = sql`SELECT * FROM ${events} ORDER BY createdAt DESC LIMIT 10`;
```

Both CommonJS (`require`) and ES Modules (`import`) builds are published —
use whichever your runtime targets.

## ClickHouse Configuration for Serverless

In a standard project, ClickHouse connection details are read from
`tch.config.toml`. This file doesn't exist in serverless environments, so
calling `OlapTable.insert()` would throw a `ConfigError`.

Use `configureClickHouse()` to provide connection details programmatically.
Call it **once** during cold start, before any `.insert()` calls:

```typescript
import { configureClickHouse, OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

// Call once at module level (runs during Lambda cold start)
configureClickHouse({
  host: process.env.CLICKHOUSE_HOST!,
  port: process.env.CLICKHOUSE_PORT!,       // string, e.g. "8443"
  username: process.env.CLICKHOUSE_USER!,
  password: process.env.CLICKHOUSE_PASSWORD!,
  database: process.env.CLICKHOUSE_DATABASE, // optional — only if your OlapTable configs don't specify `database`
  useSSL: true,
});

// Define your table (models.my_table comes from `typed-clickhouse generate models`)
const myTable = new OlapTable<MyType>("my_table", {}, models.my_table);

export async function handler(event: any) {
  const data = parseEvent(event);
  await myTable.insert([data]);  // Works without tch.config.toml
  return { statusCode: 200 };
}
```

### `ClickHouseConfig` fields

| Field | Type | Example |
| --- | --- | --- |
| `host` | `string` | `"clickhouse.example.com"` |
| `port` | `string` | `"8443"` |
| `username` | `string` | `"default"` |
| `password` | `string` | `"secret"` |
| `database` | `string?` | `"my_database"` (optional — only needed if your OlapTable configs don't specify `database`) |
| `useSSL` | `boolean` | `true` |

### Refreshable materialized views

Pass `refresh` to `MaterializedView` to re-run the SELECT on a schedule instead of on every insert:

```typescript
new MaterializedView<DeviceSnapshot>(
  {
    materializedViewName: "device_snapshot_mv",
    targetTable: { name: "device_snapshot" },
    selectTables: [devices],
    selectStatement: "SELECT id, count() AS n FROM devices GROUP BY id",
    refresh: { every: "1 DAY", offset: "2 HOUR" }, // or { after: "10 MINUTE" }
  },
  models.device_snapshot_mv,
);
```

Intervals are `"<positive integer> <SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|YEAR>"`. `offset` is only valid with `every`; `randomizeFor` and `append: true` are optional.

## What's Included

| Export | Description |
| --- | --- |
| `OlapTable` | Define ClickHouse OLAP tables |
| `View`, `MaterializedView` | Define views and materialized views |
| `SqlResource` | Define arbitrary raw-SQL-backed resources |
| `sql`, `Sql` | Tagged template literal (and its AST type) for building SQL queries |
| `select`, `where`, `join`, `groupBy`, `having`, `orderBy`, `limit`, `offset`, `paginate` | Query-builder helpers on top of the SQL layer |
| `and`, `or`, `not`, `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `inList`, `notIn`, `isNull`, `isNotNull`, `between` | Filter/condition builders |
| `count`, `countDistinct`, `sum`, `avg`, `min`, `max` | Aggregation helpers |
| `defineQueryModel`, `QueryClient`, `createQueryHandler`, `registerModelTools` | Typed query-model layer, including MCP tool generation |
| `SelectRowPolicy`, `buildRowPolicyOptionsFromClaims`, `MOOSE_RLS_ROLE`, `MOOSE_RLS_USER`, `MOOSE_RLS_SETTING_PREFIX` | Row-level security policies |
| `LifeCycle`, `ClickHouseEngines` | Table lifecycle and ClickHouse engine constants |
| `DataSource` | Base class for external data source connectors |
| `configureClickHouse` | Provide ClickHouse connection config programmatically (no `tch.config.toml`) — see [above](#clickhouse-configuration-for-serverless) |
| `getClickhouseClient` | Get the underlying ClickHouse client |
| `parseCSV`, `parseJSON`, `parseJSONWithDates` | Data parsing utilities |
| `mooseEnvSecrets`, `mooseRuntimeEnv` | Secrets and runtime environment helpers |
| `tags` | Validation tags for row types (`tags.Format`, `tags.Type`, `tags.Pattern`, `tags.TagBase`); type-only, see [above](#validation-tags) |
| `GeneratedTable`, `GeneratedView`, `GeneratedMetadataError` | The types of the entries in `tch.generated.ts`, and the error thrown when one is missing or is another key's — see [above](#generating-model-metadata) |
| Registry functions | `getTables`, `getTable`, `getViews`, `getView`, `getMaterializedViews`, `getMaterializedView`, `getSqlResources`, `getSqlResource`, `getSelectRowPolicies`, `getSelectRowPolicy` |
| Utility functions | `cliLog`, `compilerLog`, `mapTstoJs`, `getFileName`, `logError`, `quoteIdentifier` |

This is a representative subset. See
[`tests/golden/exports.json`](./tests/golden/exports.json) for the exact,
generated list of every runtime export.

## No Native Dependencies

This package — and the internal workspace library it bundles — has no native
(C++/Rust) dependencies. There is no streaming layer, no workflow
orchestrator, and no message-broker or job-scheduler client anywhere in this
project; it ships ClickHouse tooling only. That means there is nothing here
that can fail to compile or load in Lambda, Edge, or other restricted
runtimes.

## typed-clickhouse CLI Compatibility

This package ships the `tch-runner` binary that the `typed-clickhouse` CLI
uses to run your compiled TypeScript models. The CLI package,
`@typed-clickhouse/cli`, ships two more:

| Binary | What it does |
| --- | --- |
| `tch-generate [--check]` | Writes `tch.generated.ts`, as `typed-clickhouse generate models` does, except that only the CLI checks first that the installed core is the CLI's version; run alone, `tch-generate` does not. Exits `0` when the file is written or up to date, `1` when `--check` finds it stale, `2` on an error |
| `tch-build [outDir]` | Writes `tch.generated.ts`, then compiles the project (to `outDir`, else the `outDir` of `tsconfig.json`, else `.tch/compiled`). Only the CLI checks first that the installed core is the CLI's version; run alone, `tch-build` does not. Exits `0` when it compiled, `1` when TypeScript reported errors, `2` on a generator error or an unsupported TypeScript |

`tch-build` stops with `typed-clickhouse 0.4.0 needs TypeScript 6.0 or later,
found <version>` when your project's TypeScript is older than 6.0. A build that
fails stops the CLI command with the compiler's and the generator's messages:
it never falls back to output from an earlier build.

The CLI itself lives in [`apps/cli`](https://github.com/bayoudhi/typed-clickhouse/tree/main/apps/cli)
of this same repository. Install it separately (build it from source, or use
whatever distribution channel your project relies on), then use it as normal:

### CI/CD Usage

```yaml
# GitHub Actions example
steps:
  - run: npm install
  - run: typed-clickhouse generate models --check
  - run: typed-clickhouse generate migration
  - run: typed-clickhouse migrate
```

The `tch-runner` binary is automatically available in `node_modules/.bin/`
after `npm install` — the `typed-clickhouse` CLI will find it there.

No extra configuration is needed beyond
[generating the model metadata](#generating-model-metadata) above.

## Origin

This package is derived from [514-labs/moosestack](https://github.com/514-labs/moosestack), MIT
licensed, Copyright (c) 2023 Tim Delisle, Nicolas Joseph. See
[`NOTICE`](https://github.com/bayoudhi/typed-clickhouse/blob/main/NOTICE) for the
full attribution.

- **Original project**: https://github.com/514-labs/moosestack

## License

MIT — see [LICENSE](./LICENSE) for details.
