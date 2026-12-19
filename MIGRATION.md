# Migrating to typed-clickhouse 0.1.0

From `@bayoudhi/moose-lib-serverless@0.7.13` + `@bayoudhi/moose-cli@1.0.0`
to `@typed-clickhouse/core@0.1.0` + `@typed-clickhouse/cli@0.1.0`.

Nothing about your ClickHouse tables changes. What changes is every name the
tool uses to refer to itself: the packages, the binary, the config file, the
environment-variable prefix, and the project-local working directory.

**Read [Before you start](#before-you-start) first.** If your project uses any
capability listed there, it cannot migrate to 0.1.0 at all.

**0.4.0 changed how schemas are built.** A generator replaced the compiler
plugin, and the steps below leave the plugin out. If you start from the
predecessor package, follow them and then
[Upgrading from 0.3 to 0.4](#upgrading-from-03-to-04), or install 0.4.0 or
later in step 1 and go straight there.

---

## Upgrading from 0.4.0 to 0.4.1

0.4.1 changes what `typed-clickhouse generate models` writes to
`tch.generated.ts`, and nothing you write. Each table's yes/no row check is now
generated as code in the file, so a valid row is checked without walking the
validation tree, and the columns are written compactly, which offsets the added
checks: on the release's test project (a 70-column and a 20-column table) the
file is no bigger than 0.4.0's; yours may differ. The verdicts are the same as
in 0.4.0, and your tables do not change: `typed-clickhouse plan` stays empty.

### 1. Upgrade the packages and generate again

```bash
npm install @typed-clickhouse/core@^0.4.1
npm install -D @typed-clickhouse/cli@^0.4.1
npx typed-clickhouse generate models
```

Upgrade the CLI and core together, then commit the file the last command
writes. Until you do, `generate models --check` (see
[step 8](#8-check-the-file-in-ci) of the 0.4 upgrade) exits `1`: the file you
have is the one 0.4.0 wrote, and 0.4.1 writes another.

A file 0.4.0 wrote keeps working on 0.4.1 core. It has no generated check and
its columns are in full, so its tables validate through the validation trees,
which core compiles on first use, at the speed 0.4.0 had. They gain nothing
until you generate again.

### 2. Read columns from the table

Read a table's columns from `table.columnArray`. The entry in
`tch.generated.ts` now lists its columns compactly: a field that holds its
default (`primary_key: false`, `default: null`, an empty `annotations`, and so
on) is left out. Core puts every field back where it builds a table or a
materialized view, so `table.columnArray` holds full columns, as before, and
only code that read `columns` from the generated entry sees a difference.

### Also changed in 0.4.1

- **Every command that regenerates `tch.generated.ts` refuses a core of another
  version.** A file 0.4.1 writes needs 0.4.1 core, so the CLI compares the two
  before it writes: in `generate models`, and in the build step that every
  command that loads your models runs first (`plan`, `migrate`, `check`, `ls`,
  `peek` and `seed`, and `build`, which runs `check`). It reads
  `node_modules/@typed-clickhouse/core/package.json`, from the project
  directory up through its parents, and on a difference stops with the message
  from [step 1 of the 0.4 upgrade](#1-upgrade-the-packages-to-04); `generate
  models` exits `2`. It stops the same way when it finds no core there. A
  development build of the CLI skips the check, as the version check of the
  other commands already does. Before this check, those other commands
  rewrote the file and then failed to compile it, with an error that did not
  name the versions.
- **Dates.** A date or date-time string is now checked without a regular
  expression. It accepts and refuses the same strings.

---

## Upgrading from 0.3 to 0.4

0.4 removes the compiler plugin. Until 0.3, a plugin inside `tspc` read your
types and rewrote every `new OlapTable<Row>(...)` while the project compiled.
Now `typed-clickhouse generate models` reads your types and writes the result
to `tch.generated.ts`, a file you commit. Each `OlapTable` and
`MaterializedView` takes its entry from that file as its last argument. The
project compiles with plain `tsc`.

Your tables do not need to change, and for most projects `typed-clickhouse
plan` stays empty. The exception is a row type built with `Pick`, `Omit` or
another mapped type, whose columns can come out in another order than in 0.3;
with two `Key` columns or more, that changes the primary key, and `plan` drops
and recreates the table. Read [Column order](#column-order), and review the
first plan in every environment before you migrate (step 9).

### 1. Upgrade the packages to 0.4

```bash
npm install @typed-clickhouse/core@^0.4.0
npm install -D @typed-clickhouse/cli@^0.4.0
```

Keep the two on the same version. Before it runs your code, the CLI compares
its version with core's and stops on a difference:

```
Version mismatch: installed @typed-clickhouse/core is <core version>, but the CLI is <CLI version>. Please install @typed-clickhouse/core@<CLI version>.
```

The steps that follow need 0.4. A 0.3 CLI has no `generate models` command, and
a 0.3 core does not take the `models` argument that step 6 adds.

The CLI needs Node.js 20.19 or later on Node 20, or 22.12 or later. The
generator reads your types with TypeScript 7, an ES module, and loads it from
CommonJS, which older versions refuse (`ERR_REQUIRE_ESM`); on one of them
every command stops with `typed-clickhouse needs Node.js 20.19 or later (or
22.12 or later), found <version>`. Core alone runs on Node 20. Raise the Node
version of your CI and deploy images to match.

If you run the CLI through `npx` with the package name, name the command too.
`@typed-clickhouse/cli` now ships three commands (`typed-clickhouse`,
`tch-generate` and `tch-build`), and none is named after the package, so npx
cannot pick one and stops with `could not determine executable to run`:

```diff
-npx --yes @typed-clickhouse/cli@0.3.2 migrate --clickhouse-url "$URL"
+npx --yes -p @typed-clickhouse/cli@0.4.0 typed-clickhouse migrate --clickhouse-url "$URL"
```

`npx typed-clickhouse …` from a project that installs the CLI works as before.

### 2. Remove the plugin, ts-patch and typia

Delete the two entries from the `plugins` array in `tsconfig.json`, and the
array too if it is empty afterwards:

```diff
 {
   "compilerOptions": {
-    "plugins": [
-      { "transform": "@typed-clickhouse/core/compilerPlugin" },
-      { "transform": "typia/lib/transform" }
-    ]
   }
 }
```

Uninstall `ts-patch`, take `ts-patch install` out of any `prepare` or
`postinstall` script, and build with `tsc` wherever you built with `tspc`. If
you wrote the longer path `@typed-clickhouse/core/dist/compilerPlugin.js`,
delete that entry too.

Uninstall `typia` as well, with two exceptions:

- Keep it as a dev dependency if a model uses a typia tag other than `Format`,
  `Type` or `Pattern`, such as `MinLength` or `Minimum`. Core does not ship
  those, and the generator reads them from your typia install (step 7). Only
  its types are used.
- Keep it, and `ts-patch`, if your own code calls typia functions, such as
  `typia.createValidate` in an API. That code still needs typia's transform,
  and typed-clickhouse no longer configures it for you.

### 3. Use TypeScript 6.0 or later

```bash
npm install -D typescript@^6.0.0
```

On an older TypeScript, `tch-build` stops with `typed-clickhouse 0.4.0 needs
TypeScript 6.0 or later, found <version>`. Upgrading also replaces the copy
that `ts-patch install` patched.

TypeScript 6.0 deprecates some options older projects set, such as
`"moduleResolution": "node"`. `tsc` reports them as TS5107 and says how to fix
each one.

### 4. Make tsconfig.json valid for TypeScript 7

The generator reads your project with the TypeScript 7 that ships with the CLI,
whichever TypeScript compiles it, and it refuses a `tsconfig.json` that sets an
option TypeScript 7 removed. Your project may compile on TypeScript 6.0 and
still stop `generate models`, `tch-build` and every command that loads your
code with:

```
The project's tsconfig.json cannot be used with TypeScript 7:
error TS5102: Option 'baseUrl' has been removed. Please remove it from your configuration.
```

`"ignoreDeprecations": "6.0"` silences TypeScript 6.0 only, so it does not
help. Remove or change these options (each one checked against TypeScript
7.1.2):

| Option | TypeScript 7.1 says | Instead |
| --- | --- | --- |
| `baseUrl` | TS5102 | Remove it. `paths` resolve relative to `tsconfig.json` without it, and an import that only `baseUrl` resolved (`import "app/util"`) needs a `paths` entry such as `"app/*": ["./app/*"]` |
| `outFile` | TS5102 | Remove it and compile to `outDir` |
| `downlevelIteration` | TS5102 | Remove it |
| `"target": "ES5"` | TS5108 | `ES2015` or later |
| `"esModuleInterop": false` | TS5108 | Remove it: it is always on |
| `"allowSyntheticDefaultImports": false` | TS5108 | Remove it: it is always on |
| `"alwaysStrict": false` | TS5108 | Remove it: it is always on |
| `"module": "none"` | TS6046 | `commonjs`, or another module kind TypeScript 7 lists |

`"moduleResolution": "node"` (also `"node10"` and `"classic"`) and `"module":
"amd"`, `"umd"` or `"system"` are not on this list: `generate models` and
`tch-build` set both options themselves and accept a project that has them.
Your own `tsc` on TypeScript 7.1 does not (TS5108), and on 6.0 it reports
TS5107, so switch `moduleResolution` to `bundler` or `nodenext` when you move
it.

### 5. Generate the models

```bash
npx typed-clickhouse generate models
```

This writes `tch.generated.ts` to your source directory, `app/tch.generated.ts`
by default. Commit it. You can run it before step 6: the generator finds your
tables and views even though they do not pass `models` yet.

### 6. Pass each table and view its entry

Add the entry as the last argument. An `OlapTable` now needs its config
argument too: pass `{}` if you had none.

```diff
+import { models } from "./tch.generated";
+
-export const events = new OlapTable<Event>("events", { orderByFields: ["id"] });
+export const events = new OlapTable<Event>(
+  "events",
+  { orderByFields: ["id"] },
+  models.events,
+);
```

The import path is relative to the file that imports it: from
`app/tables/events.ts`, import `../tch.generated`. In an ES module project
(`"type": "module"`, `nodenext` resolution), end it in `.js`, as for any
relative import there: `./tch.generated.js`.

A `MaterializedView` takes the entry as its second argument, after the options
object: `models.<materializedViewName>`.

The key of a table is its name, or `` `${name}_${version}` `` when its config
sets a `version`: `models["events_1.0"]`. `tsc` lists every call that still
lacks the argument (`Expected 3 arguments, but got 2.` for a table, `Expected 2
arguments, but got 1.` for a view). Models that `db pull` wrote before 0.4 need
the same edit. Run `db pull` again, or edit them by hand. From 0.4 it writes
`new OlapTable<T>(name, config, models["<key>"])` with `import { models } from
"./tch.generated"` (`.js` at the end in an ES module project), and reminds you
to run `generate models`.

### 7. Import `tags` from core

For the tags core ships, change the import:

```diff
-import { tags } from "typia";
+import type { tags } from "@typed-clickhouse/core";
```

If you wrote `typia.tags.Format<"uuid">`, write `tags.Format<"uuid">`.

`tags` has `Format`, `Type`, `Pattern` and `TagBase`, in the same
`"typia.tag"` shape as typia 9.7.2's, so a model that already uses typia's tags
works and the two are interchangeable. It is type-only: with
`verbatimModuleSyntax` you must write `import type`. `tags.Format.Value` and
`tags.TagBase.IProps` are not provided.

Core does not ship typia's other tags (`MinLength`, `Minimum` and the rest).
If a model uses one, keep typia as a dev dependency (step 2) and keep a
type-only import of it for those tags, next to core's:

```typescript
import type { tags } from "@typed-clickhouse/core";
import type { tags as typiaTags } from "typia";

export interface Account {
  id: string & tags.Format<"uuid">;
  name: string & typiaTags.MinLength<2>;
  seats: number & typiaTags.Minimum<1>;
}
```

The generator still reads them: a tag whose check is an expression over
`$input` is honoured. A tag that calls a typia helper that is not ported, such
as `UniqueItems`, fails with `unsupported tag <kind> on <property>`.

### 8. Check the file in CI

```bash
npx typed-clickhouse generate models --check
```

It writes nothing. It exits `0` when the file is up to date, `1` when it is
missing or out of date, and `2` on an error. `plan`, `migrate` and `check`
write the file themselves before they compile, and so does `build`, in the copy
of the project it packages rather than in your tree. Plain `tsc` and your
application do not, so this is the step that stops a stale file from shipping.

Run it before `plan`, `migrate` or `check` in the same job: once one of them
has rewritten the file, `--check` passes whatever was committed.

A `~/.tch/config.toml` the CLI cannot read makes every command exit `1` before
it starts, `--check` included, which reads as a stale file. Do not bake a
broken one into a CI image.

### 9. Review the first plan before you migrate

Before the first `migrate` on 0.4, run `plan` against every environment, and
read it:

```bash
npx typed-clickhouse plan --clickhouse-url "$URL"
```

It should be empty, or list only changes you made. If it drops and recreates a
table, or modifies a Nested or named-tuple column, that you did not change, the
cause is [column order](#column-order). Either declare that row type as an
interface with its columns in the live table's order, or pin the keys in the
table's config to the live table's: `primaryKeyExpression` for the primary key
(the diff takes it in place of the `Key` columns), and `orderByFields` for the
ORDER BY. Then plan again until the plan is what you expect.

Do not let a deploy or CI job run `migrate` unattended for the first 0.4
release.

#### Column order

0.4 reads types with TypeScript 7, where 0.3 read them with TypeScript 5.9. The
two list the properties of some types in another order:

- `Pick` and `Omit` columns follow the order of the source type's declaration.
  0.3 used the order in which the key literal types happened to be created,
  which depends on the rest of the program: with `interface Base { id; region;
  tenant; x }`, `Omit<Base, "x">` gave `tenant, region, id` if another type had
  declared those names in that order first.
- `Record` over literal keys, and any other mapped type over a list of literal
  keys (`{ [K in "a" | "b"]: ... }`), keeps the compiler's order, which is now
  TypeScript 7's.
- A homomorphic mapped type (`Partial`, `Required`, `Readonly`, `{ [K in keyof
  S]: ... }`) follows `S`'s order, as in 0.3. So do the members an interface
  inherits from one, and each part of an intersection (`Partial<S> & { more:
  string }`).

The schema diff matches plain columns by name, so for most tables a new order
produces no DDL. Three things depend on the order:

- The primary key built from `Key` columns, which lists them in column order.
  With two `Key` columns or more, a new order is a new primary key, and `plan`
  drops and recreates the table.
- The table's `ORDER BY` when its config gives neither `orderByFields` nor
  `orderByExpression`: it falls back to that primary key.
- The fields of a Nested column (an object-typed property) and of a named
  tuple, which are compared by position. A new order shows as a `MODIFY
  COLUMN`.

`generate models` warns on stderr, once per table or view, when its `Key`
columns or the fields of one of those columns take their order from `Pick`,
`Omit` or another mapped type over a list of keys:

```
app/tables.ts:12: warning: models["events"]: the order of its Key columns (its primary key) comes from Pick, Omit or another mapped type over a list of keys, and may differ from typed-clickhouse 0.3's: the first plan on 0.4 can drop and recreate the table. Before the first migrate, see https://github.com/bayoudhi/typed-clickhouse/blob/main/MIGRATION.md#column-order
```

The warning changes neither the exit code nor the file, and it shows on every
run while the row type stays as it is: once the plan is what you expect, it
has nothing more to tell you. `plan` and `migrate` do not print it. A table
created after the upgrade simply gets the new order.

### 10. Stop using `WebApp`

`WebApp` is removed, with `getWebApp` and `getWebApps`. Serve HTTP with your
own framework.

### Also changed in 0.4

- **Column order.** A row type built with `Pick`, `Omit` or another mapped type
  over a list of keys can list its columns in another order than in 0.3. That
  changes nothing for plain columns, but it can change a primary key made of
  `Key` columns (and the `ORDER BY` that falls back to it), or the fields of a
  Nested or named-tuple column: see [Column order](#column-order).
- **Not supported yet.** Generation fails, with a message that names the
  property, on recursive types (inside a JSON column too), on index signatures
  and `Record` keys that are not `string` (number or template-literal keys),
  and on `Map`, `Set`, `RegExp` and typed arrays.
- **Line endings.** The check compares the file byte for byte. A
  `tch.generated.ts` checked out with CRLF line endings reads as stale, and so
  does one a formatter rewrote. Add `tch.generated.ts text eol=lf` to
  `.gitattributes`, and list the file in `.prettierignore`.
- **Failed builds fail.** A build with type errors or a generator error now
  stops the command with the compiler's and the generator's messages. The CLI
  no longer falls back to an earlier compiled output, which was stale, so an
  error that used to hide behind it can show up now.
- **Which TypeScript.** The generator always reads types with the TypeScript 7
  that ships with `@typed-clickhouse/cli`, which needs Node.js 20.19 or later
  on Node 20, or 22.12 or later.
  `tch-build` compiles with your project's TypeScript (6.0 or later), or with
  the 7.1 that ships with the CLI when the project has none.
- **Finding the library.** Only a file that imports `@typed-clickhouse/core`
  directly tells the generator where the library is. A wrapper package of your
  own that re-exports `OlapTable` is not recognised as the library.
- **Binaries.** `tch-tspc` is gone. `@typed-clickhouse/cli` ships `tch-build`,
  which generates and compiles, and `tch-generate`; `tch-runner` is unchanged.
  With three commands in the package, `npx @typed-clickhouse/cli <command>`
  stops working: use `npx -p @typed-clickhouse/cli typed-clickhouse <command>`
  (see step 1).
- **Validation.** Rows are validated as before. The runtime validators
  reproduce typia 9.7.2's verdicts, and a parity suite pins that. One
  exception, the one place 0.4 is stricter: a row type that is a class has its
  `private` and `protected` properties validated too, where typia skipped
  them.
- **`schema` and `allowExtraFields` are gone.** An `OlapTable`, a materialized
  view's `targetTable` included, no longer has the `schema` field (the JSON
  schema the plugin injected) nor `allowExtraFields`. Code that read them must
  stop.

---

## Upgrading within 0.x: plans stop repeating no-op changes

Plans used to report changes that applying never removed: date-time string
columns, `Delta`/`Gorilla` codecs on 8-byte types, nullable named-tuple fields,
views whose declared `baseTables` differ from their SQL, and views that call
functions in upper case (`COUNT(`, `SUM(`) or join a parameterized view. After upgrading,
those disappear, and a plan against an unchanged deployment is empty.

One change can appear once. The CLI now reads nullability inside named tuples
correctly. If a live column has a `Nullable` tuple field that your code declares
non-nullable, that mismatch was previously invisible and now shows as a
`MODIFY COLUMN`. It is real: either apply it, or declare the field nullable to
match the table.

Editing only a view's `baseTables` no longer recreates the view, since its
definition is unchanged. The new list still takes effect for dependency
ordering.

---

## Before you start

`typed-clickhouse` is a ClickHouse schema-migration tool. It is a deliberately
narrowed fork, and these capabilities were removed rather than renamed:

| Removed | What it was |
| --- | --- |
| Streaming | `Stream`, `DeadLetterQueue`, Kafka/Redpanda transport, streaming functions |
| Workflows | `Task`, `Workflow`, the Temporal integration |
| Ingest APIs | `IngestApi`, `IngestPipeline`, the HTTP ingest server |
| The dev server | `moose dev`, `moose prod`, the local Docker infrastructure it managed |
| Scaffolding | `moose init`, `moose template` |

A project that imports `Stream`, `IngestPipeline`, `Task` or `Workflow`, or that
runs `moose dev` as its development loop, has no migration path here. Stay on
the version you are on.

What survives is the ClickHouse half: `OlapTable`, `View`, `MaterializedView`,
`SelectRowPolicy`, `SqlResource`, the typed query layer (`QueryClient`,
`defineQueryModel`, `createQueryHandler`), and the plan/migrate/`db pull`/seed
commands that operate on them.

---

## 1. Dependencies

```diff
 {
   "dependencies": {
-    "@bayoudhi/moose-lib-serverless": "0.7.13"
+    "@typed-clickhouse/core": "0.1.0"
   },
   "devDependencies": {
-    "@bayoudhi/moose-cli": "1.0.0"
+    "@typed-clickhouse/cli": "0.1.0"
   }
 }
```

The version number going *backwards* (0.7.13 → 0.1.0) is intentional: this is a
new package line starting from 0.1.0, not a downgrade. Nothing keys behaviour off
the release version — the state-compatibility guard uses the infrastructure map's
own `data_model_version`, so 0.1.0 is safe to ship and safe to adopt.

Then reinstall so the new binaries land in `node_modules/.bin`:

```bash
rm -rf node_modules && npm install     # or pnpm install / yarn install
```

## 2. Imports

The specifier changes. The import surface does not.

```diff
-import { OlapTable, MaterializedView, QueryClient } from "@bayoudhi/moose-lib-serverless";
+import { OlapTable, MaterializedView, QueryClient } from "@typed-clickhouse/core";
```

Every symbol you imported before is still exported under the same name — including
the six that still read `MOOSE`:

```ts
import {
  MOOSE_RLS_ROLE,
  MOOSE_RLS_USER,
  MOOSE_RLS_SETTING_PREFIX,
  MOOSE_RUNTIME_ENV_PREFIX,
  mooseRuntimeEnv,
  mooseEnvSecrets,          // deprecated alias of mooseRuntimeEnv
} from "@typed-clickhouse/core";
```

They keep their names on purpose. `MOOSE_RLS_ROLE` and friends *are* the names of
ClickHouse objects in your live database (see §7), and renaming the constants
without renaming the objects would be worse than leaving both. Your code needs no
edit beyond the specifier.

A find-and-replace over your source is enough:

```bash
grep -rl '@bayoudhi/moose-lib-serverless' src app \
  | xargs sed -i '' 's|@bayoudhi/moose-lib-serverless|@typed-clickhouse/core|g'
```

## 3. The CLI

```diff
-npx moose plan --clickhouse-url "$URL"
+npx typed-clickhouse plan --clickhouse-url "$URL"
```

The binary is `typed-clickhouse`. The subcommands, flags and output are unchanged
for everything that survived the narrowing.

If your `package.json` had a `moose` script alias, point it at the new binary:

```diff
   "scripts": {
-    "moose": "moose",
-    "build": "moose build"
+    "tch": "typed-clickhouse",
+    "build": "typed-clickhouse build"
   }
```

The helper binary the CLI spawns to run your compiled models was renamed too,
from `moose-runner` to `tch-runner`. You only need to know this if you invoked
it directly; the CLI resolves it itself.

## 4. Config file

```bash
git mv moose.config.toml tch.config.toml
```

**Optional but recommended.** `moose.config.toml` is still read as a fallback, so
an unmigrated project keeps working. Only the name the CLI *writes* changed. The
file's contents are unchanged.

If you keep the old name, expect it to stop being read in a future major version.

## 5. Environment variables

The prefix moved from `MOOSE_` to `TCH_`. **The old names are not read at all** —
there is no fallback here, unlike the config file. A `MOOSE_`-prefixed variable
is silently ignored, which looks like "my config is being ignored" rather than an
error, so this is the change most likely to bite.

The ones a real project sets:

| Before | After |
| --- | --- |
| `MOOSE_CLICKHOUSE_CONFIG__URL` | `TCH_CLICKHOUSE_CONFIG__URL` |
| `MOOSE_CLICKHOUSE_CONFIG__HOST` | `TCH_CLICKHOUSE_CONFIG__HOST` |
| `MOOSE_CLICKHOUSE_CONFIG__HOST_PORT` | `TCH_CLICKHOUSE_CONFIG__HOST_PORT` |
| `MOOSE_CLICKHOUSE_CONFIG__USER` | `TCH_CLICKHOUSE_CONFIG__USER` |
| `MOOSE_CLICKHOUSE_CONFIG__PASSWORD` | `TCH_CLICKHOUSE_CONFIG__PASSWORD` |
| `MOOSE_CLICKHOUSE_CONFIG__DB_NAME` | `TCH_CLICKHOUSE_CONFIG__DB_NAME` |
| `MOOSE_CLICKHOUSE_CONFIG__USE_SSL` | `TCH_CLICKHOUSE_CONFIG__USE_SSL` |
| `MOOSE_CLICKHOUSE_CONFIG__RLS_USER` | `TCH_CLICKHOUSE_CONFIG__RLS_USER` |
| `MOOSE_CLICKHOUSE_CONFIG__RLS_PASSWORD` | `TCH_CLICKHOUSE_CONFIG__RLS_PASSWORD` |
| `MOOSE_LOGGER__LEVEL` | `TCH_LOGGER__LEVEL` |
| `MOOSE_LOGGER__STDOUT` | `TCH_LOGGER__STDOUT` |
| `MOOSE_LOGGER__OTLP_ENDPOINT` | `TCH_LOGGER__OTLP_ENDPOINT` |

`RLS_USER` and `RLS_PASSWORD` are the credentials the query layer uses when a
`SelectRowPolicy` is in play — the pair a multi-tenant project must set. Miss
them and row-policy-protected queries fail to authenticate.

The rule is mechanical for anything not listed: `MOOSE_<REST>` becomes
`TCH_<REST>`, double underscores and all.

```bash
sed -i '' 's/^MOOSE_/TCH_/' .env .env.dev .env.prod .env.local 2>/dev/null
```

Check your CI secrets and deployment manifests too — those are the copies a `sed`
over the repository misses.

A handful of one-off variables moved as well: `MOOSE_SOURCE_DIR` →
`TCH_SOURCE_DIR`, `MOOSE_CLIENT_ONLY` → `TCH_CLIENT_ONLY`,
`MOOSE_DISABLE_COMPILER_LOGS` → `TCH_DISABLE_COMPILER_LOGS`.

## 6. Project directories

Two directories moved, both of which you should gitignore:

```diff
-.moose/
+.tch/
```

Compiled output now lands in `.tch/compiled` instead of `.moose/compiled` (unless
your `tsconfig.json` sets an explicit `outDir`, which is still honoured), and the
CLI's own per-project scratch directory is `.tch/`. Delete the stale `.moose/`
directory; nothing reads it.

## 7. Your user-level CLI directory

This is separate from the project-local `.moose/` → `.tch/` rename in the
previous section. The CLI also keeps a directory in your **home** directory,
which moved the same way:

```diff
-~/.moose/
+~/.tch/
```

It holds two things, and unlike `tch.config.toml`, **neither has a fallback to
the old location** — the CLI only ever looks in `~/.tch/`:

- `~/.tch/config.toml` — global CLI settings (currently just logger config).
  If you had customized `~/.moose/config.toml`, the new CLI won't read it and
  silently falls back to defaults.
- `~/.tch/machine_id` — an anonymous tracking ID generated on first run. If
  `~/.tch/machine_id` doesn't exist, the CLI silently generates a new one the
  next time it runs, so anything keyed on the old ID (e.g. usage analytics
  continuity) resets.

Neither loss is destructive — both files are regenerated with sensible
defaults — but if you want continuity, copy them across yourself:

```bash
mkdir -p ~/.tch
cp ~/.moose/config.toml ~/.tch/config.toml 2>/dev/null
cp ~/.moose/machine_id ~/.tch/machine_id 2>/dev/null
```

The stale `~/.moose/` directory is not deleted automatically; remove it once
you've copied anything you want to keep.

## 8. Stored state: the first run will refuse

**This is the one step that requires a deliberate action against your database.**

The CLI records the infrastructure map it last applied in a ClickHouse table so
it can diff against it. Maps written by the old CLI carry no `data_model_version`
field, and the compatibility guard refuses to diff against a map whose data model
it cannot identify. Your first command fails with a refusal, not a plan.

This is the guard working. The alternative — diffing against a map it cannot
fully interpret — would produce a plan that drops resources it failed to parse.

The remedy is to discard the stored map:

```sql
DELETE FROM _MOOSE_STATE WHERE key LIKE 'infra_map_%';
```

Run it against the same ClickHouse database the CLI connects to. Then:

```bash
npx typed-clickhouse plan --clickhouse-url "$TCH_CLICKHOUSE_CONFIG__URL"
```

**No tables are dropped by this.** The map is a record of what the tool believes
it created, not the data itself. With no stored map, the CLI reads the live
database directly and re-adopts what it finds: existing tables, views and
materialized views are matched against your code by name and left in place. The
plan you get should be empty, or contain only changes you actually made to your
models. Read it before applying it — if it proposes dropping something, stop and
work out why rather than confirming.

`_MOOSE_STATE` keeps its name. Renaming the table would orphan the state of every
existing project, which is a far worse outcome than a table with a legacy name.
The same reasoning applies to a few other things baked into your live database,
which are **unchanged** and require no action from you:

- the `moose_rls_role` role and `moose_rls_user` user, created by row-policy DDL
- the `SQL_moose_rls_<column>` custom setting names referenced by row policies
- the `[MOOSE_METADATA:DO_NOT_MODIFY]` prefix on column comments, which carries
  enum and type metadata the CLI parses back out

## 9. Keyring credentials

If you let the old CLI save a ClickHouse URL to your OS keychain, it is stored
under the service name `moose-cli_{project}`. The new CLI looks under
`typed-clickhouse_{project}` and will not find it, so it behaves as if you had
never saved one.

Either re-enter it when prompted:

```bash
npx typed-clickhouse db pull       # prompts and re-saves under the new name
```

or bypass the keychain entirely:

```bash
npx typed-clickhouse plan --clickhouse-url "clickhouse://user:pass@host:8443/db"
```

The old entry is left in your keychain. Delete it by hand if you want it gone
(macOS: Keychain Access, search `moose-cli`).

---

## Checklist

```
[ ] No Stream / IngestPipeline / Task / Workflow imports, no `moose dev` loop
[ ] package.json dependencies swapped, node_modules reinstalled
[ ] import specifiers updated
[ ] On 0.4 or later: "Upgrading from 0.3 to 0.4" done, tch.generated.ts committed
[ ] moose.config.toml renamed to tch.config.toml (optional)
[ ] MOOSE_* environment variables renamed to TCH_*, including CI and deploys
[ ] .gitignore: .moose/ -> .tch/, stale .moose/ deleted
[ ] ~/.moose/ config.toml and machine_id copied to ~/.tch/ if you want continuity
[ ] DELETE FROM _MOOSE_STATE WHERE key LIKE 'infra_map_%'
[ ] ClickHouse URL re-entered, or passed with --clickhouse-url
[ ] `typed-clickhouse plan` reviewed and empty before anything is applied
```
