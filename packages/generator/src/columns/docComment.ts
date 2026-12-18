import {
  getCombinedModifierFlags,
  getJSDocCommentsAndTags,
  getJSDocTags,
  isJSDoc,
  ModifierFlags,
  skipTrivia,
  SyntaxKind,
  type Declaration,
  type EntityName,
  type HeritageClauseElement,
  type JSDoc,
  type JSDocComment,
  type JSDocLink,
  type JSDocLinkCode,
  type JSDocLinkPlain,
  type JSDocTag,
  type Node,
  type NodeArray,
} from "typescript/ast";
import {
  SymbolFlags,
  type Checker,
  type Symbol as TsSymbol,
} from "typescript/sync";

// A column's comment is its property's documentation comment. lib rendered it
// with displayPartsToString(symbol.getDocumentationComment(checker)) on
// TypeScript 5.9, and it becomes the ClickHouse COMMENT, so any change to it
// shows up in a user's migration. TypeScript 7's Symbol.getDocumentationComment
// renders it differently in three ways:
// - inline link tags: "Link to {@link X} here" becomes "Link to X here";
// - an @inheritDoc tag with no text of its own inherits nothing;
// - when the first base type has the property but no comment, it takes the
//   next base type's comment, where 5.9 stopped at that first base type.
//
// So this file ports 5.9's getDocumentationComment,
// getJsDocCommentsFromDeclarations and buildLinkParts (services/services.ts,
// services/jsDoc.ts, services/utilities.ts) to the TypeScript 7 API, reading
// the JSDoc nodes TypeScript 7's parser attaches to each declaration.
//
// Only TypeScript files are ported: 5.9 also read a JavaScript class's base
// types from @augments and @implements tags.

type DisplayPartKind = "text" | "link" | "linkName" | "linkText" | "lineBreak";

interface DisplayPart {
  readonly kind: DisplayPartKind;
  readonly text: string;
}

type LinkNode = JSDocLink | JSDocLinkCode | JSDocLinkPlain;

const lineBreakPart: DisplayPart = { kind: "lineBreak", text: "\n" };

/**
 * The comment lib gave a column: `null` when the property has no
 * documentation comment.
 */
export const documentationComment = (
  prop: TsSymbol,
  checker: Checker,
): string | null => {
  const parts = new DocumentationReader(checker).ofSymbol(prop);
  return parts.length > 0 ? parts.map((part) => part.text).join("") : null;
};

class DocumentationReader {
  // 5.9 cached each symbol's comment, and stored an empty one first to stop a
  // cycle through inherited comments. A cycle stops here the same way.
  private readonly cache = new Map<string, readonly DisplayPart[]>();

  constructor(private readonly checker: Checker) {}

  ofSymbol(symbol: TsSymbol): readonly DisplayPart[] {
    return this.cached(`${symbol.id}`, () =>
      this.ofDeclarations(resolveDeclarations(symbol)),
    );
  }

  private ofContextualSymbol(
    symbol: TsSymbol,
    context: Declaration,
  ): readonly DisplayPart[] {
    if (
      context.kind === SyntaxKind.GetAccessor ||
      context.kind === SyntaxKind.SetAccessor
    ) {
      const doc = this.cached(`${symbol.id}:${context.kind}`, () =>
        this.ofDeclarations(
          resolveDeclarations(symbol).filter((d) => d.kind === context.kind),
        ),
      );
      if (doc.length > 0) {
        return doc;
      }
    }
    return this.ofSymbol(symbol);
  }

  private cached(
    key: string,
    read: () => readonly DisplayPart[],
  ): readonly DisplayPart[] {
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    this.cache.set(key, []);
    const doc = read();
    this.cache.set(key, doc);
    return doc;
  }

  // 5.9's getDocumentationComment(declarations, checker)
  private ofDeclarations(
    declarations: readonly Declaration[],
  ): readonly DisplayPart[] {
    let doc = this.ownComments(declarations);
    if (doc.length === 0 || declarations.some(hasInheritDocTag)) {
      const seenSymbols = new Set<number>();
      for (const declaration of declarations) {
        const inheritedDocs = this.findBaseOfDeclaration(
          declaration,
          (symbol) => {
            if (seenSymbols.has(symbol.id)) {
              return undefined;
            }
            seenSymbols.add(symbol.id);
            return (
                declaration.kind === SyntaxKind.GetAccessor ||
                  declaration.kind === SyntaxKind.SetAccessor
              ) ?
                this.ofContextualSymbol(symbol, declaration)
              : this.ofSymbol(symbol);
          },
        );
        if (inheritedDocs) {
          doc =
            doc.length === 0 ?
              inheritedDocs.slice()
            : [...inheritedDocs, lineBreakPart, ...doc];
        }
      }
    }
    return doc;
  }

  private findBaseOfDeclaration(
    declaration: Declaration,
    cb: (symbol: TsSymbol) => readonly DisplayPart[] | undefined,
  ): readonly DisplayPart[] | undefined {
    const classOrInterfaceDeclaration =
      declaration.parent?.kind === SyntaxKind.Constructor ?
        declaration.parent.parent
      : declaration.parent;
    if (!classOrInterfaceDeclaration) {
      return undefined;
    }
    const superTypeNodes = getAllSuperTypeNodes(classOrInterfaceDeclaration);
    if (superTypeNodes.length === 0) {
      return undefined;
    }
    const isStaticMember =
      (getCombinedModifierFlags(declaration) & ModifierFlags.Static) !== 0;
    const name = this.checker.getSymbolOfDeclaration(declaration).name;
    for (const superTypeNode of superTypeNodes) {
      const baseType = this.checker.getTypeAtLocation(superTypeNode);
      const baseSymbol = baseType.getSymbol();
      const type =
        isStaticMember && baseSymbol ?
          this.checker.getTypeOfSymbol(baseSymbol)
        : baseType;
      const symbol = this.checker.getPropertyOfType(type, name);
      const result = symbol ? cb(symbol) : undefined;
      if (result !== undefined) {
        return result;
      }
    }
    return undefined;
  }

  // 5.9's JsDoc.getJsDocCommentsFromDeclarations
  private ownComments(
    declarations: readonly Declaration[],
  ): readonly DisplayPart[] {
    const parts: (readonly DisplayPart[])[] = [];
    for (const declaration of new Set(declarations)) {
      for (const jsdoc of getCommentHavingNodes(declaration)) {
        const inheritDoc =
          isJSDoc(jsdoc) ?
            jsdoc.tags?.find(
              (t) =>
                t.kind === SyntaxKind.JSDocUnknownTag &&
                (t.tagName.text === "inheritDoc" ||
                  t.tagName.text === "inheritdoc"),
            )
          : undefined;
        const comment = commentOf(jsdoc);
        if (
          (comment === undefined && !inheritDoc) ||
          (isJSDoc(jsdoc) &&
            declaration.kind !== SyntaxKind.JSDocTypedefTag &&
            declaration.kind !== SyntaxKind.JSDocCallbackTag &&
            jsdoc.tags &&
            jsdoc.tags.some(
              (t) =>
                t.kind === SyntaxKind.JSDocTypedefTag ||
                t.kind === SyntaxKind.JSDocCallbackTag,
            ) &&
            !jsdoc.tags.some(
              (t) =>
                t.kind === SyntaxKind.JSDocParameterTag ||
                t.kind === SyntaxKind.JSDocReturnTag,
            ))
        ) {
          continue;
        }
        let newparts = comment ? this.displayParts(comment) : [];
        const inheritDocComment = inheritDoc && commentOf(inheritDoc);
        if (inheritDocComment) {
          newparts = newparts.concat(this.displayParts(inheritDocComment));
        }
        if (!parts.some((p) => isIdenticalListOfDisplayParts(p, newparts))) {
          parts.push(newparts);
        }
      }
    }
    return parts.flatMap((p, i) => (i === 0 ? p : [lineBreakPart, ...p]));
  }

  // 5.9's getDisplayPartsFromComment
  private displayParts(comment: readonly JSDocComment[]): DisplayPart[] {
    return comment.flatMap((node): DisplayPart[] => {
      if (node.kind === SyntaxKind.JSDocText) {
        return node.text === "" ? [] : [{ kind: "text", text: node.text }];
      }
      return this.buildLinkParts(node);
    });
  }

  // 5.9's buildLinkParts
  private buildLinkParts(link: LinkNode): DisplayPart[] {
    const prefix =
      link.kind === SyntaxKind.JSDocLink ? "link"
      : link.kind === SyntaxKind.JSDocLinkCode ? "linkcode"
      : "linkplain";
    const parts: DisplayPart[] = [{ kind: "link", text: `{@${prefix} ` }];
    if (!link.name) {
      if (link.text) {
        parts.push({ kind: "linkText", text: link.text });
      }
    } else {
      const symbol = this.checker.getSymbolAtLocation(link.name);
      const targetSymbol = symbol && this.getSymbolTarget(symbol);
      const suffix = findLinkNameEnd(link.text);
      const name = getTextOfNode(link.name) + link.text.slice(0, suffix);
      const text = skipSeparatorFromLinkText(link.text.slice(suffix));
      const hasDeclaration =
        targetSymbol !== undefined &&
        (targetSymbol.valueDeclaration !== undefined ||
          targetSymbol.declarations.length > 0);
      if (hasDeclaration) {
        parts.push({ kind: "linkName", text: name });
        if (text) {
          parts.push({ kind: "linkText", text });
        }
      } else {
        const separator =
          (
            suffix === 0 ||
            (link.text.charCodeAt(suffix) === BAR &&
              name.charCodeAt(name.length - 1) !== SPACE)
          ) ?
            " "
          : "";
        parts.push({ kind: "linkText", text: name + separator + text });
      }
    }
    parts.push({ kind: "link", text: "}" });
    return parts;
  }

  // 5.9's getSymbolTarget: follow aliases and instantiated symbols
  private getSymbolTarget(symbol: TsSymbol): TsSymbol {
    let next = symbol;
    for (;;) {
      if (next.flags & SymbolFlags.Alias) {
        next = this.checker.getAliasedSymbol(next);
        continue;
      }
      const target = this.checker.getTargetSymbol(next);
      if (target.id === next.id) {
        return next;
      }
      next = target;
    }
  }
}

const BAR = 0x7c; // |
const SPACE = 0x20;

const resolveDeclarations = (symbol: TsSymbol): Declaration[] =>
  symbol.declarations.flatMap((handle) => handle.resolve() ?? []);

const hasInheritDocTag = (node: Node): boolean =>
  getJSDocTags(node).some(
    (tag) =>
      tag.tagName.text === "inheritDoc" || tag.tagName.text === "inheritdoc",
  );

// 5.9's getCommentHavingNodes
const getCommentHavingNodes = (
  declaration: Declaration,
): readonly (JSDoc | JSDocTag)[] => {
  switch (declaration.kind) {
    case SyntaxKind.JSDocParameterTag:
    case SyntaxKind.JSDocPropertyTag:
      return [declaration as Node as JSDocTag];
    case SyntaxKind.JSDocCallbackTag:
    case SyntaxKind.JSDocTypedefTag:
      return [declaration as Node as JSDocTag, declaration.parent as JSDoc];
    case SyntaxKind.JSDocSignature:
      if (declaration.parent?.kind === SyntaxKind.JSDocOverloadTag) {
        return [declaration.parent.parent as JSDoc];
      }
    // falls through
    default:
      return getJSDocCommentsAndTags(declaration);
  }
};

// 5.9 left a comment with no text and no link undefined. TypeScript 7 gives it
// an empty list, or a list of empty text nodes.
const commentOf = (
  node: JSDoc | JSDocTag,
): NodeArray<JSDocComment> | undefined => {
  const comment = node.comment;
  if (
    !comment ||
    comment.every((c) => c.kind === SyntaxKind.JSDocText && c.text === "")
  ) {
    return undefined;
  }
  return comment;
};

const isIdenticalListOfDisplayParts = (
  parts1: readonly DisplayPart[],
  parts2: readonly DisplayPart[],
): boolean =>
  parts1.length === parts2.length &&
  parts1.every(
    (p, i) => p.kind === parts2[i].kind && p.text === parts2[i].text,
  );

// 5.9's getAllSuperTypeNodes, for TypeScript files
const getAllSuperTypeNodes = (node: Node): readonly HeritageClauseElement[] => {
  if (
    node.kind !== SyntaxKind.InterfaceDeclaration &&
    node.kind !== SyntaxKind.ClassDeclaration &&
    node.kind !== SyntaxKind.ClassExpression
  ) {
    return [];
  }
  const clauses =
    (
      node as Node & {
        heritageClauses?: readonly {
          token: SyntaxKind;
          types: readonly HeritageClauseElement[];
        }[];
      }
    ).heritageClauses ?? [];
  const extendsTypes =
    clauses.find((c) => c.token === SyntaxKind.ExtendsKeyword)?.types ?? [];
  if (node.kind === SyntaxKind.InterfaceDeclaration) {
    return extendsTypes;
  }
  const implementsTypes =
    clauses.find((c) => c.token === SyntaxKind.ImplementsKeyword)?.types ?? [];
  return [...extendsTypes.slice(0, 1), ...implementsTypes];
};

// 5.9's getTextOfNode, for a name outside a JSDoc type expression
const getTextOfNode = (node: EntityName): string => {
  // 5.9's nodeIsMissing; an entity name is never the end-of-file token
  if (node.pos === node.end && node.pos >= 0) {
    return "";
  }
  const text = node.getSourceFile().text;
  return text.substring(skipTrivia(text, node.pos), node.end);
};

// 5.9's skipSeparatorFromLinkText
const skipSeparatorFromLinkText = (text: string): string => {
  let pos = 0;
  if (text.charCodeAt(pos++) === BAR) {
    while (pos < text.length && text.charCodeAt(pos) === SPACE) pos++;
    return text.slice(pos);
  }
  return text;
};

// 5.9's findLinkNameEnd
const findLinkNameEnd = (text: string): number => {
  let pos = text.indexOf("://");
  if (pos === 0) {
    while (pos < text.length && text.charCodeAt(pos) !== BAR) pos++;
    return pos;
  }
  if (text.indexOf("()") === 0) return 2;
  if (text.charAt(0) === "<") {
    let brackets = 0;
    let i = 0;
    while (i < text.length) {
      if (text[i] === "<") brackets++;
      if (text[i] === ">") brackets--;
      i++;
      if (!brackets) return i;
    }
  }
  return 0;
};
