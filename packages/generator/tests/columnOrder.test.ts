import { expect } from "chai";
import * as path from "node:path";
import { isInterfaceDeclaration, isTypeAliasDeclaration } from "typescript/ast";
import type { Checker, Type } from "typescript/sync";
import { inDeclarationOrder } from "../src/columns/columnOrder";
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

/** Runs `fn` on the type named `name` in model.ts. */
function withModelType<T>(
  files: Record<string, string>,
  name: string,
  fn: (type: Type, checker: Checker) => T,
): T {
  return withTempProject(
    { ...files, "tsconfig.json": TSCONFIG },
    (project, root) => {
      const sourceFile = project.program.getSourceFile(
        path.join(root, "model.ts"),
      );
      if (sourceFile === undefined) throw new Error("model.ts not found");
      const decl = sourceFile.statements.find(
        (s) =>
          (isInterfaceDeclaration(s) || isTypeAliasDeclaration(s)) &&
          s.name.text === name,
      );
      if (!decl) throw new Error(`${name} not found`);
      return fn(project.checker.getTypeAtLocation(decl), project.checker);
    },
  );
}

/** The column names of `TestModel` in model.ts, in order. */
function columnNames(files: Record<string, string>): string[] {
  return withModelType(files, "TestModel", (type, checker) =>
    toColumns(type, checker, { allowIndexSignatures: false }).map(
      (c) => c.name,
    ),
  );
}

describe("column order of mapped types", function () {
  it("orders Omit columns as the source interface declares them", function () {
    expect(
      columnNames({
        "model.ts": `${ROW} export type TestModel = Omit<Row, "count">;`,
      }),
    ).to.deep.equal(["id", "createdAt", "zeta", "alpha", "label"]);

    expect(
      columnNames({
        "model.ts": `${ROW} export type TestModel = Omit<Row, "alpha" | "zeta">;`,
      }),
    ).to.deep.equal(["id", "createdAt", "label", "count"]);
  });

  it("orders Pick columns by declaration, not by the key union", function () {
    expect(
      columnNames({
        "model.ts": `${ROW} export type TestModel = Pick<Row, "zeta" | "id">;`,
      }),
    ).to.deep.equal(["id", "zeta"]);
  });

  it("keeps Partial in declaration order", function () {
    expect(
      columnNames({
        "model.ts": `${ROW} export type TestModel = Partial<Row>;`,
      }),
    ).to.deep.equal(["id", "createdAt", "zeta", "alpha", "label", "count"]);
  });

  it("orders by position within a file, wherever the base is declared", function () {
    const source = `
      export interface Child extends Base {
        own1: string;
        own2: number;
      }
      export interface Base {
        base1: string;
        base2: number;
      }
      export type TestModel = Omit<Child, "own2">;
    `;

    expect(columnNames({ "model.ts": source })).to.deep.equal([
      "own1",
      "base1",
      "base2",
    ]);
  });

  it("orders across files by the program's file order", function () {
    // An imported file comes before the file importing it in the program, so
    // the base's columns come first.
    const files = {
      "base.ts": `export interface Base { base1: string; base2: number }`,
      "model.ts": `
        import { Base } from "./base";
        export interface Child extends Base {
          own1: string;
          own2: number;
        }
        export type TestModel = Omit<Child, "own2">;
      `,
    };

    expect(columnNames(files)).to.deep.equal(["base1", "base2", "own1"]);
  });

  it("leaves an interface in TypeScript's order, inherited members last", function () {
    // Not a mapped type, so not reordered: lib gave this order too.
    const files = {
      "base.ts": `export interface Base { base1: string; base2: number }`,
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

  it("keeps TypeScript's order when a property has no declaration", function () {
    // These keys come from a string literal union, so no property has a
    // declaration to order by. a, b, c is TypeScript 7.1's order, not ours.
    expect(
      columnNames({
        "model.ts": `export type TestModel = { [K in "b" | "a" | "c"]: number };`,
      }),
    ).to.deep.equal(["a", "b", "c"]);
  });

  it("restores declaration order whatever order TypeScript lists the properties in", function () {
    // TypeScript 7.1 already lists these properties in declaration order, so
    // this hands them over reversed, as a later release might.
    const names = withModelType(
      { "model.ts": `${ROW} export type TestModel = Omit<Row, "count">;` },
      "TestModel",
      (type, checker) => {
        const reversed = [...checker.getPropertiesOfType(type)].reverse();
        return inDeclarationOrder(reversed, checker)?.map((p) => p.name);
      },
    );

    expect(names).to.deep.equal(["id", "createdAt", "zeta", "alpha", "label"]);
  });
});
