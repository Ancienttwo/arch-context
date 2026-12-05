import type { SyntaxNode } from "../wasm-runtime";
import { FactCollector, unquoteStringLiteral, type RawExtractedTreeFacts } from "./ts-js";
import type { CodeFactsDeclarationKindV1 } from "../types";

export function extractPythonFacts(root: SyntaxNode): RawExtractedTreeFacts {
  const collector = new FactCollector();
  let explicitAllExports: Set<string> | undefined;

  // First scan top-level `__all__ = [...]` if present.
  for (const stmt of root.namedChildren) {
    if (stmt.type !== "expression_statement") continue;
    const assign = stmt.namedChildren[0];
    if (!assign || assign.type !== "assignment") continue;
    const left = assign.childForFieldName("left");
    const right = assign.childForFieldName("right");
    if (left?.text === "__all__" && right && (right.type === "list" || right.type === "tuple")) {
      explicitAllExports = new Set<string>();
      for (const elem of right.namedChildren) {
        if (elem.type === "string") {
          const contentNode = elem.namedChildren.find((c) => c.type === "string_content");
          explicitAllExports.add(contentNode ? contentNode.text : unquoteStringLiteral(elem.text));
        }
      }
    }
  }

  function isPyExported(name: string, parentOrd: number | null): boolean {
    if (parentOrd !== null) return !name.startsWith("_");
    if (explicitAllExports) return explicitAllExports.has(name);
    return !name.startsWith("_");
  }

  function qualify(parentOrd: number | null, name: string): string {
    if (parentOrd === null) return name;
    const parent = collector.declarations[parentOrd];
    return parent ? `${parent.qualifiedName}.${name}` : name;
  }

  function visit(node: SyntaxNode, enclosingDeclOrd: number | null, isModuleTop: boolean): void {
    switch (node.type) {
      case "import_statement": {
        const line = node.startPosition.row + 1;
        for (const child of node.namedChildren) {
          if (child.type === "dotted_name") {
            collector.addImport({
              specifier: child.text,
              importedName: "*",
              localName: child.text.split(".")[0] ?? child.text,
              isReexport: false,
              isNamespace: true,
              isTypeOnly: false,
              line
            });
          } else if (child.type === "aliased_import") {
            const nameNode = child.childForFieldName("name");
            const aliasNode = child.childForFieldName("alias");
            if (nameNode) {
              collector.addImport({
                specifier: nameNode.text,
                importedName: "*",
                localName: (aliasNode ?? nameNode).text,
                isReexport: false,
                isNamespace: true,
                isTypeOnly: false,
                line
              });
            }
          }
        }
        return;
      }

      case "import_from_statement": {
        const line = node.startPosition.row + 1;
        const moduleNode = node.childForFieldName("module_name");
        const specifier = moduleNode?.text ?? ".";
        const names = node.childrenForFieldName("name");
        const hasWildcard = node.namedChildren.some((c) => c.type === "wildcard_import");
        if (hasWildcard) {
          collector.addImport({
            specifier,
            importedName: "*",
            localName: null,
            isReexport: false,
            isNamespace: false,
            isTypeOnly: false,
            line
          });
          return;
        }
        for (const item of names) {
          if (item.type === "dotted_name") {
            collector.addImport({
              specifier,
              importedName: item.text,
              localName: item.text,
              isReexport: false,
              isNamespace: false,
              isTypeOnly: false,
              line
            });
          } else if (item.type === "aliased_import") {
            const orig = item.childForFieldName("name");
            const alias = item.childForFieldName("alias");
            if (orig) {
              collector.addImport({
                specifier,
                importedName: orig.text,
                localName: (alias ?? orig).text,
                isReexport: false,
                isNamespace: false,
                isTypeOnly: false,
                line
              });
            }
          }
        }
        return;
      }

      case "decorated_definition": {
        const inner = node.childForFieldName("definition");
        for (const child of node.namedChildren) {
          if (child === inner) continue;
          visit(child, enclosingDeclOrd, false);
        }
        if (inner) visit(inner, enclosingDeclOrd, isModuleTop);
        return;
      }

      case "class_definition":
      case "function_definition": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          const parentKind = enclosingDeclOrd !== null ? collector.declarations[enclosingDeclOrd]?.kind : undefined;
          const kind: CodeFactsDeclarationKindV1 =
            node.type === "class_definition"
              ? "class"
              : parentKind === "class"
                ? "method"
                : "function";
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name: nameNode.text,
            qualifiedName: qualify(enclosingDeclOrd, nameNode.text),
            kind,
            node,
            isExported: isPyExported(nameNode.text, enclosingDeclOrd)
          });
          for (const child of node.namedChildren) {
            if (child === nameNode) continue;
            visit(child, ord, false);
          }
          return;
        }
        break;
      }

      case "expression_statement": {
        if (isModuleTop) {
          const assign = node.namedChildren[0];
          if (assign?.type === "assignment") {
            const left = assign.childForFieldName("left");
            const right = assign.childForFieldName("right");
            if (left?.type === "identifier" && left.text !== "__all__") {
              const kind: CodeFactsDeclarationKindV1 = /^_?[A-Z][A-Z0-9_]*$/.test(left.text)
                ? "constant"
                : "variable";
              const ord = collector.addDeclaration({
                parentDeclOrd: null,
                name: left.text,
                qualifiedName: left.text,
                kind,
                node: assign,
                isExported: isPyExported(left.text, null)
              });
              if (right) visit(right, ord, false);
              return;
            }
          }
        }
        break;
      }

      case "call": {
        const fnNode = node.childForFieldName("function");
        if (fnNode) {
          if (fnNode.type === "identifier") {
            collector.addOccurrence({
              enclosingDeclOrd,
              calleeName: fnNode.text,
              receiverName: null,
              kind: "calls",
              line: fnNode.startPosition.row + 1,
              col: fnNode.startPosition.column
            });
          } else if (fnNode.type === "attribute") {
            const obj = fnNode.childForFieldName("object");
            const attr = fnNode.childForFieldName("attribute");
            if (attr) {
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: attr.text,
                receiverName: obj && obj.type === "identifier" ? obj.text : null,
                kind: "calls",
                line: attr.startPosition.row + 1,
                col: attr.startPosition.column
              });
            }
          }
        }
        break;
      }

      default:
        break;
    }

    for (const child of node.namedChildren) {
      visit(child, enclosingDeclOrd, node === root);
    }
  }

  visit(root, null, true);
  return {
    declarations: collector.declarations,
    imports: collector.imports,
    occurrences: collector.occurrences
  };
}

export function extractGoFacts(root: SyntaxNode): RawExtractedTreeFacts {
  const collector = new FactCollector();
  const isGoExported = (name: string) => /^[A-Z]/.test(name);

  function extractReceiverTypeName(receiverList: SyntaxNode | null): string | undefined {
    if (!receiverList) return undefined;
    for (const param of receiverList.namedChildren) {
      const typeNode = param.childForFieldName("type");
      if (!typeNode) continue;
      if (typeNode.type === "type_identifier") return typeNode.text;
      if (typeNode.type === "pointer_type") {
        const inner = typeNode.namedChildren.find((c) => c.type === "type_identifier" || c.type === "generic_type");
        if (inner?.type === "type_identifier") return inner.text;
        if (inner?.type === "generic_type") {
          return inner.childForFieldName("type")?.text;
        }
      }
      if (typeNode.type === "generic_type") {
        return typeNode.childForFieldName("type")?.text;
      }
    }
    return undefined;
  }

  function visit(node: SyntaxNode, enclosingDeclOrd: number | null, isPackageTop: boolean): void {
    switch (node.type) {
      case "import_spec": {
        const pathNode = node.childForFieldName("path");
        const nameNode = node.childForFieldName("name");
        if (pathNode) {
          const specifier = unquoteStringLiteral(pathNode.text);
          const rawAlias = nameNode?.text;
          const defaultPkg = specifier.split("/").pop() ?? specifier;
          collector.addImport({
            specifier,
            importedName: "*",
            localName: rawAlias === "_" ? null : rawAlias === "." ? "*" : (rawAlias ?? defaultPkg),
            isReexport: false,
            isNamespace: rawAlias !== ".",
            isTypeOnly: false,
            line: node.startPosition.row + 1
          });
        }
        return;
      }

      case "function_declaration": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          const ord = collector.addDeclaration({
            parentDeclOrd: null,
            name: nameNode.text,
            qualifiedName: nameNode.text,
            kind: "function",
            node,
            isExported: isGoExported(nameNode.text)
          });
          for (const child of node.namedChildren) {
            if (child === nameNode) continue;
            visit(child, ord, false);
          }
          return;
        }
        break;
      }

      case "method_declaration": {
        const nameNode = node.childForFieldName("name");
        const receiverNode = node.childForFieldName("receiver");
        if (nameNode) {
          const recvType = extractReceiverTypeName(receiverNode);
          const qualifiedName = recvType ? `${recvType}.${nameNode.text}` : nameNode.text;
          const ord = collector.addDeclaration({
            parentDeclOrd: null,
            name: nameNode.text,
            qualifiedName,
            kind: "method",
            node,
            isExported: isGoExported(nameNode.text)
          });
          for (const child of node.namedChildren) {
            if (child === nameNode) continue;
            visit(child, ord, false);
          }
          return;
        }
        break;
      }

      case "type_spec": {
        const nameNode = node.childForFieldName("name");
        const typeBody = node.childForFieldName("type");
        if (nameNode) {
          const kind: CodeFactsDeclarationKindV1 =
            typeBody?.type === "struct_type"
              ? "struct"
              : typeBody?.type === "interface_type"
                ? "interface"
                : "type_alias";
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name: nameNode.text,
            qualifiedName: nameNode.text,
            kind,
            node,
            isExported: isGoExported(nameNode.text)
          });
          if (typeBody) visit(typeBody, ord, false);
          return;
        }
        break;
      }

      case "const_spec":
      case "var_spec": {
        if (isPackageTop) {
          const kind: CodeFactsDeclarationKindV1 = node.type === "const_spec" ? "constant" : "variable";
          const nameNodes = node.childrenForFieldName("name");
          let lastOrd = enclosingDeclOrd;
          for (const n of nameNodes) {
            lastOrd = collector.addDeclaration({
              parentDeclOrd: null,
              name: n.text,
              qualifiedName: n.text,
              kind,
              node,
              isExported: isGoExported(n.text)
            });
          }
          const valueNode = node.childForFieldName("value");
          if (valueNode) visit(valueNode, lastOrd, false);
          return;
        }
        break;
      }

      case "call_expression": {
        const fnNode = node.childForFieldName("function");
        if (fnNode) {
          if (fnNode.type === "identifier") {
            collector.addOccurrence({
              enclosingDeclOrd,
              calleeName: fnNode.text,
              receiverName: null,
              kind: "calls",
              line: fnNode.startPosition.row + 1,
              col: fnNode.startPosition.column
            });
          } else if (fnNode.type === "selector_expression") {
            const operand = fnNode.childForFieldName("operand");
            const field = fnNode.childForFieldName("field");
            if (field) {
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: field.text,
                receiverName: operand && operand.type === "identifier" ? operand.text : null,
                kind: "calls",
                line: field.startPosition.row + 1,
                col: field.startPosition.column
              });
            }
          }
        }
        break;
      }

      case "qualified_type": {
        const pkg = node.childForFieldName("package");
        const name = node.childForFieldName("name");
        if (name) {
          collector.addOccurrence({
            enclosingDeclOrd,
            calleeName: name.text,
            receiverName: pkg?.text ?? null,
            kind: "references",
            line: name.startPosition.row + 1,
            col: name.startPosition.column
          });
        }
        return;
      }

      default:
        break;
    }

    const passTop = node === root || node.type === "const_declaration" || node.type === "var_declaration" || node.type === "type_declaration";
    for (const child of node.namedChildren) {
      visit(child, enclosingDeclOrd, isPackageTop && passTop);
    }
  }

  visit(root, null, true);
  return {
    declarations: collector.declarations,
    imports: collector.imports,
    occurrences: collector.occurrences
  };
}

export function extractRustFacts(root: SyntaxNode): RawExtractedTreeFacts {
  const collector = new FactCollector();
  const hasPubVisibility = (node: SyntaxNode) =>
    node.namedChildren.some((child) => child.type === "visibility_modifier");

  function qualify(parentOrd: number | null, name: string): string {
    if (parentOrd === null) return name;
    const parent = collector.declarations[parentOrd];
    return parent ? `${parent.qualifiedName}::${name}` : name;
  }

  function expandUseTree(tree: SyntaxNode, prefix: string, isReexport: boolean, line: number): void {
    switch (tree.type) {
      case "identifier":
      case "crate":
      case "self":
      case "super": {
        const full = prefix ? `${prefix}::${tree.text}` : tree.text;
        const segments = full.split("::");
        const item = segments[segments.length - 1]!;
        const modPath = segments.length > 1 ? segments.slice(0, -1).join("::") : full;
        collector.addImport({
          specifier: modPath,
          importedName: item,
          localName: item === "self" ? (segments[segments.length - 2] ?? "self") : item,
          isReexport,
          isNamespace: false,
          isTypeOnly: false,
          line
        });
        return;
      }

      case "scoped_identifier": {
        const pathNode = tree.childForFieldName("path");
        const nameNode = tree.childForFieldName("name");
        const basePath = pathNode ? (prefix ? `${prefix}::${pathNode.text}` : pathNode.text) : prefix;
        const item = nameNode?.text ?? tree.text;
        const local = item === "self" ? (basePath.split("::").pop() ?? "self") : item;
        collector.addImport({
          specifier: basePath || item,
          importedName: item,
          localName: local,
          isReexport,
          isNamespace: false,
          isTypeOnly: false,
          line
        });
        return;
      }

      case "use_as_clause": {
        const pathNode = tree.childForFieldName("path");
        const aliasNode = tree.childForFieldName("alias");
        if (!pathNode) return;
        const full = prefix ? `${prefix}::${pathNode.text}` : pathNode.text;
        const parts = full.split("::");
        const item = parts[parts.length - 1]!;
        const modPath = parts.length > 1 ? parts.slice(0, -1).join("::") : full;
        collector.addImport({
          specifier: modPath,
          importedName: item,
          localName: aliasNode?.text ?? item,
          isReexport,
          isNamespace: false,
          isTypeOnly: false,
          line
        });
        return;
      }

      case "use_wildcard": {
        const modNode = tree.namedChildren[0];
        const modPath = modNode ? (prefix ? `${prefix}::${modNode.text}` : modNode.text) : prefix;
        collector.addImport({
          specifier: modPath || "*",
          importedName: "*",
          localName: null,
          isReexport,
          isNamespace: false,
          isTypeOnly: false,
          line
        });
        return;
      }

      case "scoped_use_list": {
        const pathNode = tree.childForFieldName("path");
        const listNode = tree.childForFieldName("list");
        const nextPrefix = pathNode ? (prefix ? `${prefix}::${pathNode.text}` : pathNode.text) : prefix;
        if (listNode) {
          for (const item of listNode.namedChildren) {
            expandUseTree(item, nextPrefix, isReexport, line);
          }
        }
        return;
      }

      case "use_list": {
        for (const item of tree.namedChildren) {
          expandUseTree(item, prefix, isReexport, line);
        }
        return;
      }

      default:
        break;
    }
  }

  function cleanImplTypeName(typeNode: SyntaxNode): string {
    if (typeNode.type === "generic_type") {
      return typeNode.childForFieldName("type")?.text ?? typeNode.text;
    }
    return typeNode.text;
  }

  function visit(node: SyntaxNode, enclosingDeclOrd: number | null): void {
    switch (node.type) {
      case "use_declaration": {
        const arg = node.childForFieldName("argument");
        if (arg) {
          expandUseTree(arg, "", hasPubVisibility(node), node.startPosition.row + 1);
        }
        return;
      }

      case "mod_item": {
        const nameNode = node.childForFieldName("name");
        const bodyNode = node.childForFieldName("body");
        if (nameNode) {
          const isPub = hasPubVisibility(node);
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name: nameNode.text,
            qualifiedName: qualify(enclosingDeclOrd, nameNode.text),
            kind: "module",
            node,
            isExported: isPub
          });
          if (!bodyNode) {
            collector.addImport({
              specifier: `mod::${nameNode.text}`,
              importedName: "*",
              localName: nameNode.text,
              isReexport: isPub,
              isNamespace: true,
              isTypeOnly: false,
              line: node.startPosition.row + 1
            });
            return;
          }
          visit(bodyNode, ord);
          return;
        }
        break;
      }

      case "function_item":
      case "struct_item":
      case "enum_item":
      case "trait_item":
      case "type_item":
      case "const_item":
      case "static_item": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          const parentKind = enclosingDeclOrd !== null ? collector.declarations[enclosingDeclOrd]?.kind : undefined;
          const kind: CodeFactsDeclarationKindV1 =
            node.type === "function_item"
              ? parentKind === "impl" || parentKind === "trait"
                ? "method"
                : "function"
              : node.type === "struct_item"
                ? "struct"
                : node.type === "enum_item"
                  ? "enum"
                  : node.type === "trait_item"
                    ? "trait"
                    : node.type === "type_item"
                      ? "type_alias"
                      : "constant";
          const isTraitMethod = parentKind === "trait" && node.type === "function_item";
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name: nameNode.text,
            qualifiedName: qualify(enclosingDeclOrd, nameNode.text),
            kind,
            node,
            isExported: hasPubVisibility(node) || isTraitMethod
          });
          for (const child of node.namedChildren) {
            if (child === nameNode) continue;
            visit(child, ord);
          }
          return;
        }
        break;
      }

      case "impl_item": {
        const typeNode = node.childForFieldName("type");
        const bodyNode = node.childForFieldName("body");
        if (typeNode) {
          const implName = cleanImplTypeName(typeNode);
          const ord = collector.addDeclaration({
            parentDeclOrd: enclosingDeclOrd,
            name: implName,
            qualifiedName: qualify(enclosingDeclOrd, implName),
            kind: "impl",
            node,
            isExported: false
          });
          if (bodyNode) visit(bodyNode, ord);
          return;
        }
        break;
      }

      case "call_expression": {
        const fnNode = node.childForFieldName("function");
        if (fnNode) {
          if (fnNode.type === "identifier") {
            collector.addOccurrence({
              enclosingDeclOrd,
              calleeName: fnNode.text,
              receiverName: null,
              kind: "calls",
              line: fnNode.startPosition.row + 1,
              col: fnNode.startPosition.column
            });
          } else if (fnNode.type === "scoped_identifier") {
            const pathNode = fnNode.childForFieldName("path");
            const nameNode = fnNode.childForFieldName("name");
            if (nameNode) {
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: nameNode.text,
                receiverName: pathNode?.text ?? null,
                kind: "calls",
                line: nameNode.startPosition.row + 1,
                col: nameNode.startPosition.column
              });
            }
          } else if (fnNode.type === "field_expression") {
            const valNode = fnNode.childForFieldName("value");
            const fieldNode = fnNode.childForFieldName("field");
            if (fieldNode) {
              collector.addOccurrence({
                enclosingDeclOrd,
                calleeName: fieldNode.text,
                receiverName: valNode && valNode.type === "identifier" ? valNode.text : null,
                kind: "calls",
                line: fieldNode.startPosition.row + 1,
                col: fieldNode.startPosition.column
              });
            }
          }
        }
        break;
      }

      case "scoped_type_identifier": {
        const pathNode = node.childForFieldName("path");
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          collector.addOccurrence({
            enclosingDeclOrd,
            calleeName: nameNode.text,
            receiverName: pathNode?.text ?? null,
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

    for (const child of node.namedChildren) {
      visit(child, enclosingDeclOrd);
    }
  }

  visit(root, null);
  return {
    declarations: collector.declarations,
    imports: collector.imports,
    occurrences: collector.occurrences
  };
}
