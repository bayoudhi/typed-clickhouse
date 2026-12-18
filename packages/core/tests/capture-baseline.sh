#!/usr/bin/env bash
# Captures the schema JSON that building the fixture app with `tch-build`
# produces from THIS source tree: core's packed tarball, the bundled CLI
# (apps/cli-npm/dist), no compiler plugin.
#
# Produces golden/baseline.json - the serialized model registry the Rust CLI
# consumes - which golden.test.sh asserts a build still reproduces.
#
# Do NOT run this to make the golden gate pass. The baseline committed to git
# was captured once from the published @bayoudhi/moose-lib-serverless@0.7.13,
# built with its compiler plugin, and golden.test.sh proves that the plugin-free
# build reproduces it. That pipeline, and the fixture it ran, are gone, so
# this script now re-captures from the current build, which is only right for
# a deliberate change to the schema the library emits: run it, review the diff
# of baseline.json like code, and commit it with the change that caused it.
# `metadata.source.line` always changes with the fixture and is ignored by the
# gate.
#
# golden/exports.json is NOT produced here. This fork intentionally narrows
# the export surface (streaming/workflow/HTTP-API exports removed), so there
# is no "published baseline" for exports anymore -- it is a snapshot of the
# current local build. Regenerate it with:
#   pnpm --filter @typed-clickhouse/core build
#   node -e 'const m=require("./dist/index.js");require("fs").writeFileSync("tests/golden/exports.json",JSON.stringify(Object.keys(m).sort(),null,2)+"\n")'
# from packages/core, then review the diff before committing.
#
# Build lib, core and the cli first (pnpm build).
set -euo pipefail
cd "$(dirname "$0")"
TESTS_DIR=$PWD
REPO=$(cd ../../.. && pwd)
PROJECT_TS=${PROJECT_TS:-6.0.3}

[ -f "$REPO/apps/cli-npm/dist/tch-build.js" ] || {
  echo "FAIL: $REPO/apps/cli-npm/dist/tch-build.js is missing — run pnpm build first"
  exit 1
}

PKG=$(cd .. && pnpm pack --pack-destination /tmp | tail -1)
# A unique filename, for the reason given in golden.test.sh.
UNIQ="/tmp/capture-$(date +%s)-$(basename "$PKG")"
cp "$PKG" "$UNIQ"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK" "$UNIQ"' EXIT

# tch-runner's dmv2-serializer loads ./dist/app/index.js, so the fixture has
# to be laid out as a typed-clickhouse app rather than a loose module.
cp -R fixtures/app fixtures/tsconfig.json "$WORK/"
cd "$WORK"

npm init -y >/dev/null
npm install --silent "$UNIQ" "typescript@${PROJECT_TS}"

# Generates app/tch.generated.ts, then compiles with the project's TypeScript.
node "$REPO/apps/cli-npm/dist/tch-build.js"

# The serializer prints the serialized model registry; this is the artifact
# the Rust CLI consumes and therefore the thing that must not drift.
npx tch-runner dmv2-serializer > raw.json 2>runner.log || {
  echo "tch-runner failed; stderr follows:" >&2
  cat runner.log >&2
  exit 1
}

# The runner may interleave log lines with the JSON payload. Extract the JSON
# document only, and record the method here because golden.test.sh must extract
# it identically or the comparison is meaningless.
python3 - "$TESTS_DIR/golden/baseline.json" <<'PY'
import json, sys

raw = open("raw.json", encoding="utf-8").read()
try:
    doc = json.loads(raw)
except json.JSONDecodeError:
    # Fall back to the first balanced JSON value in the stream.
    start = min((i for i in (raw.find("{"), raw.find("[")) if i != -1), default=-1)
    if start == -1:
        sys.exit("no JSON found in tch-runner output")
    doc, _ = json.JSONDecoder().raw_decode(raw[start:])

with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2, sort_keys=True)
    fh.write("\n")
PY

echo "Baseline captured from tch-build on TypeScript ${PROJECT_TS}"
echo "  schema: $(wc -c < "$TESTS_DIR/golden/baseline.json" | tr -d ' ') bytes"
echo "(golden/exports.json is not touched by this script -- see the header comment)"
