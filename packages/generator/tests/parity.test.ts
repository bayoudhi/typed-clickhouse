import { expect } from "chai";
import * as fs from "node:fs";
import * as path from "node:path";
import { inspect } from "node:util";
import { isInterfaceDeclaration } from "typescript/ast";
// The runtime half of the validators, from lib's source: the generator itself
// never loads it, but this test checks what the trees it builds accept.
import {
  compileValidators,
  toInsertableNode,
  type ExpressionCheck,
  type ExpressionSource,
  type TagCheck,
  type ValidationNode,
} from "../../lib/src/validation";
import type { Column } from "@typed-clickhouse/lib/dataModels/dataModelTypes";
import { PARITY_ROWS } from "../../lib/tests/parity/rows";
import { toColumns } from "../src/columns/typeConvert";
import { toValidationNode } from "../src/validation/toValidationNode";
import { withTempProject } from "./helpers/tempProject";

// What typia 0.3.2's validators said about every row of the parity corpus
// (packages/lib/tests/parity/README.md). The trees the generator builds, run
// through lib's runtime, must say the same about every row: for T and for
// Insertable<T>.

const PARITY_DIR = path.resolve(__dirname, "../../lib/tests/parity");
const MODELS = path.join(PARITY_DIR, "models.ts");

interface Verdicts {
  readonly full: readonly boolean[];
  readonly insert: readonly boolean[];
}

const VERDICTS: Readonly<Record<string, Verdicts>> = JSON.parse(
  fs.readFileSync(path.join(PARITY_DIR, "verdicts-0.3.2.json"), "utf8"),
);

/**
 * The tree the runtime takes: each expression's source turned into the
 * function the generated file would write out for it.
 */
function toRuntimeNode(node: ValidationNode<ExpressionSource>): ValidationNode {
  const tag = (check: TagCheck<ExpressionSource>): TagCheck<ExpressionCheck> =>
    check.kind === "internal" ?
      check
    : {
        ...check,
        check: new Function(
          "input",
          "return " + check.source.replaceAll("$input", "input"),
        ) as (input: any) => boolean,
      };
  switch (node.kind) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return { kind: node.kind, tags: node.tags.map(tag) };
    case "array":
      return {
        kind: "array",
        element: toRuntimeNode(node.element),
        tags: node.tags.map(tag),
      };
    case "tuple":
      return {
        kind: "tuple",
        elements: node.elements.map(toRuntimeNode),
        rest: node.rest === undefined ? undefined : toRuntimeNode(node.rest),
      };
    case "object":
      return {
        kind: "object",
        properties: node.properties.map((property) => ({
          ...property,
          node: toRuntimeNode(property.node),
        })),
        index: node.index === undefined ? undefined : toRuntimeNode(node.index),
      };
    case "union":
      return { kind: "union", members: node.members.map(toRuntimeNode) };
    default:
      return node;
  }
}

/**
 * `fn`'s result, with console.log silenced while it runs. toColumns keeps
 * lib's `[CompilerPlugin]` notes (for instance on `Format<"email">`, which
 * has no column type of its own); they are not what this test checks.
 */
function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

interface Built {
  readonly node: ValidationNode<ExpressionSource>;
  readonly columns: readonly Column[];
}

/** The tree and the table columns of every corpus interface. */
function buildCorpus(): Map<string, Built> {
  const tsconfig = JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "CommonJS",
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
    },
    files: [MODELS],
  });
  return withTempProject({ "tsconfig.json": tsconfig }, (project) => {
    const sourceFile = project.program.getSourceFile(MODELS);
    if (sourceFile === undefined) throw new Error(`${MODELS} not found`);
    const built = new Map<string, Built>();
    for (const statement of sourceFile.statements) {
      if (!isInterfaceDeclaration(statement)) continue;
      const type = project.checker.getTypeAtLocation(statement);
      built.set(statement.name.text, {
        node: toValidationNode(
          type,
          project.checker,
          project.locate(statement),
        ),
        // OlapTable's columns: no index signatures.
        columns: quietly(() =>
          toColumns(type, project.checker, { allowIndexSignatures: false }),
        ),
      });
    }
    return built;
  });
}

describe("parity with typia 0.3.2's verdicts", function () {
  let corpus: Map<string, Built>;

  before(function () {
    corpus = buildCorpus();
  });

  it("covers every corpus interface, one verdict per row", function () {
    expect([...corpus.keys()].sort()).to.deep.equal(
      Object.keys(VERDICTS).sort(),
    );
    expect(Object.keys(PARITY_ROWS).sort()).to.deep.equal(
      Object.keys(VERDICTS).sort(),
    );
    for (const [name, verdicts] of Object.entries(VERDICTS)) {
      const rows = PARITY_ROWS[name];
      expect(verdicts.full, `${name} full`).to.have.length(rows.length);
      expect(verdicts.insert, `${name} insert`).to.have.length(rows.length);
    }
  });

  for (const [name, verdicts] of Object.entries(VERDICTS)) {
    const rows = PARITY_ROWS[name] ?? [];

    it(`${name}: ${rows.length} rows, T and Insertable<T>`, function () {
      const built = corpus.get(name);
      if (built === undefined) throw new Error(`no tree built for ${name}`);
      const node = toRuntimeNode(built.node);
      const validators = {
        full: compileValidators<unknown>(node),
        insert: compileValidators<unknown>(
          toInsertableNode(node, built.columns),
        ),
      };

      const mismatches: string[] = [];
      rows.forEach((row, i) => {
        for (const set of ["full", "insert"] as const) {
          const got = validators[set].is(row);
          const want = verdicts[set][i];
          if (got !== want) {
            mismatches.push(
              `${name} row ${i} (${set}): typia said ${want}, got ${got}: ${inspect(row, { depth: 4, breakLength: Infinity, compact: true })}`,
            );
          }
        }
      });
      expect(mismatches, mismatches.join("\n")).to.deep.equal([]);
    });
  }
});
