import { expect } from "chai";
import {
  SymbolFlags,
  type Checker,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/sync";
import { cacheChecker } from "../src/cachedChecker";
import { tsconfig } from "./helpers/fixtures";
import { withTempProject } from "./helpers/tempProject";

/** An opaque compiler object: the cache only ever compares them. */
const opaque = <T>(label: string): T => ({ label }) as unknown as T;

/**
 * A checker whose questions are answered by the stubs below, each counting
 * how often TypeScript would have been asked. Only the methods the cache
 * wraps, and one it does not, exist.
 */
function stubChecker() {
  const asked: Record<string, number> = {};
  const ask = <A extends unknown[], R>(
    name: string,
    answer: (...args: A) => R,
  ): ((...args: A) => R) => {
    return (...args: A): R => {
      asked[name] = (asked[name] ?? 0) + 1;
      return answer(...args);
    };
  };
  const stringType = opaque<Type>("string");
  const checker = {
    getPropertyOfType: ask(
      "getPropertyOfType",
      (_type: Type, name: string): TsSymbol | undefined =>
        name === "present" ? opaque<TsSymbol>("present") : undefined,
    ),
    getTypeOfSymbol: ask(
      "getTypeOfSymbol",
      (symbolOrSymbols: TsSymbol | readonly TsSymbol[]): Type | Type[] =>
        Array.isArray(symbolOrSymbols) ?
          symbolOrSymbols.map(() => opaque<Type>("one of many"))
        : opaque<Type>("one"),
    ),
    isTypeAssignableTo: ask(
      "isTypeAssignableTo",
      (source: Type, target: Type): boolean => source === target,
    ),
    getStringLiteralType: ask("getStringLiteralType", (value: string) =>
      opaque<Type>(`"${value}"`),
    ),
    getStringType: ask("getStringType", () => stringType),
    getNumberType: ask("getNumberType", () => opaque<Type>("number")),
    getBooleanType: ask("getBooleanType", () => opaque<Type>("boolean")),
    resolveName: ask("resolveName", (name: string): TsSymbol | undefined =>
      name === "Date" ? opaque<TsSymbol>("Date") : undefined,
    ),
    getNonNullableType: ask("getNonNullableType", (type: Type) => type),
  };
  return { checker: checker as unknown as Checker, asked };
}

describe("cacheChecker", function () {
  it("asks TypeScript once for a type's property, one it lacks included", function () {
    const { checker, asked } = stubChecker();
    const cached = cacheChecker(checker);
    const type = opaque<Type>("type");

    const present = cached.getPropertyOfType(type, "present");
    expect(cached.getPropertyOfType(type, "present")).to.equal(present);
    expect(cached.getPropertyOfType(type, "absent")).to.equal(undefined);
    expect(cached.getPropertyOfType(type, "absent")).to.equal(undefined);
    expect(asked.getPropertyOfType).to.equal(2);

    // Another type, and another name, are other questions.
    cached.getPropertyOfType(opaque<Type>("other"), "present");
    cached.getPropertyOfType(type, "another");
    expect(asked.getPropertyOfType).to.equal(4);
  });

  it("asks TypeScript once for a symbol's type, and never caches a list of symbols", function () {
    const { checker, asked } = stubChecker();
    const cached = cacheChecker(checker);
    const symbol = opaque<TsSymbol>("symbol");

    const type = cached.getTypeOfSymbol(symbol);
    expect(cached.getTypeOfSymbol(symbol)).to.equal(type);
    expect(asked.getTypeOfSymbol).to.equal(1);
    cached.getTypeOfSymbol(opaque<TsSymbol>("another symbol"));
    expect(asked.getTypeOfSymbol).to.equal(2);

    const first = cached.getTypeOfSymbol([symbol]);
    const second = cached.getTypeOfSymbol([symbol]);
    expect(first).to.have.length(1);
    expect(second).to.have.length(1);
    expect(second[0]).to.not.equal(first[0]);
    expect(asked.getTypeOfSymbol).to.equal(4);
  });

  it("asks TypeScript once whether one type is assignable to another, in each direction", function () {
    const { checker, asked } = stubChecker();
    const cached = cacheChecker(checker);
    const a = opaque<Type>("a");
    const b = opaque<Type>("b");

    expect(cached.isTypeAssignableTo(a, a)).to.equal(true);
    expect(cached.isTypeAssignableTo(a, a)).to.equal(true);
    // `false` is an answer too.
    expect(cached.isTypeAssignableTo(a, b)).to.equal(false);
    expect(cached.isTypeAssignableTo(a, b)).to.equal(false);
    expect(asked.isTypeAssignableTo).to.equal(2);
    expect(cached.isTypeAssignableTo(b, a)).to.equal(false);
    expect(asked.isTypeAssignableTo).to.equal(3);
  });

  it("asks TypeScript once for each of the string, number and boolean types and each string literal", function () {
    const { checker, asked } = stubChecker();
    const cached = cacheChecker(checker);

    expect(cached.getStringType()).to.equal(cached.getStringType());
    expect(cached.getNumberType()).to.equal(cached.getNumberType());
    expect(cached.getBooleanType()).to.equal(cached.getBooleanType());
    expect(cached.getNumberType()).to.not.equal(cached.getStringType());
    expect(asked).to.include({
      getStringType: 1,
      getNumberType: 1,
      getBooleanType: 1,
    });

    expect(cached.getStringLiteralType("a")).to.equal(
      cached.getStringLiteralType("a"),
    );
    expect(cached.getStringLiteralType("b")).to.not.equal(
      cached.getStringLiteralType("a"),
    );
    expect(asked.getStringLiteralType).to.equal(2);
  });

  it("remembers a global name, one that is not there included, but never a name looked up at a node", function () {
    const { checker, asked } = stubChecker();
    const cached = cacheChecker(checker);

    expect(
      cached.resolveName("Date", SymbolFlags.Type, undefined, false),
    ).to.equal(cached.resolveName("Date", SymbolFlags.Type, undefined, false));
    cached.resolveName("Gone", SymbolFlags.Type, undefined, false);
    cached.resolveName("Gone", SymbolFlags.Type, undefined, false);
    expect(asked.resolveName).to.equal(2);

    // The meaning and `excludeGlobals` are part of the question.
    cached.resolveName("Date", SymbolFlags.Value, undefined, false);
    cached.resolveName("Date", SymbolFlags.Type, undefined, true);
    expect(asked.resolveName).to.equal(4);

    const node =
      opaque<NonNullable<Parameters<Checker["resolveName"]>[2]>>("node");
    cached.resolveName("Date", SymbolFlags.Type, node, false);
    cached.resolveName("Date", SymbolFlags.Type, node, false);
    expect(asked.resolveName).to.equal(6);
  });

  it("passes every other method through untouched", function () {
    const { checker, asked } = stubChecker();
    const cached = cacheChecker(checker);
    const type = opaque<Type>("type");

    expect(cached.getNonNullableType(type)).to.equal(type);
    cached.getNonNullableType(type);
    expect(asked.getNonNullableType).to.equal(2);
  });

  it("keeps nothing between one checker and the next", function () {
    const { checker, asked } = stubChecker();
    const type = opaque<Type>("type");

    cacheChecker(checker).getPropertyOfType(type, "present");
    cacheChecker(checker).getPropertyOfType(type, "present");
    expect(asked.getPropertyOfType).to.equal(2);
  });

  it("answers as TypeScript does, over a real project", function () {
    withTempProject(
      {
        "tsconfig.json": tsconfig({}, { include: ["app"] }),
        "app/row.ts": `export interface Row { name: string; marker: { present: true } }\nexport const x: Row = null as never;\n`,
      },
      ({ checker }) => {
        const string = checker.getStringType();
        expect(checker.getStringType()).to.equal(string);
        expect(checker.typeToString(string)).to.equal("string");

        const literal = checker.getStringLiteralType("a");
        expect(checker.isTypeAssignableTo(literal, string)).to.equal(true);
        expect(checker.isTypeAssignableTo(literal, string)).to.equal(true);
        expect(checker.isTypeAssignableTo(string, literal)).to.equal(false);
        expect(checker.isTypeAssignableTo(string, literal)).to.equal(false);

        const date = checker.resolveName(
          "Date",
          SymbolFlags.Type,
          undefined,
          false,
        );
        expect(date?.name).to.equal("Date");
        expect(
          checker.resolveName("Date", SymbolFlags.Type, undefined, false),
        ).to.equal(date);
        expect(
          checker.resolveName("NoSuchName", SymbolFlags.Type, undefined, false),
        ).to.equal(undefined);

        expect(checker.getPropertyOfType(string, "length")?.name).to.equal(
          "length",
        );
        expect(checker.getPropertyOfType(string, "nope")).to.equal(undefined);
        expect(checker.getPropertyOfType(string, "nope")).to.equal(undefined);
      },
    );
  });
});
