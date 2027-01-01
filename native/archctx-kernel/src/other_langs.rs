use std::collections::HashSet;
use tree_sitter::Node;

use crate::types::{unquote_string_literal, FactCollector, SourceView};

fn is_python_const_name(s: &str) -> bool {
    let s = s.strip_prefix('_').unwrap_or(s);
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_uppercase() {
        return false;
    }
    chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

pub fn extract_python_facts(root: Node, src: &SourceView<'_>) -> FactCollector {
    let mut collector = FactCollector::new();
    let mut explicit_all_exports: Option<HashSet<String>> = None;

    {
        let mut cursor = root.walk();
        for stmt in root.named_children(&mut cursor) {
            if stmt.kind() != "expression_statement" {
                continue;
            }
            let Some(assign) = stmt.named_child(0) else {
                continue;
            };
            if assign.kind() != "assignment" {
                continue;
            }
            let left = assign.child_by_field_name("left");
            let right = assign.child_by_field_name("right");
            if left.is_some_and(|l| src.node_text(l) == "__all__") {
                if let Some(r) = right {
                    if r.kind() == "list" || r.kind() == "tuple" {
                        let mut set = HashSet::new();
                        let mut rcur = r.walk();
                        for elem in r.named_children(&mut rcur) {
                            if elem.kind() == "string" {
                                let mut scur = elem.walk();
                                let content = elem
                                    .named_children(&mut scur)
                                    .find(|c| c.kind() == "string_content")
                                    .map(|c| src.node_text(c).to_string())
                                    .unwrap_or_else(|| unquote_string_literal(src.node_text(elem)));
                                set.insert(content);
                            }
                        }
                        explicit_all_exports = Some(set);
                    }
                }
            }
        }
    }

    fn is_py_exported(
        name: &str,
        parent_ord: Option<usize>,
        explicit: &Option<HashSet<String>>,
    ) -> bool {
        if parent_ord.is_some() {
            return !name.starts_with('_');
        }
        if let Some(set) = explicit {
            return set.contains(name);
        }
        !name.starts_with('_')
    }

    fn qualify(collector: &FactCollector, parent_ord: Option<usize>, name: &str) -> String {
        if let Some(p) = parent_ord {
            if let Some(parent) = collector.declarations.get(p) {
                return format!("{}.{}", parent.qualified_name, name);
            }
        }
        name.to_string()
    }

    fn visit(
        node: Node,
        enclosing_decl_ord: Option<usize>,
        is_module_top: bool,
        root: Node,
        src: &SourceView<'_>,
        explicit: &Option<HashSet<String>>,
        collector: &mut FactCollector,
    ) {
        match node.kind() {
            "import_statement" => {
                let line = node.start_position().row + 1;
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    if child.kind() == "dotted_name" {
                        let text = src.node_text(child);
                        let local = text.split('.').next().unwrap_or(text).to_string();
                        collector.add_import(
                            text.to_string(),
                            Some("*".to_string()),
                            Some(local),
                            false,
                            true,
                            false,
                            line,
                        );
                    } else if child.kind() == "aliased_import" {
                        if let Some(name_node) = child.child_by_field_name("name") {
                            let alias = child.child_by_field_name("alias").unwrap_or(name_node);
                            collector.add_import(
                                src.node_text(name_node).to_string(),
                                Some("*".to_string()),
                                Some(src.node_text(alias).to_string()),
                                false,
                                true,
                                false,
                                line,
                            );
                        }
                    }
                }
                return;
            }
            "import_from_statement" => {
                let line = node.start_position().row + 1;
                let specifier = node
                    .child_by_field_name("module_name")
                    .map(|m| src.node_text(m).to_string())
                    .unwrap_or_else(|| ".".to_string());
                let has_wildcard = {
                    let mut cursor = node.walk();
                    let found = node
                        .named_children(&mut cursor)
                        .any(|c| c.kind() == "wildcard_import");
                    found
                };
                if has_wildcard {
                    collector.add_import(
                        specifier,
                        Some("*".to_string()),
                        None,
                        false,
                        false,
                        false,
                        line,
                    );
                    return;
                }
                let mut cursor = node.walk();
                for item in node.children_by_field_name("name", &mut cursor) {
                    if item.kind() == "dotted_name" {
                        let text = src.node_text(item).to_string();
                        collector.add_import(
                            specifier.clone(),
                            Some(text.clone()),
                            Some(text),
                            false,
                            false,
                            false,
                            line,
                        );
                    } else if item.kind() == "aliased_import" {
                        if let Some(orig) = item.child_by_field_name("name") {
                            let alias = item.child_by_field_name("alias").unwrap_or(orig);
                            collector.add_import(
                                specifier.clone(),
                                Some(src.node_text(orig).to_string()),
                                Some(src.node_text(alias).to_string()),
                                false,
                                false,
                                false,
                                line,
                            );
                        }
                    }
                }
                return;
            }
            "decorated_definition" => {
                let inner = node.child_by_field_name("definition");
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    if inner.is_some_and(|i| i.id() == child.id()) {
                        continue;
                    }
                    visit(child, enclosing_decl_ord, false, root, src, explicit, collector);
                }
                if let Some(inn) = inner {
                    visit(inn, enclosing_decl_ord, is_module_top, root, src, explicit, collector);
                }
                return;
            }
            "class_definition" | "function_definition" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let parent_kind = enclosing_decl_ord
                        .and_then(|ord| collector.declarations.get(ord))
                        .map(|d| d.kind.as_str());
                    let kind = if node.kind() == "class_definition" {
                        "class"
                    } else if parent_kind == Some("class") {
                        "method"
                    } else {
                        "function"
                    };
                    let name = src.node_text(name_node).to_string();
                    let qualified = qualify(collector, enclosing_decl_ord, &name);
                    let exported = is_py_exported(&name, enclosing_decl_ord, explicit);
                    let ord = collector.add_declaration(
                        src,
                        enclosing_decl_ord,
                        name,
                        qualified,
                        kind,
                        node,
                        exported,
                    );
                    let mut cursor = node.walk();
                    for child in node.named_children(&mut cursor) {
                        if child.id() == name_node.id() {
                            continue;
                        }
                        visit(child, Some(ord), false, root, src, explicit, collector);
                    }
                    return;
                }
            }
            "expression_statement" => {
                if is_module_top {
                    if let Some(assign) = node.named_child(0) {
                        if assign.kind() == "assignment" {
                            let left = assign.child_by_field_name("left");
                            let right = assign.child_by_field_name("right");
                            if let Some(l) = left {
                                if l.kind() == "identifier" {
                                    let text = src.node_text(l);
                                    if text != "__all__" {
                                        let kind = if is_python_const_name(text) {
                                            "constant"
                                        } else {
                                            "variable"
                                        };
                                        let exported = is_py_exported(text, None, explicit);
                                        let ord = collector.add_declaration(
                                            src,
                                            None,
                                            text.to_string(),
                                            text.to_string(),
                                            kind,
                                            assign,
                                            exported,
                                        );
                                        if let Some(r) = right {
                                            visit(r, Some(ord), false, root, src, explicit, collector);
                                        }
                                        return;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "call" => {
                if let Some(fn_node) = node.child_by_field_name("function") {
                    if fn_node.kind() == "identifier" {
                        let (line, col) = src.start_line_col(fn_node);
                        collector.add_occurrence(
                            enclosing_decl_ord,
                            src.node_text(fn_node).to_string(),
                            None,
                            "calls",
                            line,
                            col,
                        );
                    } else if fn_node.kind() == "attribute" {
                        let obj = fn_node.child_by_field_name("object");
                        if let Some(attr) = fn_node.child_by_field_name("attribute") {
                            let recv = obj
                                .filter(|o| o.kind() == "identifier")
                                .map(|o| src.node_text(o).to_string());
                            let (line, col) = src.start_line_col(attr);
                            collector.add_occurrence(
                                enclosing_decl_ord,
                                src.node_text(attr).to_string(),
                                recv,
                                "calls",
                                line,
                                col,
                            );
                        }
                    }
                }
            }
            _ => {}
        }

        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            visit(
                child,
                enclosing_decl_ord,
                node.id() == root.id(),
                root,
                src,
                explicit,
                collector,
            );
        }
    }

    visit(
        root,
        None,
        true,
        root,
        src,
        &explicit_all_exports,
        &mut collector,
    );
    collector
}

pub fn extract_go_facts(root: Node, src: &SourceView<'_>) -> FactCollector {
    let mut collector = FactCollector::new();

    fn is_go_exported(name: &str) -> bool {
        name.chars().next().is_some_and(|c| c.is_ascii_uppercase())
    }

    fn extract_receiver_type_name(receiver_list: Option<Node>, src: &SourceView<'_>) -> Option<String> {
        let list = receiver_list?;
        let mut cursor = list.walk();
        for param in list.named_children(&mut cursor) {
            let Some(type_node) = param.child_by_field_name("type") else {
                continue;
            };
            match type_node.kind() {
                "type_identifier" => return Some(src.node_text(type_node).to_string()),
                "pointer_type" => {
                    let mut pcur = type_node.walk();
                    let inner = type_node
                        .named_children(&mut pcur)
                        .find(|c| c.kind() == "type_identifier" || c.kind() == "generic_type");
                    if let Some(inn) = inner {
                        if inn.kind() == "type_identifier" {
                            return Some(src.node_text(inn).to_string());
                        }
                        if inn.kind() == "generic_type" {
                            return inn
                                .child_by_field_name("type")
                                .map(|t| src.node_text(t).to_string());
                        }
                    }
                }
                "generic_type" => {
                    return type_node
                        .child_by_field_name("type")
                        .map(|t| src.node_text(t).to_string());
                }
                _ => {}
            }
        }
        None
    }

    fn visit(
        node: Node,
        enclosing_decl_ord: Option<usize>,
        is_package_top: bool,
        root: Node,
        src: &SourceView<'_>,
        collector: &mut FactCollector,
    ) {
        match node.kind() {
            "import_spec" => {
                if let Some(path_node) = node.child_by_field_name("path") {
                    let specifier = unquote_string_literal(src.node_text(path_node));
                    let raw_alias = node
                        .child_by_field_name("name")
                        .map(|n| src.node_text(n));
                    let default_pkg = specifier.rsplit('/').next().unwrap_or(&specifier);
                    let local_name = match raw_alias {
                        Some("_") => None,
                        Some(".") => Some("*".to_string()),
                        Some(a) => Some(a.to_string()),
                        None => Some(default_pkg.to_string()),
                    };
                    collector.add_import(
                        specifier,
                        Some("*".to_string()),
                        local_name,
                        false,
                        raw_alias != Some("."),
                        false,
                        node.start_position().row + 1,
                    );
                }
                return;
            }
            "function_declaration" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let name = src.node_text(name_node).to_string();
                    let exported = is_go_exported(&name);
                    let ord = collector.add_declaration(
                        src,
                        None,
                        name.clone(),
                        name,
                        "function",
                        node,
                        exported,
                    );
                    let mut cursor = node.walk();
                    for child in node.named_children(&mut cursor) {
                        if child.id() == name_node.id() {
                            continue;
                        }
                        visit(child, Some(ord), false, root, src, collector);
                    }
                    return;
                }
            }
            "method_declaration" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let name = src.node_text(name_node).to_string();
                    let recv_type =
                        extract_receiver_type_name(node.child_by_field_name("receiver"), src);
                    let qualified = match recv_type {
                        Some(r) => format!("{}.{}", r, name),
                        None => name.clone(),
                    };
                    let exported = is_go_exported(&name);
                    let ord = collector.add_declaration(
                        src,
                        None,
                        name,
                        qualified,
                        "method",
                        node,
                        exported,
                    );
                    let mut cursor = node.walk();
                    for child in node.named_children(&mut cursor) {
                        if child.id() == name_node.id() {
                            continue;
                        }
                        visit(child, Some(ord), false, root, src, collector);
                    }
                    return;
                }
            }
            "type_spec" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let type_body = node.child_by_field_name("type");
                    let kind = match type_body.map(|t| t.kind()) {
                        Some("struct_type") => "struct",
                        Some("interface_type") => "interface",
                        _ => "type_alias",
                    };
                    let name = src.node_text(name_node).to_string();
                    let exported = is_go_exported(&name);
                    let ord = collector.add_declaration(
                        src,
                        enclosing_decl_ord,
                        name.clone(),
                        name,
                        kind,
                        node,
                        exported,
                    );
                    if let Some(tb) = type_body {
                        visit(tb, Some(ord), false, root, src, collector);
                    }
                    return;
                }
            }
            "const_spec" | "var_spec" => {
                if is_package_top {
                    let kind = if node.kind() == "const_spec" {
                        "constant"
                    } else {
                        "variable"
                    };
                    let mut last_ord = enclosing_decl_ord;
                    {
                        let mut cursor = node.walk();
                        for n in node.children_by_field_name("name", &mut cursor) {
                            let name = src.node_text(n).to_string();
                            let exported = is_go_exported(&name);
                            last_ord = Some(collector.add_declaration(
                                src,
                                None,
                                name.clone(),
                                name,
                                kind,
                                node,
                                exported,
                            ));
                        }
                    }
                    if let Some(val) = node.child_by_field_name("value") {
                        visit(val, last_ord, false, root, src, collector);
                    }
                    return;
                }
            }
            "call_expression" => {
                if let Some(fn_node) = node.child_by_field_name("function") {
                    if fn_node.kind() == "identifier" {
                        let (line, col) = src.start_line_col(fn_node);
                        collector.add_occurrence(
                            enclosing_decl_ord,
                            src.node_text(fn_node).to_string(),
                            None,
                            "calls",
                            line,
                            col,
                        );
                    } else if fn_node.kind() == "selector_expression" {
                        let operand = fn_node.child_by_field_name("operand");
                        if let Some(field) = fn_node.child_by_field_name("field") {
                            let recv = operand
                                .filter(|o| o.kind() == "identifier")
                                .map(|o| src.node_text(o).to_string());
                            let (line, col) = src.start_line_col(field);
                            collector.add_occurrence(
                                enclosing_decl_ord,
                                src.node_text(field).to_string(),
                                recv,
                                "calls",
                                line,
                                col,
                            );
                        }
                    }
                }
            }
            "qualified_type" => {
                let pkg = node.child_by_field_name("package");
                if let Some(name) = node.child_by_field_name("name") {
                    let (line, col) = src.start_line_col(name);
                    collector.add_occurrence(
                        enclosing_decl_ord,
                        src.node_text(name).to_string(),
                        pkg.map(|p| src.node_text(p).to_string()),
                        "references",
                        line,
                        col,
                    );
                }
                return;
            }
            _ => {}
        }

        let pass_top = node.id() == root.id()
            || matches!(
                node.kind(),
                "const_declaration" | "var_declaration" | "type_declaration"
            );
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            visit(
                child,
                enclosing_decl_ord,
                is_package_top && pass_top,
                root,
                src,
                collector,
            );
        }
    }

    visit(root, None, true, root, src, &mut collector);
    collector
}

pub fn extract_rust_facts(root: Node, src: &SourceView<'_>) -> FactCollector {
    let mut collector = FactCollector::new();

    fn has_pub_visibility(node: Node) -> bool {
        let mut cursor = node.walk();
        let found = node
            .named_children(&mut cursor)
            .any(|c| c.kind() == "visibility_modifier");
        found
    }

    fn qualify(collector: &FactCollector, parent_ord: Option<usize>, name: &str) -> String {
        if let Some(p) = parent_ord {
            if let Some(parent) = collector.declarations.get(p) {
                return format!("{}::{}", parent.qualified_name, name);
            }
        }
        name.to_string()
    }

    fn expand_use_tree(
        tree: Node,
        prefix: &str,
        is_reexport: bool,
        line: usize,
        src: &SourceView<'_>,
        collector: &mut FactCollector,
    ) {
        match tree.kind() {
            "identifier" | "crate" | "self" | "super" => {
                let text = src.node_text(tree);
                let full = if prefix.is_empty() {
                    text.to_string()
                } else {
                    format!("{}::{}", prefix, text)
                };
                let segments: Vec<&str> = full.split("::").collect();
                let item = segments.last().copied().unwrap_or("");
                let mod_path = if segments.len() > 1 {
                    segments[..segments.len() - 1].join("::")
                } else {
                    full.clone()
                };
                let local = if item == "self" {
                    segments
                        .len()
                        .checked_sub(2)
                        .and_then(|i| segments.get(i))
                        .copied()
                        .unwrap_or("self")
                } else {
                    item
                };
                collector.add_import(
                    mod_path,
                    Some(item.to_string()),
                    Some(local.to_string()),
                    is_reexport,
                    false,
                    false,
                    line,
                );
            }
            "scoped_identifier" => {
                let path_node = tree.child_by_field_name("path");
                let name_node = tree.child_by_field_name("name");
                let base_path = match path_node {
                    Some(pn) => {
                        let pt = src.node_text(pn);
                        if prefix.is_empty() {
                            pt.to_string()
                        } else {
                            format!("{}::{}", prefix, pt)
                        }
                    }
                    None => prefix.to_string(),
                };
                let item = name_node
                    .map(|n| src.node_text(n))
                    .unwrap_or_else(|| src.node_text(tree));
                let local = if item == "self" {
                    base_path
                        .rsplit("::")
                        .next()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("self")
                } else {
                    item
                };
                let spec = if base_path.is_empty() {
                    item.to_string()
                } else {
                    base_path.clone()
                };
                collector.add_import(
                    spec,
                    Some(item.to_string()),
                    Some(local.to_string()),
                    is_reexport,
                    false,
                    false,
                    line,
                );
            }
            "use_as_clause" => {
                let Some(path_node) = tree.child_by_field_name("path") else {
                    return;
                };
                let alias_node = tree.child_by_field_name("alias");
                let pt = src.node_text(path_node);
                let full = if prefix.is_empty() {
                    pt.to_string()
                } else {
                    format!("{}::{}", prefix, pt)
                };
                let parts: Vec<&str> = full.split("::").collect();
                let item = parts.last().copied().unwrap_or("");
                let mod_path = if parts.len() > 1 {
                    parts[..parts.len() - 1].join("::")
                } else {
                    full.clone()
                };
                let local = alias_node
                    .map(|a| src.node_text(a))
                    .unwrap_or(item);
                collector.add_import(
                    mod_path,
                    Some(item.to_string()),
                    Some(local.to_string()),
                    is_reexport,
                    false,
                    false,
                    line,
                );
            }
            "use_wildcard" => {
                let mod_path = match tree.named_child(0) {
                    Some(mn) => {
                        let mt = src.node_text(mn);
                        if prefix.is_empty() {
                            mt.to_string()
                        } else {
                            format!("{}::{}", prefix, mt)
                        }
                    }
                    None => prefix.to_string(),
                };
                let spec = if mod_path.is_empty() {
                    "*".to_string()
                } else {
                    mod_path
                };
                collector.add_import(
                    spec,
                    Some("*".to_string()),
                    None,
                    is_reexport,
                    false,
                    false,
                    line,
                );
            }
            "scoped_use_list" => {
                let path_node = tree.child_by_field_name("path");
                let list_node = tree.child_by_field_name("list");
                let next_prefix = match path_node {
                    Some(pn) => {
                        let pt = src.node_text(pn);
                        if prefix.is_empty() {
                            pt.to_string()
                        } else {
                            format!("{}::{}", prefix, pt)
                        }
                    }
                    None => prefix.to_string(),
                };
                if let Some(ln) = list_node {
                    let mut cursor = ln.walk();
                    for item in ln.named_children(&mut cursor) {
                        expand_use_tree(item, &next_prefix, is_reexport, line, src, collector);
                    }
                }
            }
            "use_list" => {
                let mut cursor = tree.walk();
                for item in tree.named_children(&mut cursor) {
                    expand_use_tree(item, prefix, is_reexport, line, src, collector);
                }
            }
            _ => {}
        }
    }

    fn clean_impl_type_name(type_node: Node, src: &SourceView<'_>) -> String {
        if type_node.kind() == "generic_type" {
            if let Some(t) = type_node.child_by_field_name("type") {
                return src.node_text(t).to_string();
            }
        }
        src.node_text(type_node).to_string()
    }

    fn visit(
        node: Node,
        enclosing_decl_ord: Option<usize>,
        src: &SourceView<'_>,
        collector: &mut FactCollector,
    ) {
        match node.kind() {
            "use_declaration" => {
                if let Some(arg) = node.child_by_field_name("argument") {
                    expand_use_tree(
                        arg,
                        "",
                        has_pub_visibility(node),
                        node.start_position().row + 1,
                        src,
                        collector,
                    );
                }
                return;
            }
            "mod_item" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let body_node = node.child_by_field_name("body");
                    let is_pub = has_pub_visibility(node);
                    let name = src.node_text(name_node).to_string();
                    let qualified = qualify(collector, enclosing_decl_ord, &name);
                    let ord = collector.add_declaration(
                        src,
                        enclosing_decl_ord,
                        name.clone(),
                        qualified,
                        "module",
                        node,
                        is_pub,
                    );
                    if let Some(body) = body_node {
                        visit(body, Some(ord), src, collector);
                    } else {
                        collector.add_import(
                            format!("mod::{}", name),
                            Some("*".to_string()),
                            Some(name),
                            is_pub,
                            true,
                            false,
                            node.start_position().row + 1,
                        );
                    }
                    return;
                }
            }
            "function_item"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "type_item"
            | "const_item"
            | "static_item" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let parent_kind = enclosing_decl_ord
                        .and_then(|ord| collector.declarations.get(ord))
                        .map(|d| d.kind.as_str());
                    let kind = match node.kind() {
                        "function_item" => {
                            if matches!(parent_kind, Some("impl" | "trait")) {
                                "method"
                            } else {
                                "function"
                            }
                        }
                        "struct_item" => "struct",
                        "enum_item" => "enum",
                        "trait_item" => "trait",
                        "type_item" => "type_alias",
                        _ => "constant",
                    };
                    let is_trait_method =
                        parent_kind == Some("trait") && node.kind() == "function_item";
                    let name = src.node_text(name_node).to_string();
                    let qualified = qualify(collector, enclosing_decl_ord, &name);
                    let ord = collector.add_declaration(
                        src,
                        enclosing_decl_ord,
                        name,
                        qualified,
                        kind,
                        node,
                        has_pub_visibility(node) || is_trait_method,
                    );
                    let mut cursor = node.walk();
                    for child in node.named_children(&mut cursor) {
                        if child.id() == name_node.id() {
                            continue;
                        }
                        visit(child, Some(ord), src, collector);
                    }
                    return;
                }
            }
            "impl_item" => {
                if let Some(type_node) = node.child_by_field_name("type") {
                    let body_node = node.child_by_field_name("body");
                    let impl_name = clean_impl_type_name(type_node, src);
                    let qualified = qualify(collector, enclosing_decl_ord, &impl_name);
                    let ord = collector.add_declaration(
                        src,
                        enclosing_decl_ord,
                        impl_name,
                        qualified,
                        "impl",
                        node,
                        false,
                    );
                    if let Some(body) = body_node {
                        visit(body, Some(ord), src, collector);
                    }
                    return;
                }
            }
            "call_expression" => {
                if let Some(fn_node) = node.child_by_field_name("function") {
                    match fn_node.kind() {
                        "identifier" => {
                            let (line, col) = src.start_line_col(fn_node);
                            collector.add_occurrence(
                                enclosing_decl_ord,
                                src.node_text(fn_node).to_string(),
                                None,
                                "calls",
                                line,
                                col,
                            );
                        }
                        "scoped_identifier" => {
                            let path_node = fn_node.child_by_field_name("path");
                            if let Some(name_node) = fn_node.child_by_field_name("name") {
                                let (line, col) = src.start_line_col(name_node);
                                collector.add_occurrence(
                                    enclosing_decl_ord,
                                    src.node_text(name_node).to_string(),
                                    path_node.map(|p| src.node_text(p).to_string()),
                                    "calls",
                                    line,
                                    col,
                                );
                            }
                        }
                        "field_expression" => {
                            let val_node = fn_node.child_by_field_name("value");
                            if let Some(field_node) = fn_node.child_by_field_name("field") {
                                let recv = val_node
                                    .filter(|v| v.kind() == "identifier")
                                    .map(|v| src.node_text(v).to_string());
                                let (line, col) = src.start_line_col(field_node);
                                collector.add_occurrence(
                                    enclosing_decl_ord,
                                    src.node_text(field_node).to_string(),
                                    recv,
                                    "calls",
                                    line,
                                    col,
                                );
                            }
                        }
                        _ => {}
                    }
                }
            }
            "scoped_type_identifier" => {
                let path_node = node.child_by_field_name("path");
                if let Some(name_node) = node.child_by_field_name("name") {
                    let (line, col) = src.start_line_col(name_node);
                    collector.add_occurrence(
                        enclosing_decl_ord,
                        src.node_text(name_node).to_string(),
                        path_node.map(|p| src.node_text(p).to_string()),
                        "references",
                        line,
                        col,
                    );
                }
                return;
            }
            _ => {}
        }

        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            visit(child, enclosing_decl_ord, src, collector);
        }
    }

    visit(root, None, src, &mut collector);
    collector
}
