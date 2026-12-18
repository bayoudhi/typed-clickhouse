/**
 * @fileoverview Tag expressions written into the generated file as code:
 * `renameInput` checks an expression and renames its `$input`, and
 * `stringLiteral` writes a string as code. Both the emitter (the trees' check
 * functions) and the check writer (the row checks) write expressions with
 * these, so the two refuse the same sources.
 */

import { createScanner, SyntaxKind } from "typescript/ast";

/** Why an expression cannot be written out as a check function. */
export class UnsafeExpression extends Error {
  constructor(source: string, reason: string) {
    super(`the tag check ${stringLiteral(source)} ${reason}`);
    this.name = "UnsafeExpression";
  }
}

/** A generated check's own local: `$0`, `$1`… */
const LOCAL = /^\$\d+$/;

/**
 * `source`, an expression over `$input`, with `$input` renamed `name`, for
 * the generated file to write out as code where `name` holds the checked
 * value.
 *
 * The rename is made on tokens. It fails with an {@link UnsafeExpression}
 * when `$input` appears anywhere but as the identifier (inside a string, a
 * regular expression, a comment or a longer name), when it names a property
 * rather than the value (after `.` or `?.`, or as an object literal's key:
 * `{ $input: … }`, `{ $input }`), whose name the rename would change, when
 * the source reads a variable named `input`, `name` or like a generated
 * check's local (`$0`, `$1`…), which the code it is written into would
 * capture, when the source has a comment or a token the scanner does not
 * know, or when it is not a single expression: a bracket closed that it did
 * not open, or left open, or a `;` outside every bracket would end the code
 * it is written into early, or run code after it.
 */
export function renameInput(source: string, name: string): string {
  const scanner = createScanner(false, undefined, source);
  const inputs: number[] = [];
  // The brackets open where the scanner is: `(`, `[`, `{`, and a template's
  // `${`, which a `}` closes too.
  const open: ("(" | "[" | "{" | "template")[] = [];
  const notOneExpression = () =>
    new UnsafeExpression(source, "is not a single expression");
  let previous: SyntaxKind | undefined;
  // `$input` just after a `{` or a `,` inside braces: the token after it says
  // whether it is a key (`$input:`, `$input(`, `$input =`) or shorthand
  // (`$input,`, `$input }`).
  let maybeKey = false;
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; ) {
    if (
      token === SyntaxKind.SingleLineCommentTrivia ||
      token === SyntaxKind.MultiLineCommentTrivia
    ) {
      throw new UnsafeExpression(source, "has a comment");
    }
    if (
      token === SyntaxKind.WhitespaceTrivia ||
      token === SyntaxKind.NewLineTrivia
    ) {
      token = scanner.scan();
      continue;
    }
    if (
      (token === SyntaxKind.SlashToken ||
        token === SyntaxKind.SlashEqualsToken) &&
      regularExpressionCanFollow(previous)
    ) {
      token = scanner.reScanSlashToken();
    }
    if (maybeKey) {
      if (
        token === SyntaxKind.ColonToken ||
        token === SyntaxKind.CommaToken ||
        token === SyntaxKind.CloseBraceToken ||
        token === SyntaxKind.OpenParenToken ||
        token === SyntaxKind.EqualsToken
      ) {
        throw new UnsafeExpression(source, "has $input as a property name");
      }
      maybeKey = false;
    }
    if (token === SyntaxKind.TemplateHead) {
      open.push("template");
    } else if (token === SyntaxKind.OpenParenToken) {
      open.push("(");
    } else if (token === SyntaxKind.OpenBracketToken) {
      open.push("[");
    } else if (token === SyntaxKind.OpenBraceToken) {
      open.push("{");
    } else if (token === SyntaxKind.CloseParenToken) {
      if (open.pop() !== "(") throw notOneExpression();
    } else if (token === SyntaxKind.CloseBracketToken) {
      if (open.pop() !== "[") throw notOneExpression();
    } else if (token === SyntaxKind.CloseBraceToken) {
      const closed = open.pop();
      if (closed === "template") {
        token = scanner.reScanTemplateToken(false);
        if (token === SyntaxKind.TemplateMiddle) open.push("template");
      } else if (closed !== "{") {
        throw notOneExpression();
      }
    } else if (token === SyntaxKind.SemicolonToken && open.length === 0) {
      throw notOneExpression();
    }
    if (token === SyntaxKind.Unknown || scanner.isUnterminated()) {
      throw new UnsafeExpression(source, "is not a complete expression");
    }
    if (token === SyntaxKind.Identifier) {
      const identifier = scanner.getTokenValue();
      if (identifier === "$input") {
        if (scanner.getTokenText() !== "$input") {
          throw new UnsafeExpression(source, "spells $input with escapes");
        }
        if (
          previous === SyntaxKind.DotToken ||
          previous === SyntaxKind.QuestionDotToken
        ) {
          throw new UnsafeExpression(source, "has $input as a property name");
        }
        maybeKey =
          (previous === SyntaxKind.OpenBraceToken ||
            previous === SyntaxKind.CommaToken) &&
          open[open.length - 1] === "{";
        inputs.push(scanner.getTokenStart());
      } else if (
        (identifier === "input" ||
          identifier === name ||
          LOCAL.test(identifier)) &&
        previous !== SyntaxKind.DotToken &&
        previous !== SyntaxKind.QuestionDotToken
      ) {
        throw new UnsafeExpression(
          source,
          `reads a variable named ${identifier}`,
        );
      }
    }
    previous = token;
    token = scanner.scan();
  }
  if (open.length > 0) throw notOneExpression();

  for (
    let at = source.indexOf("$input");
    at !== -1;
    at = source.indexOf("$input", at + 1)
  ) {
    if (!inputs.includes(at)) {
      throw new UnsafeExpression(
        source,
        "has $input where it is not the checked value",
      );
    }
  }

  let renamed = source;
  for (const at of [...inputs].reverse()) {
    renamed = renamed.slice(0, at) + name + renamed.slice(at + "$input".length);
  }
  return renamed;
}

/**
 * Whether a `/` after `previous` starts a regular expression rather than a
 * division: it does unless `previous` ends an operand.
 */
function regularExpressionCanFollow(previous: SyntaxKind | undefined): boolean {
  switch (previous) {
    case SyntaxKind.Identifier:
    case SyntaxKind.PrivateIdentifier:
    case SyntaxKind.NumericLiteral:
    case SyntaxKind.BigIntLiteral:
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
    case SyntaxKind.TemplateTail:
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.CloseParenToken:
    case SyntaxKind.CloseBracketToken:
    case SyntaxKind.CloseBraceToken:
    case SyntaxKind.ThisKeyword:
    case SyntaxKind.SuperKeyword:
    case SyntaxKind.TrueKeyword:
    case SyntaxKind.FalseKeyword:
    case SyntaxKind.NullKeyword:
    case SyntaxKind.PlusPlusToken:
    case SyntaxKind.MinusMinusToken:
      return false;
    default:
      return true;
  }
}

/**
 * `text` as a double-quoted string literal. JSON's escaping, plus the two line
 * separators, which only ES2019 allows unescaped in a string.
 */
export function stringLiteral(text: string): string {
  return JSON.stringify(text)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
