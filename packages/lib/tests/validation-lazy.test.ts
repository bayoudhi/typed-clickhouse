import { expect } from "chai";
import { OlapTable } from "../src/dmv2/index";
import type { GeneratedTable } from "../src/dmv2/generated";
import { generatedChecks } from "../src/dmv2/generated";
import { getInternalRegistry } from "../src/dmv2/internal";
import type { TypiaValidators } from "../src/dmv2/typedBase";
import { compileValidators } from "../src/validation/compile";
import {
  INTERNAL_CHECKS,
  NUMERIC_TYPE_BOUNDS,
} from "../src/validation/internalChecks";
import type { ValidationNode } from "../src/validation/ir";
import { lazyValidators } from "../src/validation/lazy";
import { TypeGuardError } from "../src/validation/typeGuardError";
import { testColumn, testTable } from "./helpers/generated";

interface Row {
  id: string;
  count: number;
}

const rowTree: ValidationNode = {
  kind: "object",
  properties: [
    { name: "id", optional: false, node: { kind: "string", tags: [] } },
    { name: "count", optional: false, node: { kind: "number", tags: [] } },
  ],
  index: undefined,
};

const good: Row = { id: "a", count: 1 };
const bad = { id: 1, count: "x" };

/** The generated check a table would carry: the same verdict as the tree. */
const generatedIs = (input: unknown): boolean =>
  compileValidators<Row>(rowTree).is(input);

/** `compileValidators`, counting how many trees it was asked to compile. */
function countingCompile() {
  const counter = {
    count: 0,
    compile: (node: ValidationNode): Required<TypiaValidators<Row>> => {
      counter.count++;
      return compileValidators<Row>(node);
    },
  };
  return counter;
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("lazyValidators", () => {
  it("compiles nothing when it is built", () => {
    const counter = countingCompile();
    lazyValidators<Row>(generatedIs, rowTree, counter.compile);
    expect(counter.count).to.equal(0);
  });

  it("compiles nothing while the generated check passes", () => {
    const counter = countingCompile();
    const validators = lazyValidators<Row>(
      generatedIs,
      rowTree,
      counter.compile,
    );
    expect(validators.is(good)).to.equal(true);
    expect(validators.validate(good)).to.deep.equal({
      success: true,
      data: good,
    });
    expect(validators.assert(good)).to.equal(good);
    expect(counter.count).to.equal(0);
  });

  it("compiles once, on the first failure, and reports what the closures report", () => {
    const counter = countingCompile();
    const validators = lazyValidators<Row>(
      generatedIs,
      rowTree,
      counter.compile,
    );
    const closures = compileValidators<Row>(rowTree);

    const first = validators.validate(bad);
    expect(first.success).to.equal(false);
    expect(first).to.deep.equal(closures.validate(bad));
    expect(counter.count).to.equal(1);

    expect(validators.validate({ id: "a" })).to.deep.equal(
      closures.validate({ id: "a" }),
    );
    expect(counter.count).to.equal(1);

    const thrown = thrownBy(() => validators.assert(bad));
    const expected = thrownBy(() => closures.assert(bad));
    expect(thrown).to.be.instanceOf(TypeGuardError);
    expect(thrown).to.deep.include({
      name: "TypeGuardError",
      message: (expected as TypeGuardError).message,
      path: (expected as TypeGuardError).path,
      expected: (expected as TypeGuardError).expected,
      value: (expected as TypeGuardError).value,
    });
    expect(counter.count).to.equal(1);
  });

  it("falls back to the closures for `is` when the entry has no generated check", () => {
    const counter = countingCompile();
    const validators = lazyValidators<Row>(undefined, rowTree, counter.compile);
    const closures = compileValidators<Row>(rowTree);
    expect(counter.count).to.equal(0);

    expect(validators.is(good)).to.equal(true);
    expect(counter.count).to.equal(1);
    expect(validators.is(bad)).to.equal(false);
    expect(validators.validate(good)).to.deep.equal(closures.validate(good));
    expect(validators.validate(bad)).to.deep.equal(closures.validate(bad));
    expect(validators.assert(good)).to.equal(good);
    expect(thrownBy(() => validators.assert(bad))).to.deep.include({
      message: (thrownBy(() => closures.assert(bad)) as Error).message,
    });
    expect(counter.count).to.equal(1);
  });

  it("defaults `compile` to compileValidators", () => {
    const validators = lazyValidators<Row>(undefined, rowTree);
    expect(validators.is(good)).to.equal(true);
    expect(validators.validate(bad).success).to.equal(false);
  });
});

describe("generated checks on a table", () => {
  const columns = [testColumn("id", "String"), testColumn("count", "Float64")];

  beforeEach(() => {
    const registry = getInternalRegistry();
    registry.tables.clear();
    registry.materializedViews.clear();
  });

  const entry = (
    overrides: Partial<GeneratedTable<Row>>,
    validation: ValidationNode = rowTree,
  ): GeneratedTable<Row> => ({
    ...testTable<Row>("events", columns, validation),
    ...overrides,
  });

  /** A generated check that says `verdict` and notes that it was called. */
  const spyCheck = (verdict: boolean) => {
    const spy = {
      calls: 0,
      check: (_input: unknown): boolean => {
        spy.calls++;
        return verdict;
      },
    };
    return spy;
  };

  const insertValidatorsOf = (table: OlapTable<Row>) =>
    (table as unknown as { insertValidators: Required<TypiaValidators<Row>> })
      .insertValidators;

  it("builds a table whose tree names an unknown check without compiling it", () => {
    const unknownTree: ValidationNode = {
      kind: "object",
      properties: [
        {
          name: "id",
          optional: false,
          node: {
            kind: "string",
            tags: [
              { kind: "internal", name: "isNope" as never, expected: "x" },
            ],
          },
        },
      ],
      index: undefined,
    };
    const table = new OlapTable<Row>(
      "events",
      {},
      entry({ is: spyCheck(false).check }, unknownTree),
    );

    // The first failing row is what compiles the tree, and so what finds the
    // unknown name. validateRecord reports a throw from its validators as an
    // error message, the other two let it through.
    expect(table.validateRecord({ id: "a" })).to.deep.equal({
      success: false,
      errors: ['Unknown internal check "isNope"'],
    });
    expect(() => table.assertValidRecord({ id: "a" })).to.throw(
      'Unknown internal check "isNope"',
    );
  });

  it("answers a row the generated check accepts without compiling the tree", () => {
    const unknownTree: ValidationNode = {
      kind: "string",
      tags: [{ kind: "internal", name: "isNope" as never, expected: "x" }],
    };
    const table = new OlapTable<Row>(
      "events",
      {},
      entry({ is: spyCheck(true).check }, unknownTree),
    );
    expect(table.isValidRecord(good)).to.equal(true);
    expect(table.validateRecord(good)).to.deep.equal({
      success: true,
      data: good,
      errors: undefined,
    });
    expect(table.assertValidRecord(good)).to.equal(good);
  });

  it("uses `is` for inserts when the entry has no `insertIs`", () => {
    const is = spyCheck(true);
    const table = new OlapTable<Row>("events", {}, entry({ is: is.check }));
    expect(insertValidatorsOf(table).validate(good)).to.deep.equal({
      success: true,
      data: good,
    });
    expect(is.calls).to.equal(1);
  });

  it("uses `insertIs` for inserts when the entry has both", () => {
    const is = spyCheck(false);
    const insertIs = spyCheck(true);
    const table = new OlapTable<Row>(
      "events",
      {},
      entry({ is: is.check, insertIs: insertIs.check }),
    );
    expect(insertValidatorsOf(table).validate(good)).to.deep.equal({
      success: true,
      data: good,
    });
    expect(insertIs.calls).to.equal(1);
    expect(is.calls).to.equal(0);
    // The table's own validators still run `is`
    expect(table.isValidRecord(good)).to.equal(false);
    expect(is.calls).to.equal(1);
  });

  it("checks inserts against the insertable tree when the entry has neither", () => {
    // `count` is a DEFAULT column, so an insert may leave it out
    const withDefault = [
      testColumn("id", "String"),
      testColumn("count", "Float64", { default: "0" }),
    ];
    const table = new OlapTable<Row>(
      "events",
      {},
      {
        ...testTable<Row>("events", withDefault, rowTree),
      },
    );
    const iv = insertValidatorsOf(table);
    expect(iv.is({ id: "a" })).to.equal(true);
    expect(table.isValidRecord({ id: "a" })).to.equal(false);
  });
});

describe("generatedChecks", () => {
  it("is the internal checks, by name", () => {
    expect(generatedChecks).to.equal(INTERNAL_CHECKS);
  });
});

describe("NUMERIC_TYPE_BOUNDS", () => {
  const samples = [
    0,
    -0,
    1.5,
    -1,
    2 ** 31,
    2 ** 31 - 1,
    -(2 ** 31),
    2 ** 53,
    2 ** 64,
    NaN,
    Infinity,
    -Infinity,
  ];

  for (const name of [
    "isTypeFloat",
    "isTypeInt32",
    "isTypeInt64",
    "isTypeUint32",
    "isTypeUint64",
  ] as const) {
    it(`${name} is the comparison its bounds describe`, () => {
      const { min, max, integer } = NUMERIC_TYPE_BOUNDS[name];
      const expected = (value: number): boolean =>
        (!integer || Math.floor(value) === value) &&
        min <= value &&
        value <= max;
      for (const sample of samples) {
        expect(INTERNAL_CHECKS[name](sample), `${name}(${sample})`).to.equal(
          expected(sample),
        );
      }
    });
  }

  it("holds the bounds typia 9.7.2 used", () => {
    expect(NUMERIC_TYPE_BOUNDS).to.deep.equal({
      isTypeFloat: { min: -1.175494351e38, max: 3.4028235e38, integer: false },
      isTypeInt32: { min: -(2 ** 31), max: 2 ** 31 - 1, integer: true },
      isTypeInt64: { min: -(2 ** 63), max: 2 ** 63 - 1, integer: true },
      isTypeUint32: { min: 0, max: 2 ** 32 - 1, integer: true },
      isTypeUint64: { min: 0, max: 2 ** 64 - 1, integer: true },
    });
  });
});
