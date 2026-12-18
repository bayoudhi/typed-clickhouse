#!/usr/bin/env bash
# Builds the fixture app with `tch-build` in a project laid out the way pnpm's
# strict (isolated) node_modules does, with its own TypeScript 6.0.3, and checks
# that nothing about that layout breaks the build.
#
# What can go wrong there:
#   - core and the CLI are installed from their packed tarballs, behind pnpm's
#     symlinks. Core must resolve for the generator (which reads the model types
#     with the TypeScript 7 that the CLI depends on) and for the project's own
#     compiler (6.0.3, a different major version) alike, and the CLI's
#     TypeScript 7 must resolve from where pnpm put the CLI, not the project's;
#   - core's published declarations must type-check under 6.0: a regression
#     that turns `tags` into a value there only shows up in an installed copy;
#   - the build can succeed and still leave a project whose resources were
#     never handed their generated metadata.
#
# The CLI's tarball packs its dist/ (the bundled tch-build and tch-generate),
# so build lib and the cli first (pnpm build).
set -euo pipefail
cd "$(dirname "$0")"
REPO=$(cd ../../.. && pwd)

[ -f "$REPO/apps/cli-npm/dist/tch-build.js" ] || {
  echo "FAIL: $REPO/apps/cli-npm/dist/tch-build.js is missing — run pnpm build first"
  exit 1
}

PKG=$(cd .. && pnpm pack --pack-destination /tmp | tail -1)
CLI_PKG=$(cd "$REPO/apps/cli-npm" && pnpm pack --pack-destination /tmp | tail -1)
# A unique name, so pnpm's store cannot hand back an older copy of the same
# version (see golden.test.sh).
CLI_UNIQ="/tmp/hoisting-$(date +%s)-$(basename "$CLI_PKG")"
cp "$CLI_PKG" "$CLI_UNIQ"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK" "$CLI_UNIQ"' EXIT

# tch-runner's dmv2-serializer loads ./dist/app/index.js, so the fixture is
# laid out as a typed-clickhouse app, not a loose module.
cp -R fixtures/app fixtures/tsconfig.json "$WORK/"
cd "$WORK"

cat > package.json <<'JSON'
{
  "name": "hoisting-fixture",
  "private": true,
  "dependencies": {
    "typescript": "6.0.3"
  }
}
JSON

cat > .npmrc <<'RC'
node-linker=isolated
shamefully-hoist=false
RC

pnpm add "$PKG" "$CLI_UNIQ" >/dev/null
pnpm install >/dev/null

echo "typescript copies installed:"
find node_modules/.pnpm -maxdepth 1 -name 'typescript@*' -type d | sed 's|.*/||'

# A file that uses core's `tags` where a published type is needed and nothing
# else: in type positions, outside any table. Core declares `tags` as a
# namespace of types; if its published .d.ts ever makes it a value, each of
# these stops being a type and tch-build fails to compile the project. The
# golden fixture does not carry it, so the baseline stays what it is.
cat > app/tags-usage.ts <<'TS'
import { tags } from "@typed-clickhouse/core";

export type Stamp = string & tags.Format<"date-time">;
export type Count = number & tags.Type<"int32">;
export type Prefixed = string & tags.Pattern<"^a">;
export type Custom = string &
  tags.TagBase<{ kind: "x"; target: "string"; value: undefined }>;
TS

set +e
OUT=$(node_modules/.bin/tch-build 2>&1)
CODE=$?
set -e

echo "$OUT"

# 1. It built: no errors from either TypeScript, the generator's or the
#    project's.
if [ $CODE -ne 0 ]; then
  echo "FAIL: tch-build exited $CODE"
  exit 1
fi

# 2. The generator ran on the CLI's TypeScript 7, not on the project's 6.0.3,
#    and the project compiled with its own 6.0.3, not with the CLI's 7: tch-build
#    names both.
if ! echo "$OUT" | grep -q '^Read model types with TypeScript 7\.'; then
  echo "FAIL: tch-build did not report reading the model types with TypeScript 7"
  exit 1
fi
if ! echo "$OUT" | grep -qx 'Compiling with TypeScript 6\.0\.3'; then
  echo "FAIL: tch-build did not report compiling with the project's TypeScript 6.0.3"
  exit 1
fi

# 3. It generated the metadata. "Float64" is a ClickHouse column type. It
#    appears nowhere in the fixture source (which says `count: number`); it is
#    in the file only because the generator derived the columns from the row
#    types.
if [ ! -f app/tch.generated.ts ]; then
  echo "FAIL: tch-build wrote no app/tch.generated.ts"
  exit 1
fi
if ! grep -q 'Float64' app/tch.generated.ts; then
  echo "FAIL: app/tch.generated.ts carries no columns — nothing was derived from the row types"
  exit 1
fi

# 4. The compiled project holds no resource that was left without metadata.
#    That message is core's own, thrown when a resource is constructed without
#    its generated entry, so a grep of the compiled files proves little; the
#    serializer loads the compiled app and constructs every resource, under
#    this layout.
if grep -rq 'has no generated metadata' dist; then
  echo "FAIL: the compiled output mentions missing generated metadata"
  exit 1
fi
set +e
SERIALIZED=$(npx tch-runner dmv2-serializer 2>&1)
SERIALIZER_CODE=$?
set -e
if echo "$SERIALIZED" | grep -q 'has no generated metadata'; then
  echo "FAIL: a resource was constructed without its generated metadata:"
  echo "$SERIALIZED"
  exit 1
fi
if [ $SERIALIZER_CODE -ne 0 ]; then
  echo "FAIL: tch-runner dmv2-serializer exited $SERIALIZER_CODE:"
  echo "$SERIALIZED"
  exit 1
fi

echo "PASS: built cleanly under strict hoisting with the installed CLI: compiled by TypeScript 6.0.3, models generated by TypeScript 7"
