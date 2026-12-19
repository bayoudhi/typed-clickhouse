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
  type ExpressionSource,
  type ValidationNode,
} from "../../lib/src/validation";
import type { Column } from "@typed-clickhouse/lib/dataModels/dataModelTypes";
import { PARITY_ROWS } from "../../lib/tests/parity/rows";
import { toColumns } from "../src/columns/typeConvert";
import { emitGeneratedFile } from "../src/emit";
import { toValidationNode } from "../src/validation/toValidationNode";
import { loadModels } from "./helpers/fixtures";
import { toRuntimeNode } from "./helpers/runtimeNode";
import { withTempProject } from "./helpers/tempProject";

// What typia 0.3.2's validators said about every row of the parity corpus
// (packages/lib/tests/parity/README.md). The trees the generator builds, run
// through lib's runtime, must say the same about every row: for T and for
// Insertable<T>. So must the checks the generated file writes from those
// trees: `is`, and `insertIs` (or `is` when the file writes none).

const PARITY_DIR = path.resolve(__dirname, "../../lib/tests/parity");
const MODELS = path.join(PARITY_DIR, "models.ts");

interface Verdicts {
  readonly full: readonly boolean[];
  readonly insert: readonly boolean[];
}

const VERDICTS: Readonly<Record<string, Verdicts>> = JSON.parse(
  fs.readFileSync(path.join(PARITY_DIR, "verdicts-0.3.2.json"), "utf8"),
);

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
        columns: toColumns(type, project.checker, {
          allowIndexSignatures: false,
        }),
      });
    }
    return built;
  });
}

/** The generated file holding a table for every corpus interface, loaded. */
function loadGenerated(corpus: Map<string, Built>): Record<string, any> {
  return loadModels(
    emitGeneratedFile(
      [...corpus].map(([name, built]) => ({
        kind: "table",
        key: name,
        columns: built.columns,
        validation: built.node,
        rowTypeImport: undefined,
      })),
      {
        generatedFilePath: path.join(PARITY_DIR, "tch.generated.ts"),
        esm: false,
      },
    ),
  );
}

describe("parity with typia 0.3.2's verdicts", function () {
  let corpus: Map<string, Built>;
  let generated: Record<string, any>;

  before(function () {
    corpus = buildCorpus();
    generated = loadGenerated(corpus);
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

  it("writes insertIs for ComputedRow only, the table with computed and defaulted columns", function () {
    expect(
      Object.keys(generated).filter((name) => "insertIs" in generated[name]),
    ).to.deep.equal(["ComputedRow"]);
  });

  for (const [name, verdicts] of Object.entries(VERDICTS)) {
    const rows = PARITY_ROWS[name] ?? [];

    it(`${name}: ${rows.length} rows, T and Insertable<T>`, function () {
      const built = corpus.get(name);
      if (built === undefined) throw new Error(`no tree built for ${name}`);
      const node = toRuntimeNode(built.node);
      const entry = generated[name];
      const checks: readonly {
        readonly label: string;
        readonly set: keyof Verdicts;
        readonly is: (input: unknown) => unknown;
      }[] = [
        { label: "full", set: "full", is: compileValidators<unknown>(node).is },
        {
          label: "insert",
          set: "insert",
          is: compileValidators<unknown>(toInsertableNode(node, built.columns))
            .is,
        },
        { label: "generated is", set: "full", is: entry.is },
        {
          label: "generated insert",
          set: "insert",
          is: entry.insertIs ?? entry.is,
        },
      ];

      const mismatches: string[] = [];
      rows.forEach((row, i) => {
        for (const { label, set, is } of checks) {
          const got = is(row);
          const want = verdicts[set][i];
          if (got !== want) {
            mismatches.push(
              `${name} row ${i} (${label}): typia said ${want}, got ${String(got)}: ${inspect(row, { depth: 4, breakLength: Infinity, compact: true })}`,
            );
          }
        }
      });
      expect(mismatches, mismatches.join("\n")).to.deep.equal([]);
    });
  }
});
