import type { SyntaxNode } from "../wasm-runtime";
import type {
  CodeFactsDeclarationKindV1,
  ExtractedDeclarationFactV1,
  ExtractedImportFactV1,
  ExtractedOccurrenceFactV1
} from "../types";

export interface RawExtractedTreeFacts {
  declarations: ExtractedDeclarationFactV1[];
  imports: ExtractedImportFactV1[];
  occurrences: ExtractedOccurrenceFactV1[];
}

export class FactCollector {
  readonly declarations: ExtractedDeclarationFactV1[] = [];
  readonly imports: ExtractedImportFactV1[] = [];
  readonly occurrences: ExtractedOccurrenceFactV1[] = [];
  readonly #occSeen = new Set<string>();

  addDeclaration(input: {
    parentDeclOrd: number | null;
    name: string;
    qualifiedName: string;
    kind: CodeFactsDeclarationKindV1;
    node: SyntaxNode;
    isExported: boolean;
  }): number {
    const declOrd = this.declarations.length;
    this.declarations.push({
      declOrd,
      parentDeclOrd: input.parentDeclOrd,
      name: input.name,
      qualifiedName: input.qualifiedName,
      kind: input.kind,
      startLine: input.node.startPosition.row + 1,
      endLine: input.node.endPosition.row + 1,
      startCol: input.node.startPosition.column,
      endCol: input.node.endPosition.column,
      isExported: input.isExported
    });
    return declOrd;
  }

  addImport(input: Omit<ExtractedImportFactV1, "impOrd">): void {
    if (!input.specifier) return;
    this.imports.push({
      impOrd: this.imports.length,
      ...input
    });
  }

  addOccurrence(input: Omit<ExtractedOccurrenceFactV1, "occOrd">): void {
    if (!input.calleeName) return;
    const dedupeKey = `${input.enclosingDeclOrd ?? -1}|${input.kind}|${input.receiverName ?? ""}|${input.calleeName}|${input.line}|${input.col}`;
    if (this.#occSeen.has(dedupeKey)) return;
    this.#occSeen.add(dedupeKey);
    this.occurrences.push({
      occOrd: this.occurrences.length,
      ...input
    });
  }

  markExportedByName(localName: string): void {
    for (const decl of this.declarations) {
      if (decl.parentDeclOrd === null && decl.name === localName) {
        decl.isExported = true;
      }
    }
  }
}

export function unquoteStringLiteral(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

const TS_DECLARATION_NODE_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "internal_module",
  "module"
]);

export function extractTsJsFacts(root: SyntaxNode): RawExtractedTreeFacts {
  const collector = new FactCollector();
  const deferredLocalExports: string[] = [];
  const declNameSpanKeys = new Set<string>();

  const spanKey = (n: SyntaxNode) =>
    `${n.startPosition.row}:${n.startPosition.column}:${n.endPosition.row}:${n.endPosition.column}`;

  function qualify(parentOrd: number | null, name: string): string {
    if (parentOrd === null) return name;
    const parent = collector.declarations[parentOrd];
    return parent ? `${parent.qualifiedName}.${name}` : name;
  }

  function extractImportStatement(stmt: SyntaxNode): void {
    const sourceNode = stmt.childForFieldName("source");
    if (!sourceNode) return;
    const specifier = unquoteStringLiteral(sourceNode.text);
    const line = stmt.startPosition.row + 1;
    const stmtText = stmt.text.trimStart();
    const isStmtTypeOnly = /^import\s+type\b/.test(stmtText);

    const importClause = stmt.namedChildren.find((child) => child.type === "import_clause");
    if (!importClause) {
      collector.addImport({
        specifier,
        importedName: null,
        localName: null,
        isReexport: false,
        isNamespace: false,
        isTypeOnly: isStmtTypeOnly,
        line
      });
      return;
    }

    for (const clauseChild of importClause.namedChildren) {
      if (clauseChild.type === "identifier") {
        collector.addImport({
          specifier,
          importedName: "default",
          localName: clauseChild.text,
          isReexport: false,
          isNamespace: false,
          isTypeOnly: isStmtTypeOnly,
          line
        });
      } else if (clauseChild.type === "namespace_import") {
        const alias = clauseChild.namedChildren.find((c) => c.type === "identifier");
        collector.addImport({
          specifier,
          importedName: "*",
          localName: alias?.text ?? null,
          isReexport: false,
          isNamespace: true,
          isTypeOnly: isStmtTypeOnly,
          line
        });
      } else if (clauseChild.type === "named_imports") {
        for (const spec of clauseChild.namedChildren) {
          if (spec.type !== "import_specifier") continue;
          const nameNode = spec.childForFieldName("name");
          const aliasNode = spec.childForFieldName("alias");
          if (!nameNode) continue;
          const isSpecType = isStmtTypeOnly || /^type\s+/.test(spec.text.trimStart());
          collector.addImport({
            specifier,
            importedName: nameNode.text,
            localName: (aliasNode ?? nameNode).text,
            isReexport: false,
            isNamespace: false,
            isTypeOnly: isSpecType,
            line
          });
        }
      }
    }
  }

  function extractExportStatement(stmt: SyntaxNode, parentDeclOrd: number | null): void {
    const sourceNode = stmt.childForFieldName("source");
    const line = stmt.startPosition.row + 1;
    const isStmtTypeOnly = /^export\s+type\b/.test(stmt.text.trimStart());

    if (sourceNode) {
      const specifier = unquoteStringLiteral(sourceNode.text);
      const exportClause = stmt.namedChildren.find((c) => c.type === "export_clause");
      const nsExport = stmt.namedChildren.find((c) => c.type === "namespace_export");
      if (nsExport) {
        const alias = nsExport.namedChildren.find((c) => c.type === "identifier" || c.type === "property_identifier");
        collector.addImport({
          specifier,
          importedName: "*",
          localName: alias?.text ?? null,
          isReexport: true,
          isNamespace: true,
          isTypeOnly: isStmtTypeOnly,
          line
        });
      } else if (exportClause) {
        for (const spec of exportClause.namedChildren) {
          if (spec.type !== "export_specifier") continue;
          const nameNode = spec.childForFieldName("name");
          const aliasNode = spec.childForFieldName("alias");
          if (!nameNode) continue;
          const isSpecType = isStmtTypeOnly || /^type\s+/.test(spec.text.trimStart());
          collector.addImport({
            specifier,
            importedName: nameNode.text,
            localName: (aliasNode ?? nameNode).text,
            isReexport: true,
            isNamespace: false,
            isTypeOnly: isSpecType,
            line
          });
        }
      } else {
        // Wildcard re-export without clause
        collector.addImport({
          specifier,
          importedName: "*",
          localName: null,
          isReexport: true,
          isNamespace: false,
          isTypeOnly: isStmtTypeOnly,
          line
        });
      }
      return;
    }

    const exportClause = stmt.namedChildren.find((c) => c.type === "export_clause");
    if (exportClause) {
      for (const spec of exportClause.namedChildren) {
        if (spec.type !== "export_specifier") continue;
        const nameNode = spec.childForFieldName("name");
        if (nameNode) deferredLocalExports.push(nameNode.text);
      }
      return;
    }

    const decl = stmt.childForFieldName("declaration") ?? stmt.childForFieldName("value");
    if (decl) {
      visitNode(decl, parentDeclOrd, true, true);
    }
  }

  function visitVariableDeclarations(
    node: SyntaxNode,
    parentDeclOrd: number | null,
    isExported: boolean
  ): void {
    const isConst = node.text.trimStart().startsWith("const ");
    const declarators = node.namedChildren.filter((c) => c.type === "variable_declarator");
    for (const declarator of declarators) {
      const nameNode = declarator.childForFieldName("name");
      const valueNode = declarator.childForFieldName("value");
      if (!nameNode || nameNode.type !== "identifier") {
        if (valueNode) visitNode(valueNode, parentDeclOrd, false, false);
        continue;
      }
      declNameSpanKeys.add(spanKey(nameNode));
      const isFuncValue =
        valueNode !== null &&
        (valueNode.type === "arrow_function" ||
          valueNode.type === "function_expression" ||
          valueNode.type === "function" ||
          valueNode.type === "generator_function");
      const kind: CodeFactsDeclarationKindV1 = isFuncValue
        ? "function"
        : isConst
          ? "constant"
          : "variable";
      const spanTarget = declarators.length === 1 ? node : declarator;
      const ord = collector.addDeclaration({
        parentDeclOrd,
        name: nameNode.text,
        qualifiedName: qualify(parentDeclOrd, nameNode.text),
        kind,
        node: spanTarget,
        isExported
      });
      const typeAnnotation = declarator.childForFieldName("type");
      if (typeAnnotation) visitNode(typeAnnotation, ord, false, false);
      if (valueNode) visitNode(valueNode, ord, false, false);
    }
  }

  function visitNode(
    node: SyntaxNode,
    enclosingDeclOrd: number | null,
    isExported: boolean,
    allowVarDecl: boolean
  ): void {
    switch (node.type) {
      case "import_statement":
        extractImportStatement(node);
        return;

      case "export_statement":
        extractExportStatement(node, enclosingDeclOrd);
        return;

      case "lexical_declaration":
      case "variable_declaration":
        if (allowVarDecl) {
          visitVariableDeclarations(node, enclosingDeclOrd, isExported);
          return;
        }
        break;

      case "function_declaration":
      case "generator_function_declaration":
      case "class_declaration":
      case "abstract_class_declaration":
      case "interface_declaration":
      case "type_alias_declaration":
      case "enum_declaration":
      case "internal_module":
      case "module": {
        const nameNode = node.childForFieldName("name");
        const name = nameNode?.text ?? (isExported ? "default" : "");
        if (nameNode) declNameSpanKeys.add(spanKey(nameNode));
        if (name) {
          const kind: CodeFactsDeclarationKindV1 =
            node.type === "function_declaration" || node.type === "generator_function_declaration"
              ? "function"
              : node.type === "class_declaration" || node.type === "abstract_class_declaration"
                ? "class"
                : node.type === "interface_declaration"
                  ? "interface"
                  : node.type === "type_alias_declaration"
                    ? "type_alias"
                    : node.type === "enum_declaration"
                      ? "enum"
                      : "namespace";
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name,
            qualifiedName: qualify(enclosingDeclOrd, name),
            kind,
            node,
            isExported
          });
          const childAllowsVars = kind === "namespace";
          for (const child of node.namedChildren) {
            if (child === nameNode) continue;
            visitNode(child, ord, false, childAllowsVars);
          }
          return;
        }
        break;
      }

      case "method_definition":
      case "abstract_method_signature": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          declNameSpanKeys.add(spanKey(nameNode));
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name: nameNode.text,
            qualifiedName: qualify(enclosingDeclOrd, nameNode.text),
            kind: "method",
            node,
            isExported: false
          });
          for (const child of node.namedChildren) {
            if (child === nameNode) continue;
            visitNode(child, ord, false, false);
          }
          return;
        }
        break;
      }

      case "call_expression": {
        const fnNode = node.childForFieldName("function");
        const argsNode = node.childForFieldName("arguments");
        if (fnNode) {
          if (fnNode.type === "import") {
            const firstArg = argsNode?.namedChildren[0];
            if (firstArg && firstArg.type === "string") {
              collector.addImport({
                specifier: unquoteStringLiteral(firstArg.text),
                importedName: "*",
                localName: null,
                isReexport: false,
                isNamespace: true,
                isTypeOnly: false,
                line: node.startPosition.row + 1
              });
            }
          } else if (fnNode.type === "identifier") {
            const firstArg = argsNode?.namedChildren[0];
            if (fnNode.text === "require" && firstArg && firstArg.type === "string") {
              collector.addImport({
                specifier: unquoteStringLiteral(firstArg.text),
                importedName: "*",
                localName: null,
                isReexport: false,
                isNamespace: true,
                isTypeOnly: false,
                line: node.startPosition.row + 1
              });
            } else {
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: fnNode.text,
                receiverName: null,
                kind: "calls",
                line: fnNode.startPosition.row + 1,
                col: fnNode.startPosition.column
              });
            }
          } else if (fnNode.type === "member_expression") {
            const obj = fnNode.childForFieldName("object");
            const prop = fnNode.childForFieldName("property");
            if (prop) {
              const receiver =
                obj && (obj.type === "identifier" || obj.type === "this" || obj.type === "super")
                  ? obj.text
                  : null;
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: prop.text,
                receiverName: receiver,
                kind: "calls",
                line: prop.startPosition.row + 1,
                col: prop.startPosition.column
              });
            }
          }
        }
        break;
      }

      case "new_expression": {
        const ctor = node.childForFieldName("constructor");
        if (ctor) {
          if (ctor.type === "identifier") {
            collector.addOccurrence({
              enclosingDeclOrd,
              calleeName: ctor.text,
              receiverName: null,
              kind: "calls",
              line: ctor.startPosition.row + 1,
              col: ctor.startPosition.column
            });
          } else if (ctor.type === "member_expression") {
            const obj = ctor.childForFieldName("object");
            const prop = ctor.childForFieldName("property");
            if (prop) {
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: prop.text,
                receiverName: obj && obj.type === "identifier" ? obj.text : null,
                kind: "calls",
                line: prop.startPosition.row + 1,
                col: prop.startPosition.column
              });
            }
          }
        }
        break;
      }

      case "member_expression": {
        const parent = node.parent;
        const isCallCallee = parent?.type === "call_expression" && sameSyntaxNode(parent.childForFieldName("function"), node);
        const isNewCtor = parent?.type === "new_expression" && sameSyntaxNode(parent.childForFieldName("constructor"), node);
        const isAssignTarget = (parent?.type === "assignment_expression" || parent?.type === "augmented_assignment_expression")
          && sameSyntaxNode(parent.childForFieldName("left"), node);
        if (!isCallCallee && !isNewCtor && !isAssignTarget) {
          const obj = node.childForFieldName("object");
          const prop = node.childForFieldName("property");
          if (obj && obj.type === "identifier" && prop && !isLocalBindingInEnclosingScope(obj, obj.text)) {
            collector.addOccurrence({
              enclosingDeclOrd,
              calleeName: prop.text,
              receiverName: obj.text,
              kind: "references",
              line: prop.startPosition.row + 1,
              col: prop.startPosition.column
            });
          }
        }
        break;
      }

      case "shorthand_property_identifier": {
        if (!declNameSpanKeys.has(spanKey(node)) && !isLocalBindingInEnclosingScope(node, node.text)) {
          collector.addOccurrence({
            enclosingDeclOrd,
            calleeName: node.text,
            receiverName: null,
            kind: "references",
            line: node.startPosition.row + 1,
            col: node.startPosition.column
          });
        }
        return;
      }

      case "identifier": {
        if (!declNameSpanKeys.has(spanKey(node)) && isValueReferenceIdentifier(node) && !isLocalBindingInEnclosingScope(node, node.text)) {
          collector.addOccurrence({
            enclosingDeclOrd,
            calleeName: node.text,
            receiverName: null,
            kind: "references",
            line: node.startPosition.row + 1,
            col: node.startPosition.column
          });
        }
        return;
      }

      case "type_identifier": {
        if (!declNameSpanKeys.has(spanKey(node)) && node.parent?.type !== "nested_type_identifier") {
          collector.addOccurrence({
            enclosingDeclOrd,
            calleeName: node.text,
            receiverName: null,
            kind: "references",
            line: node.startPosition.row + 1,
            col: node.startPosition.column
          });
        }
        return;
      }

      case "nested_type_identifier": {
        const modNode = node.childForFieldName("module");
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          collector.addOccurrence({
            enclosingDeclOrd,
            calleeName: nameNode.text,
            receiverName: modNode?.text ?? null,
            kind: "references",
            line: nameNode.startPosition.row + 1,
            col: nameNode.startPosition.column
          });
        }
        return;
      }

      default:
        break;
    }

    const isNamespaceBody =
      node.type === "statement_block" &&
      node.parent !== null &&
      (node.parent.type === "internal_module" || node.parent.type === "module");
    const nextAllowVars = node === root || isNamespaceBody;

    for (const child of node.namedChildren) {
      const childTopDecl = nextAllowVars && TS_DECLARATION_NODE_TYPES.has(child.type);
      visitNode(child, enclosingDeclOrd, false, nextAllowVars && !childTopDecl);
    }
  }

  visitNode(root, null, false, true);
  for (const exportedName of deferredLocalExports) {
    collector.markExportedByName(exportedName);
  }
  return {
    declarations: collector.declarations,
    imports: collector.imports,
    occurrences: collector.occurrences
  };
}

const NON_REFERENCE_IDENTIFIER_PARENTS = new Set([
  "formal_parameters",
  "required_parameter",
  "optional_parameter",
  "rest_pattern",
  "object_pattern",
  "array_pattern",
  "import_specifier",
  "import_clause",
  "namespace_import",
  "export_specifier",
  "labeled_statement",
  "break_statement",
  "continue_statement",
  "meta_property",
  "shorthand_property_identifier_pattern"
]);

function collectPatternIdentifiers(pattern: SyntaxNode | null | undefined, out: Set<string>): void {
  if (!pattern) return;
  if (pattern.type === "identifier" || pattern.type === "shorthand_property_identifier_pattern") {
    out.add(pattern.text);
    return;
  }
  if (pattern.type === "required_parameter" || pattern.type === "optional_parameter") {
    collectPatternIdentifiers(pattern.childForFieldName("pattern") ?? pattern.namedChildren[0], out);
    return;
  }
  if (pattern.type === "assignment_pattern") {
    collectPatternIdentifiers(pattern.childForFieldName("left"), out);
    return;
  }
  if (pattern.type === "pair_pattern") {
    collectPatternIdentifiers(pattern.childForFieldName("value"), out);
    return;
  }
  if (pattern.type === "rest_pattern" || pattern.type === "array_pattern" || pattern.type === "object_pattern") {
    for (const child of pattern.namedChildren) {
      collectPatternIdentifiers(child, out);
    }
  }
}

function isLocalBindingInEnclosingScope(node: SyntaxNode, name: string): boolean {
  let cur: SyntaxNode | null = node.parent;
  while (cur && cur.type !== "program") {
    if (
      cur.type === "function_declaration" ||
      cur.type === "generator_function_declaration" ||
      cur.type === "method_definition" ||
      cur.type === "arrow_function" ||
      cur.type === "function_expression" ||
      cur.type === "function" ||
      cur.type === "generator_function"
    ) {
      const bound = new Set<string>();
      const singleParam = cur.childForFieldName("parameter");
      if (singleParam) collectPatternIdentifiers(singleParam, bound);
      const params = cur.childForFieldName("parameters");
      if (params) {
        for (const p of params.namedChildren) collectPatternIdentifiers(p, bound);
      }
      if (bound.has(name)) return true;
    } else if (cur.type === "catch_clause") {
      const bound = new Set<string>();
      collectPatternIdentifiers(cur.childForFieldName("parameter"), bound);
      if (bound.has(name)) return true;
    } else if (
      cur.type === "statement_block" &&
      cur.parent?.type !== "internal_module" &&
      cur.parent?.type !== "module"
    ) {
      const bound = new Set<string>();
      for (const stmt of cur.namedChildren) {
        if (stmt.type === "lexical_declaration" || stmt.type === "variable_declaration") {
          for (const decl of stmt.namedChildren) {
            if (decl.type === "variable_declarator") {
              collectPatternIdentifiers(decl.childForFieldName("name"), bound);
            }
          }
        }
      }
      if (bound.has(name)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function sameSyntaxNode(left: SyntaxNode | null | undefined, right: SyntaxNode): boolean {
  if (!left) return false;
  const leftId = (left as unknown as { id?: number }).id;
  const rightId = (right as unknown as { id?: number }).id;
  if (leftId !== undefined && rightId !== undefined) return leftId === rightId;
  return (
    left.startPosition.row === right.startPosition.row &&
    left.startPosition.column === right.startPosition.column &&
    left.endPosition.row === right.endPosition.row &&
    left.endPosition.column === right.endPosition.column &&
    left.type === right.type
  );
}

function isValueReferenceIdentifier(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (NON_REFERENCE_IDENTIFIER_PARENTS.has(parent.type)) return false;
  if (parent.type === "call_expression" && sameSyntaxNode(parent.childForFieldName("function"), node)) return false;
  if (parent.type === "new_expression" && sameSyntaxNode(parent.childForFieldName("constructor"), node)) return false;
  if (parent.type === "member_expression" && sameSyntaxNode(parent.childForFieldName("object"), node)) return false;
  if (parent.type === "variable_declarator" && sameSyntaxNode(parent.childForFieldName("name"), node)) return false;
  if (parent.type === "assignment_pattern" && sameSyntaxNode(parent.childForFieldName("left"), node)) return false;
  if (parent.type === "pair_pattern" && sameSyntaxNode(parent.childForFieldName("value"), node)) return false;
  if (parent.type === "catch_clause" && sameSyntaxNode(parent.childForFieldName("parameter"), node)) return false;
  if (parent.type === "arrow_function" && sameSyntaxNode(parent.childForFieldName("parameter"), node)) return false;
  if ((parent.type === "for_in_statement" || parent.type === "for_of_statement") && sameSyntaxNode(parent.childForFieldName("left"), node)) return false;
  if (
    (parent.type === "function_expression" ||
      parent.type === "function" ||
      parent.type === "generator_function" ||
      parent.type === "class") &&
    sameSyntaxNode(parent.childForFieldName("name"), node)
  ) {
    return false;
  }
  return true;
}
