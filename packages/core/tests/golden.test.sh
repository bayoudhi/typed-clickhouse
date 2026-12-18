#!/usr/bin/env bash
# Asserts that building the fixture app with `tch-build` (generated metadata,
# no compiler plugin) emits the same schema JSON as the published 0.7.13
# artifact captured in golden/baseline.json. Only metadata.source.line may
# differ (see normalize() below).
#
# This is the phase gate. Everything else verifies that the build produces
# *something*; this verifies it produces the *same* thing.
#
# The project compiles with the TypeScript named by PROJECT_TS (default 6.0.3);
# the gate runs once per compiler we support. It runs the bundled CLI, so
# build lib, core and the cli first (pnpm build).
set -euo pipefail
cd "$(dirname "$0")"
TESTS_DIR=$PWD
REPO=$(cd ../../.. && pwd)
PROJECT_TS=${PROJECT_TS:-6.0.3}

for bin in tch-build tch-generate; do
  [ -f "$REPO/apps/cli-npm/dist/$bin.js" ] || {
    echo "FAIL: $REPO/apps/cli-npm/dist/$bin.js is missing — run pnpm build first"
    exit 1
  }
done

[ -f golden/baseline.json ] || { echo "FAIL: no baseline — run capture-baseline.sh first"; exit 1; }

PKG=$(cd .. && pnpm pack --pack-destination /tmp | tail -1)

# Copy to a unique filename. Package managers key their content-addressed store
# on the tarball path, so republishing the same version under the same name can
# silently install a stale copy and turn this gate into a no-op.
UNIQ="/tmp/golden-$(date +%s)-$(basename "$PKG")"
cp "$PKG" "$UNIQ"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK" "$UNIQ"' EXIT

# Same layout as capture-baseline.sh: tch-runner's dmv2-serializer loads
# ./dist/app/index.js, so the fixture is a the library app, not a loose module.
cp -R fixtures/app fixtures/tsconfig.json "$WORK/"
cd "$WORK"

# npm, not pnpm, on purpose: a flat node_modules is the second resolution shape
# worth covering, complementing the strict-hoisting fixture in
# hoisting-regression.sh.
npm init -y >/dev/null
npm install --silent "$UNIQ" "typescript@${PROJECT_TS}"

# Generates app/tch.generated.ts, then compiles with the project's own
# TypeScript, which the install above made PROJECT_TS.
node "$REPO/apps/cli-npm/dist/tch-build.js"

# The file tch-build just wrote is the one tch-generate would write.
node "$REPO/apps/cli-npm/dist/tch-generate.js" --check || {
  echo "FAIL: tch-generate --check says the file tch-build just wrote is stale" >&2
  exit 1
}

npx tch-runner dmv2-serializer > raw.json 2>runner.log || {
  echo "FAIL: tch-runner failed; stderr follows:" >&2
  cat runner.log >&2
  exit 1
}

# Extraction matches capture-baseline.sh. Both sides are then re-serialized
# through the SAME writer before comparison, for two reasons:
#
#   1. golden/baseline.json is committed, and lint-staged runs `prettier --write`
#      on *.json. Prettier collapses short arrays onto one line, so the file in
#      git is no longer byte-identical to what json.dump produced. Comparing
#      text would report formatting as drift.
#   2. metadata.source.file records an absolute path containing the mktemp
#      directory, which differs on every run and between capture and replay.
#
# metadata.source.line is dropped from both sides. It is a line of
# dist/app/index.js, and the baseline's (552, 353, 48) are lines of the file the
# compiler plugin had inflated with generated schema code; the same constructors
# now sit on the lines of a plain compile of the fixture. Nothing in the schema
# depends on it.
#
# Normalizing both sides identically compares content, which is the thing that
# must not drift.
python3 - "$TESTS_DIR/golden/baseline.json" expected.json actual.json <<'PY'
import json, re, sys

baseline_path, expected_out, actual_out = sys.argv[1:4]

raw = open("raw.json", encoding="utf-8").read()
try:
    doc = json.loads(raw)
except json.JSONDecodeError:
    # Fall back to the first balanced JSON value in the stream.
    start = min((i for i in (raw.find("{"), raw.find("[")) if i != -1), default=-1)
    if start == -1:
        sys.exit("no JSON found in tch-runner output")
    doc, _ = json.JSONDecoder().raw_decode(raw[start:])

TEMP_PATH = re.compile(r"^/.*/(dist/app/[^\"]+)$")

def normalize(node, path=()):
    """Replace run-specific absolute paths with a stable token, and drop every
    metadata.source.line."""
    if isinstance(node, dict):
        in_source = path[-2:] == ("metadata", "source")
        return {
            k: normalize(v, path + (k,))
            for k, v in node.items()
            if not (in_source and k == "line")
        }
    if isinstance(node, list):
        return [normalize(v, path) for v in node]
    if isinstance(node, str):
        m = TEMP_PATH.match(node)
        if m:
            return "<WORKDIR>/" + m.group(1)
    return node

def write(obj, path):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(normalize(obj), fh, indent=2, sort_keys=True)
        fh.write("\n")

write(json.load(open(baseline_path, encoding="utf-8")), expected_out)
write(doc, actual_out)
PY

if diff -u expected.json actual.json; then
  echo "PASS: tch-build on TypeScript ${PROJECT_TS} matches the published 0.7.13 baseline"
else
  echo "FAIL: schema output drifted from the baseline"
  exit 1
fi
