import { expect } from "chai";
import * as path from "node:path";
import { isInterfaceDeclaration, isTypeAliasDeclaration } from "typescript/ast";
import type { Checker, Type } from "typescript/sync";
import { inSourceOrder } from "../src/columns/columnOrder";
import { toColumns } from "../src/columns/typeConvert";
import { withTempProject } from "./helpers/tempProject";

const TSCONFIG = JSON.stringify({
  compilerOptions: { target: "ES2022", strict: true, skipLibCheck: true },
});

const ROW = `
  export interface Row {
    id: string;
    createdAt: Date;
    zeta: number;
    alpha: string;
    label: string;
    count: number;
  }
`;

const BASE_FILE = `export interface Base { base1: string; base2: number }`;

// Child's own members come first, then the ones it inherits from Base
const CHILD = `
  import { Base } from "./base";
  export interface Child extends Base {
    own1: string;
    own2: number;
  }
`;

/** Runs `fn` on the types with these names in model.ts. */
function withModelTypes<T>(
  files: Record<string, string>,
  names: readonly string[],
  fn: (types: Type[], checker: Checker) => T,
): T {
  return withTempProject(
    { ...files, "tsconfig.json": TSCONFIG },
    (project, root) => {
      const sourceFile = project.program.getSourceFile(
        path.join(root, "model.ts"),
      );
      if (sourceFile === undefined) throw new Error("model.ts not found");
      const types = names.map((name) => {
        const decl = sourceFile.statements.find(
          (s) =>
            (isInterfaceDeclaration(s) || isTypeAliasDeclaration(s)) &&
            s.name.text === name,
        );
        if (!decl) throw new Error(`${name} not found`);
        return project.checker.getTypeAtLocation(decl);
      });
      return fn(types, project.checker);
    },
  );
}

/** The column names of `TestModel` in model.ts, in order. */
function columnNames(files: Record<string, string>): string[] {
  return withModelTypes(files, ["TestModel"], ([type], checker) =>
    toColumns(type, checker, { allowIndexSignatures: false }).map(
      (c) => c.name,
    ),
  );
}

/** The column names of `TestModel = <model>`, next to Child and Base. */
function childColumnNames(model: string): string[] {
  return columnNames({
    "base.ts": BASE_FILE,
    "model.ts": `${CHILD} export type TestModel = ${model};`,
  });
}

/** The column names of `TestModel = <model>`, next to Row. */
function rowColumnNames(model: string): string[] {
  return columnNames({
    "model.ts": `${ROW} export type TestModel = ${model};`,
  });
}

describe("column order of mapped types", function () {
  // The expected orders in this test and the next are the ones lib's
  // toColumns returned on TypeScript 5.9. TypeScript 7.1 lists Child's
  // mapped properties with Base's members first.
  it("orders Partial, Required and Readonly like the interface they map", function () {
    const childOrder = ["own1", "own2", "base1", "base2"];
    expect(childColumnNames("Partial<Child>")).to.deep.equal(childOrder);
    expect(childColumnNames("Readonly<Child>")).to.deep.equal(childOrder);

    // Base declared above Child, in the same file
    const sameFile = `
      export interface Base {
        base1: string;
        base2: number;
      }
      export interface Child extends Base {
        own1?: string;
        own2?: number;
      }
      export type TestModel = Required<Child>;
    `;
    expect(columnNames({ "model.ts": sameFile })).to.deep.equal(childOrder);

    expect(rowColumnNames("Partial<Row>")).to.deep.equal([
      "id",
      "createdAt",
      "zeta",
      "alpha",
      "label",
      "count",
    ]);
  });

  it("orders other mapped types over keyof like their source", function () {
    expect(childColumnNames("{ [P in keyof Child]: boolean }")).to.deep.equal([
      "own1",
      "own2",
      "base1",
      "base2",
    ]);

    // `as` renames every key; each column still takes its source's place
    expect(
      childColumnNames("{ [K in keyof Child as `x_${K & string}`]: Child[K] }"),
    ).to.deep.equal(["x_own1", "x_own2", "x_base1", "x_base2"]);
  });

  it("orders Omit and Pick columns like the type they take them from", function () {
    // TypeScript 5.9's order here was the creation order of its key literals,
    // so these orders are the generator's own rule, not lib's.
    expect(childColumnNames(`Omit<Child, "own2">`)).to.deep.equal([
      "own1",
      "base1",
      "base2",
    ]);
    expect(childColumnNames(`Pick<Child, "base2" | "own1">`)).to.deep.equal([
      "own1",
      "base2",
    ]);
    expect(
      childColumnNames(`Pick<Partial<Child>, "base1" | "own1">`),
    ).to.deep.equal(["own1", "base1"]);

    expect(rowColumnNames(`Omit<Row, "count">`)).to.deep.equal([
      "id",
      "createdAt",
      "zeta",
      "alpha",
      "label",
    ]);
    expect(rowColumnNames(`Omit<Row, "alpha" | "zeta">`)).to.deep.equal([
      "id",
      "createdAt",
      "label",
      "count",
    ]);
    expect(rowColumnNames(`Pick<Row, "zeta" | "id">`)).to.deep.equal([
      "id",
      "zeta",
    ]);
  });

  it("orders members an interface inherits from a mapped type like that type", function () {
    // The order 0.3 (lib's toColumns, TypeScript 5.9) gave: own members, then
    // Partial<Child>'s in Child's order. TypeScript 7.1 lists the inherited
    // ones with Base's members first.
    expect(
      columnNames({
        "base.ts": BASE_FILE,
        "model.ts": `${CHILD}
          export interface TestModel extends Partial<Child> {
            extra: string;
          }
        `,
      }),
    ).to.deep.equal(["extra", "own1", "own2", "base1", "base2"]);

    // An own member that redeclares an inherited one keeps its own place.
    expect(
      columnNames({
        "base.ts": BASE_FILE,
        "model.ts": `${CHILD}
          export interface Middle extends Partial<Child> {
            extra: string;
          }
          export interface TestModel extends Middle {
            own2: number;
            last: boolean;
          }
        `,
      }),
    ).to.deep.equal(["own2", "last", "extra", "own1", "base1", "base2"]);
  });

  it("orders an intersection part by part, each part like its own type", function () {
    // The orders 0.3 gave: each part's columns in turn, a mapped part's in
    // its source's order.
    expect(
      childColumnNames(`Partial<Child> & { extra: string }`),
    ).to.deep.equal(["own1", "own2", "base1", "base2", "extra"]);
    expect(
      childColumnNames(`{ extra: string } & Readonly<Child>`),
    ).to.deep.equal(["extra", "own1", "own2", "base1", "base2"]);
    expect(
      rowColumnNames(`Omit<Row, "count"> & { extra: string }`),
    ).to.deep.equal(["id", "createdAt", "zeta", "alpha", "label", "extra"]);
  });

  it("leaves an interface in the checker's order, inherited members last", function () {
    // Not a mapped type, so not reordered: lib gave this order too.
    const files = {
      "base.ts": BASE_FILE,
      "model.ts": `
        import { Base } from "./base";
        export interface TestModel extends Base {
          own1: string;
          own2: number;
        }
      `,
    };

    expect(columnNames(files)).to.deep.equal([
      "own1",
      "own2",
      "base1",
      "base2",
    ]);
  });

  it("keeps the checker's order when the keys come from a literal union", function () {
    // There is no type to take an order from. a, b, c is TypeScript 7.1's
    // order, not ours; TypeScript 5.9 gave b, a, c.
    expect(
      columnNames({
        "model.ts": `export type TestModel = { [K in "b" | "a" | "c"]: number };`,
      }),
    ).to.deep.equal(["a", "b", "c"]);
  });

  it("puts properties in the source's order whatever order they arrive in", function () {
    // TypeScript 7.1 already lists Omit<Row, "count"> in Row's order, so this
    // hands the properties over reversed, as a later release might.
    const names = withModelTypes(
      { "model.ts": `${ROW} export type TestModel = Omit<Row, "count">;` },
      ["TestModel", "Row"],
      ([model, row], checker) => {
        const reversed = [...checker.getPropertiesOfType(model)].reverse();
        const source = checker.getPropertiesOfType(row);
        return inSourceOrder(reversed, source, checker)?.map((p) => p.name);
      },
    );

    expect(names).to.deep.equal(["id", "createdAt", "zeta", "alpha", "label"]);
  });
});
