use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

use crate::types::{unquote_string_literal, FactCollector, SourceView};

fn is_ts_declaration_node_type(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "generator_function_declaration"
            | "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
            | "internal_module"
            | "module"
    )
}

fn is_function_value_node_type(kind: &str) -> bool {
    matches!(
        kind,
        "arrow_function" | "function_expression" | "function" | "generator_function"
    )
}

fn is_structural_utility_type(name: &str) -> bool {
    matches!(
        name,
        "Readonly" | "Partial" | "Required" | "Pick" | "Omit" | "NonNullable"
    )
}

fn is_nullish_type_name(name: &str) -> bool {
    matches!(name, "null" | "undefined" | "void" | "never")
}

fn is_non_reference_identifier_parent(kind: &str) -> bool {
    matches!(
        kind,
        "formal_parameters"
            | "required_parameter"
            | "optional_parameter"
            | "rest_pattern"
            | "object_pattern"
            | "array_pattern"
            | "import_specifier"
            | "import_clause"
            | "namespace_import"
            | "export_specifier"
            | "labeled_statement"
            | "break_statement"
            | "continue_statement"
            | "meta_property"
            | "shorthand_property_identifier_pattern"
    )
}

fn starts_with_keyword_type(text: &str, keyword: &str) -> bool {
    let s = text.trim_start();
    let Some(rest) = s.strip_prefix(keyword) else {
        return false;
    };
    let rest_trimmed = rest.trim_start();
    if rest_trimmed.len() == rest.len() {
        return false;
    }
    let Some(after_type) = rest_trimmed.strip_prefix("type") else {
        return false;
    };
    match after_type.chars().next() {
        None => true,
        Some(c) => !(c.is_ascii_alphanumeric() || c == '_'),
    }
}

fn starts_with_type_prefix(text: &str) -> bool {
    let s = text.trim_start();
    let Some(rest) = s.strip_prefix("type") else {
        return false;
    };
    rest.chars().next().is_some_and(|c| c.is_whitespace())
}

#[derive(Clone)]
struct ScopeFrame {
    bindings: HashMap<String, Vec<String>>,
    this_fields: Option<HashMap<String, Vec<String>>>,
}

struct ScopeStack {
    frames: Vec<ScopeFrame>,
}

impl ScopeStack {
    fn new() -> Self {
        Self {
            frames: vec![ScopeFrame {
                bindings: HashMap::new(),
                this_fields: None,
            }],
        }
    }

    fn push_inherit_this(&mut self) {
        let this_fields = self.frames.last().and_then(|f| f.this_fields.clone());
        self.frames.push(ScopeFrame {
            bindings: HashMap::new(),
            this_fields,
        });
    }

    fn push_with_this(&mut self, this_fields: Option<HashMap<String, Vec<String>>>) {
        self.frames.push(ScopeFrame {
            bindings: HashMap::new(),
            this_fields,
        });
    }

    fn pop(&mut self) {
        self.frames.pop();
    }

    fn set_binding(&mut self, name: String, types: Vec<String>) {
        if let Some(frame) = self.frames.last_mut() {
            frame.bindings.insert(name, types);
        }
    }

    fn lookup(&self, name: &str) -> Option<&[String]> {
        for frame in self.frames.iter().rev() {
            if let Some(types) = frame.bindings.get(name) {
                return Some(types.as_slice());
            }
        }
        None
    }

    fn this_field_types(&self, field: &str) -> Option<&[String]> {
        self.frames
            .last()
            .and_then(|f| f.this_fields.as_ref())
            .and_then(|m| m.get(field))
            .map(|v| v.as_slice())
    }
}

fn unwrap_expression_node<'a>(mut node: Option<Node<'a>>) -> Option<Node<'a>> {
    while let Some(cur) = node {
        if cur.kind() == "parenthesized_expression" || cur.kind() == "non_null_expression" {
            node = cur.named_child(0);
        } else {
            break;
        }
    }
    node
}

fn extract_receiver_type_names(type_node: Option<Node>, src: &SourceView<'_>) -> Vec<String> {
    let Some(node) = type_node else {
        return Vec::new();
    };
    match node.kind() {
        "type_annotation" | "parenthesized_type" | "readonly_type" => {
            extract_receiver_type_names(node.named_child(0), src)
        }
        "type_identifier" => vec![src.node_text(node).to_string()],
        "generic_type" => {
            let Some(name_node) = node.child_by_field_name("name") else {
                return Vec::new();
            };
            if name_node.kind() != "type_identifier" {
                return Vec::new();
            }
            let name = src.node_text(name_node);
            if is_structural_utility_type(name) {
                let first_arg = node
                    .child_by_field_name("type_arguments")
                    .and_then(|ta| ta.named_child(0));
                return extract_receiver_type_names(first_arg, src);
            }
            vec![name.to_string()]
        }
        "intersection_type" => {
            let mut out = Vec::new();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                for name in extract_receiver_type_names(Some(child), src) {
                    if !out.contains(&name) {
                        out.push(name);
                    }
                }
            }
            out
        }
        "union_type" => {
            let mut out = Vec::new();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                if (child.kind() == "predefined_type" || child.kind() == "literal_type")
                    && is_nullish_type_name(src.node_text(child).trim())
                {
                    continue;
                }
                for name in extract_receiver_type_names(Some(child), src) {
                    if !out.contains(&name) {
                        out.push(name);
                    }
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

fn expand_type_aliases(
    names: &[String],
    alias_map: &HashMap<String, Vec<String>>,
    max_depth: usize,
) -> Vec<String> {
    let mut out = Vec::new();
    fn visit(
        name: &str,
        depth: usize,
        visited: &HashSet<String>,
        alias_map: &HashMap<String, Vec<String>>,
        max_depth: usize,
        out: &mut Vec<String>,
    ) {
        if let Some(targets) = alias_map.get(name) {
            if !targets.is_empty() && depth < max_depth && !visited.contains(name) {
                let mut next_visited = visited.clone();
                next_visited.insert(name.to_string());
                for target in targets {
                    visit(target, depth + 1, &next_visited, alias_map, max_depth, out);
                }
                return;
            }
        }
        if !out.iter().any(|existing| existing == name) {
            out.push(name.to_string());
        }
    }
    let empty = HashSet::new();
    for name in names {
        visit(name, 0, &empty, alias_map, max_depth, &mut out);
    }
    out
}

fn collect_type_alias_targets(root: Node, src: &SourceView<'_>) -> HashMap<String, Vec<String>> {
    let mut alias_map = HashMap::new();
    fn walk(node: Node, src: &SourceView<'_>, alias_map: &mut HashMap<String, Vec<String>>) {
        if node.kind() == "type_alias_declaration" {
            if let (Some(name_node), Some(value_node)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("value"),
            ) {
                let targets = extract_receiver_type_names(Some(value_node), src);
                if !targets.is_empty() {
                    alias_map.insert(src.node_text(name_node).to_string(), targets);
                }
            }
            return;
        }
        let parent_kind = node.parent().map(|p| p.kind());
        if matches!(
            node.kind(),
            "program" | "export_statement" | "internal_module" | "module"
        ) || (node.kind() == "statement_block"
            && matches!(parent_kind, Some("internal_module" | "module")))
        {
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                walk(child, src, alias_map);
            }
        }
    }
    walk(root, src, &mut alias_map);
    alias_map
}

fn collect_pattern_identifiers(pattern: Option<Node>, src: &SourceView<'_>, out: &mut HashSet<String>) {
    let Some(p) = pattern else {
        return;
    };
    match p.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => {
            out.insert(src.node_text(p).to_string());
        }
        "required_parameter" | "optional_parameter" => {
            let inner = p.child_by_field_name("pattern").or_else(|| p.named_child(0));
            collect_pattern_identifiers(inner, src, out);
        }
        "assignment_pattern" => {
            collect_pattern_identifiers(p.child_by_field_name("left"), src, out);
        }
        "pair_pattern" => {
            collect_pattern_identifiers(p.child_by_field_name("value"), src, out);
        }
        "rest_pattern" | "array_pattern" | "object_pattern" => {
            let mut cursor = p.walk();
            for child in p.named_children(&mut cursor) {
                collect_pattern_identifiers(Some(child), src, out);
            }
        }
        _ => {}
    }
}

fn same_node(left: Option<Node>, right: Node) -> bool {
    left.is_some_and(|l| l.id() == right.id())
}

fn is_local_binding_in_enclosing_scope(node: Node, name: &str, src: &SourceView<'_>) -> bool {
    let mut cur = node.parent();
    while let Some(c) = cur {
        if c.kind() == "program" {
            break;
        }
        match c.kind() {
            "function_declaration"
            | "generator_function_declaration"
            | "method_definition"
            | "arrow_function"
            | "function_expression"
            | "function"
            | "generator_function" => {
                let mut bound = HashSet::new();
                if let Some(single) = c.child_by_field_name("parameter") {
                    collect_pattern_identifiers(Some(single), src, &mut bound);
                }
                if let Some(params) = c.child_by_field_name("parameters") {
                    let mut cursor = params.walk();
                    for p in params.named_children(&mut cursor) {
                        collect_pattern_identifiers(Some(p), src, &mut bound);
                    }
                }
                if bound.contains(name) {
                    return true;
                }
            }
            "catch_clause" => {
                let mut bound = HashSet::new();
                collect_pattern_identifiers(c.child_by_field_name("parameter"), src, &mut bound);
                if bound.contains(name) {
                    return true;
                }
            }
            "statement_block"
                if !matches!(
                    c.parent().map(|p| p.kind()),
                    Some("internal_module" | "module")
                ) =>
            {
                let mut bound = HashSet::new();
                let mut cursor = c.walk();
                for stmt in c.named_children(&mut cursor) {
                    if stmt.kind() == "lexical_declaration" || stmt.kind() == "variable_declaration"
                    {
                        let mut dcur = stmt.walk();
                        for decl in stmt.named_children(&mut dcur) {
                            if decl.kind() == "variable_declarator" {
                                collect_pattern_identifiers(
                                    decl.child_by_field_name("name"),
                                    src,
                                    &mut bound,
                                );
                            }
                        }
                    }
                }
                if bound.contains(name) {
                    return true;
                }
            }
            _ => {}
        }
        cur = c.parent();
    }
    false
}

fn is_value_reference_identifier(node: Node) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    let pk = parent.kind();
    if is_non_reference_identifier_parent(pk) {
        return false;
    }
    if pk == "call_expression" && same_node(parent.child_by_field_name("function"), node) {
        return false;
    }
    if pk == "new_expression" && same_node(parent.child_by_field_name("constructor"), node) {
        return false;
    }
    if pk == "member_expression" && same_node(parent.child_by_field_name("object"), node) {
        return false;
    }
    if pk == "variable_declarator" && same_node(parent.child_by_field_name("name"), node) {
        return false;
    }
    if pk == "assignment_pattern" && same_node(parent.child_by_field_name("left"), node) {
        return false;
    }
    if pk == "pair_pattern" && same_node(parent.child_by_field_name("value"), node) {
        return false;
    }
    if pk == "catch_clause" && same_node(parent.child_by_field_name("parameter"), node) {
        return false;
    }
    if pk == "arrow_function" && same_node(parent.child_by_field_name("parameter"), node) {
        return false;
    }
    if (pk == "for_in_statement" || pk == "for_of_statement")
        && same_node(parent.child_by_field_name("left"), node)
    {
        return false;
    }
    if matches!(
        pk,
        "function_expression" | "function" | "generator_function" | "class"
    ) && same_node(parent.child_by_field_name("name"), node)
    {
        return false;
    }
    true
}

struct DeferredLocalExport {
    name: String,
    exported_as: String,
    type_only: bool,
}

struct TsJsExtractor<'a> {
    src: &'a SourceView<'a>,
    collector: FactCollector,
    deferred_local_exports: Vec<DeferredLocalExport>,
    decl_name_spans: HashSet<(usize, usize, usize, usize)>,
    type_alias_targets: HashMap<String, Vec<String>>,
    scopes: ScopeStack,
}

impl<'a> TsJsExtractor<'a> {
    fn span_key(n: Node) -> (usize, usize, usize, usize) {
        let s = n.start_position();
        let e = n.end_position();
        (s.row, s.column, e.row, e.column)
    }

    fn qualify(&self, parent_ord: Option<usize>, name: &str) -> String {
        if let Some(p) = parent_ord {
            if let Some(parent) = self.collector.declarations.get(p) {
                return format!("{}.{}", parent.qualified_name, name);
            }
        }
        name.to_string()
    }

    fn bind_function_parameters(&mut self, fn_node: Node) {
        if let Some(single_param) = fn_node.child_by_field_name("parameter") {
            let mut bound = HashSet::new();
            collect_pattern_identifiers(Some(single_param), self.src, &mut bound);
            for name in bound {
                self.scopes.set_binding(name, Vec::new());
            }
        }
        let Some(params) = fn_node.child_by_field_name("parameters") else {
            return;
        };
        let mut cursor = params.walk();
        for param in params.named_children(&mut cursor) {
            if param.kind() == "required_parameter" || param.kind() == "optional_parameter" {
                let pattern = param
                    .child_by_field_name("pattern")
                    .or_else(|| param.named_child(0));
                if let Some(p) = pattern {
                    if p.kind() == "identifier" {
                        let types = param
                            .child_by_field_name("type")
                            .map(|t| {
                                let raw = extract_receiver_type_names(Some(t), self.src);
                                expand_type_aliases(&raw, &self.type_alias_targets, 8)
                            })
                            .unwrap_or_default();
                        self.scopes
                            .set_binding(self.src.node_text(p).to_string(), types);
                        continue;
                    }
                }
                let mut bound = HashSet::new();
                collect_pattern_identifiers(pattern, self.src, &mut bound);
                for name in bound {
                    self.scopes.set_binding(name, Vec::new());
                }
            } else {
                let mut bound = HashSet::new();
                collect_pattern_identifiers(Some(param), self.src, &mut bound);
                for name in bound {
                    self.scopes.set_binding(name, Vec::new());
                }
            }
        }
    }

    fn infer_value_receiver_types(&self, value_node: Option<Node>) -> Vec<String> {
        let Some(unwrapped) = unwrap_expression_node(value_node) else {
            return Vec::new();
        };
        match unwrapped.kind() {
            "new_expression" => {
                if let Some(ctor) = unwrapped.child_by_field_name("constructor") {
                    if ctor.kind() == "identifier" {
                        let names = vec![self.src.node_text(ctor).to_string()];
                        return expand_type_aliases(&names, &self.type_alias_targets, 8);
                    }
                }
                Vec::new()
            }
            "as_expression" | "satisfies_expression" => {
                let type_node = unwrapped
                    .child_by_field_name("type")
                    .or_else(|| unwrapped.named_child(1));
                let raw = extract_receiver_type_names(type_node, self.src);
                expand_type_aliases(&raw, &self.type_alias_targets, 8)
            }
            "identifier" => self
                .scopes
                .lookup(self.src.node_text(unwrapped))
                .map(|s| s.to_vec())
                .unwrap_or_default(),
            "object" => {
                let mut out = Vec::new();
                let mut cursor = unwrapped.walk();
                for child in unwrapped.named_children(&mut cursor) {
                    if child.kind() != "spread_element" {
                        continue;
                    }
                    let expr = unwrap_expression_node(child.named_child(0));
                    if let Some(e) = expr {
                        if e.kind() == "identifier" {
                            if let Some(types) = self.scopes.lookup(self.src.node_text(e)) {
                                for tn in types {
                                    if !out.contains(tn) {
                                        out.push(tn.clone());
                                    }
                                }
                            }
                        }
                    }
                }
                out
            }
            _ => Vec::new(),
        }
    }

    fn declared_receiver_types(&self, node: Node) -> Vec<String> {
        if let Some(annotation) = node.child_by_field_name("type") {
            let raw = extract_receiver_type_names(Some(annotation), self.src);
            expand_type_aliases(&raw, &self.type_alias_targets, 8)
        } else {
            self.infer_value_receiver_types(node.child_by_field_name("value"))
        }
    }

    fn member_call_receivers(&self, obj: Option<Node>) -> Vec<Option<String>> {
        if let Some(o) = obj {
            if o.kind() == "member_expression"
                && o.child_by_field_name("object")
                    .is_some_and(|inner| inner.kind() == "this")
            {
                let Some(prop) = o.child_by_field_name("property") else {
                    return Vec::new();
                };
                let field = self.src.node_text(prop);
                if field.is_empty() {
                    return Vec::new();
                }
                if let Some(types) = self.scopes.this_field_types(field) {
                    if types.len() == 1 {
                        return vec![Some(types[0].clone())];
                    }
                }
                return vec![Some(format!("this.{}", field))];
            }
            if o.kind() == "identifier" {
                let text = self.src.node_text(o);
                if let Some(types) = self.scopes.lookup(text) {
                    if !types.is_empty() {
                        return types.iter().cloned().map(Some).collect();
                    }
                    if self
                        .collector
                        .imports
                        .iter()
                        .any(|imp| !imp.is_reexport && imp.local_name.as_deref() == Some(text))
                    {
                        return Vec::new();
                    }
                }
                return vec![Some(text.to_string())];
            }
            if o.kind() == "this" || o.kind() == "super" {
                return vec![Some(self.src.node_text(o).to_string())];
            }
        }
        vec![None]
    }

    fn extract_import_statement(&mut self, stmt: Node) {
        let Some(source_node) = stmt.child_by_field_name("source") else {
            return;
        };
        let specifier = unquote_string_literal(self.src.node_text(source_node));
        let line = stmt.start_position().row + 1;
        let is_stmt_type_only = starts_with_keyword_type(self.src.node_text(stmt), "import");

        let mut import_clause = None;
        let mut cursor = stmt.walk();
        for ch in stmt.named_children(&mut cursor) {
            if ch.kind() == "import_clause" {
                import_clause = Some(ch);
                break;
            }
        }

        let Some(clause) = import_clause else {
            self.collector.add_import(
                specifier,
                None,
                None,
                false,
                false,
                is_stmt_type_only,
                line,
            );
            return;
        };

        let mut ccursor = clause.walk();
        for clause_child in clause.named_children(&mut ccursor) {
            match clause_child.kind() {
                "identifier" => {
                    self.collector.add_import(
                        specifier.clone(),
                        Some("default".to_string()),
                        Some(self.src.node_text(clause_child).to_string()),
                        false,
                        false,
                        is_stmt_type_only,
                        line,
                    );
                }
                "namespace_import" => {
                    let mut ncur = clause_child.walk();
                    let alias = clause_child
                        .named_children(&mut ncur)
                        .find(|c| c.kind() == "identifier")
                        .map(|c| self.src.node_text(c).to_string());
                    self.collector.add_import(
                        specifier.clone(),
                        Some("*".to_string()),
                        alias,
                        false,
                        true,
                        is_stmt_type_only,
                        line,
                    );
                }
                "named_imports" => {
                    let mut scur = clause_child.walk();
                    for spec in clause_child.named_children(&mut scur) {
                        if spec.kind() != "import_specifier" {
                            continue;
                        }
                        let Some(name_node) = spec.child_by_field_name("name") else {
                            continue;
                        };
                        let alias_node = spec.child_by_field_name("alias");
                        let is_spec_type =
                            is_stmt_type_only || starts_with_type_prefix(self.src.node_text(spec));
                        let local = alias_node.unwrap_or(name_node);
                        self.collector.add_import(
                            specifier.clone(),
                            Some(self.src.node_text(name_node).to_string()),
                            Some(self.src.node_text(local).to_string()),
                            false,
                            false,
                            is_spec_type,
                            line,
                        );
                    }
                }
                _ => {}
            }
        }
    }

    fn extract_export_statement(&mut self, stmt: Node, parent_decl_ord: Option<usize>, root: Node) {
        let source_node = stmt.child_by_field_name("source");
        let line = stmt.start_position().row + 1;
        let is_stmt_type_only = starts_with_keyword_type(self.src.node_text(stmt), "export");

        if let Some(src_node) = source_node {
            let specifier = unquote_string_literal(self.src.node_text(src_node));
            let mut export_clause = None;
            let mut ns_export = None;
            let mut cursor = stmt.walk();
            for ch in stmt.named_children(&mut cursor) {
                if ch.kind() == "export_clause" && export_clause.is_none() {
                    export_clause = Some(ch);
                } else if ch.kind() == "namespace_export" && ns_export.is_none() {
                    ns_export = Some(ch);
                }
            }
            if let Some(ns) = ns_export {
                let mut ncur = ns.walk();
                let alias = ns
                    .named_children(&mut ncur)
                    .find(|c| c.kind() == "identifier" || c.kind() == "property_identifier")
                    .map(|c| self.src.node_text(c).to_string());
                self.collector.add_import(
                    specifier,
                    Some("*".to_string()),
                    alias,
                    true,
                    true,
                    is_stmt_type_only,
                    line,
                );
            } else if let Some(clause) = export_clause {
                let mut scur = clause.walk();
                for spec in clause.named_children(&mut scur) {
                    if spec.kind() != "export_specifier" {
                        continue;
                    }
                    let Some(name_node) = spec.child_by_field_name("name") else {
                        continue;
                    };
                    let alias_node = spec.child_by_field_name("alias");
                    let is_spec_type =
                        is_stmt_type_only || starts_with_type_prefix(self.src.node_text(spec));
                    let local = alias_node.unwrap_or(name_node);
                    self.collector.add_import(
                        specifier.clone(),
                        Some(self.src.node_text(name_node).to_string()),
                        Some(self.src.node_text(local).to_string()),
                        true,
                        false,
                        is_spec_type,
                        line,
                    );
                }
            } else {
                self.collector.add_import(
                    specifier,
                    Some("*".to_string()),
                    None,
                    true,
                    false,
                    is_stmt_type_only,
                    line,
                );
            }
            return;
        }

        let mut export_clause = None;
        let mut cursor = stmt.walk();
        for ch in stmt.named_children(&mut cursor) {
            if ch.kind() == "export_clause" {
                export_clause = Some(ch);
                break;
            }
        }
        if let Some(clause) = export_clause {
            let mut scur = clause.walk();
            for spec in clause.named_children(&mut scur) {
                if spec.kind() != "export_specifier" {
                    continue;
                }
                if let Some(name_node) = spec.child_by_field_name("name") {
                    let name = self.src.node_text(name_node).to_string();
                    let exported_as = spec
                        .child_by_field_name("alias")
                        .map(|a| self.src.node_text(a).to_string())
                        .unwrap_or_else(|| name.clone());
                    let type_only =
                        is_stmt_type_only || starts_with_type_prefix(self.src.node_text(spec));
                    self.deferred_local_exports.push(DeferredLocalExport {
                        name,
                        exported_as,
                        type_only,
                    });
                }
            }
            return;
        }

        if let Some(decl) = stmt
            .child_by_field_name("declaration")
            .or_else(|| stmt.child_by_field_name("value"))
        {
            self.visit_node(decl, parent_decl_ord, true, true, root);
        }
    }

    fn visit_variable_declarations(
        &mut self,
        node: Node,
        parent_decl_ord: Option<usize>,
        is_exported: bool,
        only_functions: bool,
        root: Node,
    ) {
        let is_const = self.src.node_text(node).trim_start().starts_with("const ");
        let mut declarators = Vec::new();
        {
            let mut cursor = node.walk();
            for ch in node.named_children(&mut cursor) {
                if ch.kind() == "variable_declarator" {
                    declarators.push(ch);
                }
            }
        }
        let decl_count = declarators.len();
        for declarator in declarators {
            let name_node = declarator.child_by_field_name("name");
            let type_annotation = declarator.child_by_field_name("type");
            let value_node = declarator.child_by_field_name("value");

            let is_ident = name_node.is_some_and(|n| n.kind() == "identifier");
            if !is_ident {
                if let Some(nn) = name_node {
                    let mut bound = HashSet::new();
                    collect_pattern_identifiers(Some(nn), self.src, &mut bound);
                    for bound_name in bound {
                        self.scopes.set_binding(bound_name, Vec::new());
                    }
                }
                let mut children = Vec::new();
                {
                    let mut cursor = declarator.walk();
                    children.extend(declarator.named_children(&mut cursor));
                }
                for child in children {
                    self.visit_node(child, parent_decl_ord, false, false, root);
                }
                continue;
            }

            let name_node = name_node.unwrap();
            let name_text = self.src.node_text(name_node).to_string();
            let recv_types = self.declared_receiver_types(declarator);
            self.scopes.set_binding(name_text.clone(), recv_types);

            let is_func_value = value_node.is_some_and(|v| is_function_value_node_type(v.kind()));
            if only_functions && !is_func_value {
                let mut children = Vec::new();
                {
                    let mut cursor = declarator.walk();
                    children.extend(declarator.named_children(&mut cursor));
                }
                for child in children {
                    if same_node(Some(name_node), child) {
                        continue;
                    }
                    self.visit_node(child, parent_decl_ord, false, false, root);
                }
                continue;
            }

            self.decl_name_spans.insert(Self::span_key(name_node));
            let kind = if is_func_value {
                "function"
            } else if is_const {
                "constant"
            } else {
                "variable"
            };
            let span_target = if decl_count == 1 { node } else { declarator };
            let qualified = self.qualify(parent_decl_ord, &name_text);
            let ord = self.collector.add_declaration(
                self.src,
                parent_decl_ord,
                name_text,
                qualified,
                kind,
                span_target,
                if only_functions { false } else { is_exported },
            );
            if let Some(ta) = type_annotation {
                self.visit_node(ta, Some(ord), false, false, root);
            }
            if let Some(val) = value_node {
                self.visit_node(val, Some(ord), false, false, root);
            }
        }
    }

    fn visit_node(
        &mut self,
        node: Node,
        enclosing_decl_ord: Option<usize>,
        is_exported: bool,
        allow_var_decl: bool,
        root: Node,
    ) {
        match node.kind() {
            "import_statement" => {
                self.extract_import_statement(node);
                return;
            }
            "export_statement" => {
                self.extract_export_statement(node, enclosing_decl_ord, root);
                return;
            }
            "lexical_declaration" | "variable_declaration" => {
                self.visit_variable_declarations(
                    node,
                    enclosing_decl_ord,
                    is_exported,
                    !allow_var_decl,
                    root,
                );
                return;
            }
            "function_declaration"
            | "generator_function_declaration"
            | "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
            | "internal_module"
            | "module" => {
                let name_node = node.child_by_field_name("name");
                let name = name_node
                    .map(|n| self.src.node_text(n).to_string())
                    .unwrap_or_else(|| {
                        if is_exported {
                            "default".to_string()
                        } else {
                            String::new()
                        }
                    });
                if let Some(nn) = name_node {
                    self.decl_name_spans.insert(Self::span_key(nn));
                }
                if !name.is_empty() {
                    let kind = match node.kind() {
                        "function_declaration" | "generator_function_declaration" => "function",
                        "class_declaration" | "abstract_class_declaration" => "class",
                        "interface_declaration" => "interface",
                        "type_alias_declaration" => "type_alias",
                        "enum_declaration" => "enum",
                        _ => "namespace",
                    };
                    let qualified = self.qualify(enclosing_decl_ord, &name);
                    let ord = self.collector.add_declaration(
                        self.src,
                        enclosing_decl_ord,
                        name,
                        qualified,
                        kind,
                        node,
                        is_exported,
                    );
                    let child_allows_vars = kind == "namespace";
                    let pushed_fn_scope = kind == "function";
                    if pushed_fn_scope {
                        self.scopes.push_with_this(None);
                        self.bind_function_parameters(node);
                    }
                    let mut children = Vec::new();
                    {
                        let mut cursor = node.walk();
                        children.extend(node.named_children(&mut cursor));
                    }
                    for child in children {
                        self.visit_node(child, Some(ord), false, child_allows_vars, root);
                    }
                    if pushed_fn_scope {
                        self.scopes.pop();
                    }
                    return;
                }
            }
            "class_body" => {
                let mut fields: HashMap<String, Vec<String>> = HashMap::new();
                let mut children = Vec::new();
                {
                    let mut cursor = node.walk();
                    children.extend(node.named_children(&mut cursor));
                }
                for &field in &children {
                    if field.kind() != "public_field_definition" && field.kind() != "field_definition"
                    {
                        continue;
                    }
                    let Some(name) = field
                        .child_by_field_name("name")
                        .or_else(|| field.child_by_field_name("property"))
                    else {
                        continue;
                    };
                    let types = self.declared_receiver_types(field);
                    fields.insert(self.src.node_text(name).to_string(), types);
                }
                self.scopes.push_with_this(Some(fields));
                for child in children {
                    self.visit_node(child, enclosing_decl_ord, false, false, root);
                }
                self.scopes.pop();
                return;
            }
            "method_definition" | "method_signature" | "abstract_method_signature" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    self.decl_name_spans.insert(Self::span_key(name_node));
                    let name = self.src.node_text(name_node).to_string();
                    let qualified = self.qualify(enclosing_decl_ord, &name);
                    let ord = self.collector.add_declaration(
                        self.src,
                        enclosing_decl_ord,
                        name,
                        qualified,
                        "method",
                        node,
                        false,
                    );
                    let is_def = node.kind() == "method_definition";
                    if is_def {
                        self.scopes.push_inherit_this();
                        self.bind_function_parameters(node);
                    }
                    let mut children = Vec::new();
                    {
                        let mut cursor = node.walk();
                        children.extend(node.named_children(&mut cursor));
                    }
                    for child in children {
                        self.visit_node(child, Some(ord), false, false, root);
                    }
                    if is_def {
                        self.scopes.pop();
                    }
                    return;
                }
            }
            "pair" => {
                let key_node = node.child_by_field_name("key");
                let value_node = node.child_by_field_name("value");
                if let (Some(k), Some(v)) = (key_node, value_node) {
                    if (k.kind() == "property_identifier" || k.kind() == "identifier")
                        && is_function_value_node_type(v.kind())
                    {
                        self.decl_name_spans.insert(Self::span_key(k));
                        let name = self.src.node_text(k).to_string();
                        let qualified = self.qualify(enclosing_decl_ord, &name);
                        let ord = self.collector.add_declaration(
                            self.src,
                            enclosing_decl_ord,
                            name,
                            qualified,
                            "method",
                            node,
                            false,
                        );
                        self.visit_node(v, Some(ord), false, false, root);
                        return;
                    }
                }
            }
            "public_field_definition" | "field_definition" => {
                let name_node = node.child_by_field_name("name");
                let value_node = node.child_by_field_name("value");
                if let (Some(n), Some(v)) = (name_node, value_node) {
                    if (n.kind() == "property_identifier" || n.kind() == "identifier")
                        && is_function_value_node_type(v.kind())
                    {
                        self.decl_name_spans.insert(Self::span_key(n));
                        let name = self.src.node_text(n).to_string();
                        let qualified = self.qualify(enclosing_decl_ord, &name);
                        let ord = self.collector.add_declaration(
                            self.src,
                            enclosing_decl_ord,
                            name,
                            qualified,
                            "method",
                            node,
                            false,
                        );
                        if let Some(ta) = node.child_by_field_name("type") {
                            self.visit_node(ta, Some(ord), false, false, root);
                        }
                        self.visit_node(v, Some(ord), false, false, root);
                        return;
                    }
                }
            }
            "arrow_function" | "function_expression" | "function" | "generator_function" => {
                if node.kind() == "arrow_function" {
                    self.scopes.push_inherit_this();
                } else {
                    self.scopes.push_with_this(None);
                }
                self.bind_function_parameters(node);
                let mut children = Vec::new();
                {
                    let mut cursor = node.walk();
                    children.extend(node.named_children(&mut cursor));
                }
                for child in children {
                    self.visit_node(child, enclosing_decl_ord, false, false, root);
                }
                self.scopes.pop();
                return;
            }
            "catch_clause" => {
                self.scopes.push_inherit_this();
                if let Some(param) = node.child_by_field_name("parameter") {
                    let mut bound = HashSet::new();
                    collect_pattern_identifiers(Some(param), self.src, &mut bound);
                    for name in bound {
                        self.scopes.set_binding(name, Vec::new());
                    }
                }
                let mut children = Vec::new();
                {
                    let mut cursor = node.walk();
                    children.extend(node.named_children(&mut cursor));
                }
                for child in children {
                    self.visit_node(child, enclosing_decl_ord, false, false, root);
                }
                self.scopes.pop();
                return;
            }
            "call_expression" => {
                let fn_node = node.child_by_field_name("function");
                let args_node = node.child_by_field_name("arguments");
                if let Some(fn_n) = fn_node {
                    match fn_n.kind() {
                        "import" => {
                            if let Some(first_arg) = args_node.and_then(|a| a.named_child(0)) {
                                if first_arg.kind() == "string" {
                                    self.collector.add_import(
                                        unquote_string_literal(self.src.node_text(first_arg)),
                                        Some("*".to_string()),
                                        None,
                                        false,
                                        true,
                                        false,
                                        node.start_position().row + 1,
                                    );
                                }
                            }
                        }
                        "identifier" => {
                            let fn_text = self.src.node_text(fn_n);
                            let first_arg = args_node.and_then(|a| a.named_child(0));
                            if fn_text == "require"
                                && first_arg.is_some_and(|a| a.kind() == "string")
                            {
                                self.collector.add_import(
                                    unquote_string_literal(self.src.node_text(first_arg.unwrap())),
                                    Some("*".to_string()),
                                    None,
                                    false,
                                    true,
                                    false,
                                    node.start_position().row + 1,
                                );
                            } else {
                                let (line, col) = self.src.start_line_col(fn_n);
                                self.collector.add_occurrence(
                                    enclosing_decl_ord,
                                    fn_text.to_string(),
                                    None,
                                    "calls",
                                    line,
                                    col,
                                );
                            }
                        }
                        "member_expression" => {
                            let obj = fn_n.child_by_field_name("object");
                            if let Some(prop) = fn_n.child_by_field_name("property") {
                                let (line, col) = self.src.start_line_col(prop);
                                let prop_text = self.src.node_text(prop).to_string();
                                for recv in self.member_call_receivers(obj) {
                                    self.collector.add_occurrence(
                                        enclosing_decl_ord,
                                        prop_text.clone(),
                                        recv,
                                        "calls",
                                        line,
                                        col,
                                    );
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "new_expression" => {
                if let Some(ctor) = node.child_by_field_name("constructor") {
                    if ctor.kind() == "identifier" {
                        let (line, col) = self.src.start_line_col(ctor);
                        self.collector.add_occurrence(
                            enclosing_decl_ord,
                            self.src.node_text(ctor).to_string(),
                            None,
                            "calls",
                            line,
                            col,
                        );
                    } else if ctor.kind() == "member_expression" {
                        let obj = ctor.child_by_field_name("object");
                        if let Some(prop) = ctor.child_by_field_name("property") {
                            let recv = obj
                                .filter(|o| o.kind() == "identifier")
                                .map(|o| self.src.node_text(o).to_string());
                            let (line, col) = self.src.start_line_col(prop);
                            self.collector.add_occurrence(
                                enclosing_decl_ord,
                                self.src.node_text(prop).to_string(),
                                recv,
                                "calls",
                                line,
                                col,
                            );
                        }
                    }
                }
            }
            "member_expression" => {
                let parent = node.parent();
                let is_call_callee = parent.is_some_and(|p| {
                    p.kind() == "call_expression"
                        && same_node(p.child_by_field_name("function"), node)
                });
                let is_new_ctor = parent.is_some_and(|p| {
                    p.kind() == "new_expression"
                        && same_node(p.child_by_field_name("constructor"), node)
                });
                let is_assign_target = parent.is_some_and(|p| {
                    (p.kind() == "assignment_expression"
                        || p.kind() == "augmented_assignment_expression")
                        && same_node(p.child_by_field_name("left"), node)
                });
                if !is_call_callee && !is_new_ctor && !is_assign_target {
                    let obj = node.child_by_field_name("object");
                    let prop = node.child_by_field_name("property");
                    if let (Some(o), Some(p)) = (obj, prop) {
                        if o.kind() == "identifier" {
                            let obj_text = self.src.node_text(o);
                            if !is_local_binding_in_enclosing_scope(o, obj_text, self.src) {
                                let (line, col) = self.src.start_line_col(p);
                                self.collector.add_occurrence(
                                    enclosing_decl_ord,
                                    self.src.node_text(p).to_string(),
                                    Some(obj_text.to_string()),
                                    "references",
                                    line,
                                    col,
                                );
                            }
                        }
                    }
                }
            }
            "shorthand_property_identifier" => {
                let text = self.src.node_text(node);
                if !self.decl_name_spans.contains(&Self::span_key(node))
                    && !is_local_binding_in_enclosing_scope(node, text, self.src)
                {
                    let (line, col) = self.src.start_line_col(node);
                    self.collector.add_occurrence(
                        enclosing_decl_ord,
                        text.to_string(),
                        None,
                        "references",
                        line,
                        col,
                    );
                }
                return;
            }
            "identifier" => {
                let text = self.src.node_text(node);
                if !self.decl_name_spans.contains(&Self::span_key(node))
                    && is_value_reference_identifier(node)
                    && !is_local_binding_in_enclosing_scope(node, text, self.src)
                {
                    let (line, col) = self.src.start_line_col(node);
                    self.collector.add_occurrence(
                        enclosing_decl_ord,
                        text.to_string(),
                        None,
                        "references",
                        line,
                        col,
                    );
                }
                return;
            }
            "type_identifier" => {
                if !self.decl_name_spans.contains(&Self::span_key(node))
                    && node.parent().map(|p| p.kind()) != Some("nested_type_identifier")
                {
                    let (line, col) = self.src.start_line_col(node);
                    self.collector.add_occurrence(
                        enclosing_decl_ord,
                        self.src.node_text(node).to_string(),
                        None,
                        "references",
                        line,
                        col,
                    );
                }
                return;
            }
            "nested_type_identifier" => {
                let mod_node = node.child_by_field_name("module");
                if let Some(name_node) = node.child_by_field_name("name") {
                    let (line, col) = self.src.start_line_col(name_node);
                    self.collector.add_occurrence(
                        enclosing_decl_ord,
                        self.src.node_text(name_node).to_string(),
                        mod_node.map(|m| self.src.node_text(m).to_string()),
                        "references",
                        line,
                        col,
                    );
                }
                return;
            }
            _ => {}
        }

        let is_namespace_body = node.kind() == "statement_block"
            && matches!(
                node.parent().map(|p| p.kind()),
                Some("internal_module" | "module")
            );
        let next_allow_vars = node.id() == root.id() || is_namespace_body;
        let pushed_block_scope = node.kind() == "statement_block" && !is_namespace_body;
        if pushed_block_scope {
            self.scopes.push_inherit_this();
        }
        let mut children = Vec::new();
        {
            let mut cursor = node.walk();
            children.extend(node.named_children(&mut cursor));
        }
        for child in children {
            let child_top_decl = next_allow_vars && is_ts_declaration_node_type(child.kind());
            self.visit_node(
                child,
                enclosing_decl_ord,
                false,
                next_allow_vars && !child_top_decl,
                root,
            );
        }
        if pushed_block_scope {
            self.scopes.pop();
        }
    }
}

pub fn extract_ts_js_facts(root: Node, src: &SourceView<'_>) -> FactCollector {
    let type_alias_targets = collect_type_alias_targets(root, src);
    let mut extractor = TsJsExtractor {
        src,
        collector: FactCollector::new(),
        deferred_local_exports: Vec::new(),
        decl_name_spans: HashSet::new(),
        type_alias_targets,
        scopes: ScopeStack::new(),
    };
    extractor.visit_node(root, None, false, true, root);

    for item in &extractor.deferred_local_exports {
        extractor.collector.mark_exported_by_name(&item.name);
        if item.type_only {
            continue;
        }
        let mut matches = extractor
            .collector
            .imports
            .iter()
            .filter(|imp| !imp.is_reexport && imp.local_name.as_deref() == Some(item.name.as_str()));
        let first = matches.next().cloned();
        let has_second = matches.next().is_some();
        if let Some(binding) = first {
            if !has_second && !binding.is_namespace && !binding.is_type_only {
                extractor.collector.add_import(
                    binding.specifier,
                    binding.imported_name,
                    Some(item.exported_as.clone()),
                    true,
                    binding.is_namespace,
                    binding.is_type_only,
                    binding.line,
                );
            }
        }
    }

    extractor.collector
}
