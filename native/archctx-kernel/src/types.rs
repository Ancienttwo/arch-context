use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tree_sitter::Node;

pub const EXTRACTION_VERSION: u32 = 5;
pub const MAX_EXTRACTION_SOURCE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodeFactsLanguage {
    Go,
    Javascript,
    Python,
    Rust,
    Tsx,
    Typescript,
}

impl CodeFactsLanguage {
    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "go" => Some(Self::Go),
            "javascript" => Some(Self::Javascript),
            "python" => Some(Self::Python),
            "rust" => Some(Self::Rust),
            "tsx" => Some(Self::Tsx),
            "typescript" => Some(Self::Typescript),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Go => "go",
            Self::Javascript => "javascript",
            Self::Python => "python",
            Self::Rust => "rust",
            Self::Tsx => "tsx",
            Self::Typescript => "typescript",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedDeclarationFact {
    pub decl_ord: usize,
    pub parent_decl_ord: Option<usize>,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub start_line: usize,
    pub end_line: usize,
    pub start_col: usize,
    pub end_col: usize,
    pub is_exported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedImportFact {
    pub specifier: String,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub is_reexport: bool,
    pub is_namespace: bool,
    pub is_type_only: bool,
    pub line: usize,
    pub imp_ord: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedOccurrenceFact {
    pub occ_ord: usize,
    pub enclosing_decl_ord: Option<usize>,
    pub callee_name: String,
    pub receiver_name: Option<String>,
    pub kind: String,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedBlobFacts {
    pub blob_sha256: String,
    pub language: String,
    pub extractor_version: u32,
    pub byte_length: usize,
    pub line_count: usize,
    pub oversize: bool,
    pub parse_errors: usize,
    pub declarations: Vec<ExtractedDeclarationFact>,
    pub imports: Vec<ExtractedImportFact>,
    pub occurrences: Vec<ExtractedOccurrenceFact>,
}

/// Fast UTF-8 byte offset -> UTF-16 code unit column mapper matching `web-tree-sitter` JS coordinates.
pub struct SourceView<'a> {
    pub text: &'a str,
    pub bytes: &'a [u8],
    line_starts: Vec<usize>,
    has_non_ascii: bool,
}

impl<'a> SourceView<'a> {
    pub fn new(text: &'a str) -> Self {
        let bytes = text.as_bytes();
        let has_non_ascii = !text.is_ascii();
        let mut line_starts = Vec::new();
        if has_non_ascii {
            line_starts.push(0);
            for (i, &b) in bytes.iter().enumerate() {
                if b == b'\n' {
                    line_starts.push(i + 1);
                }
            }
        }
        Self {
            text,
            bytes,
            line_starts,
            has_non_ascii,
        }
    }

    #[inline]
    pub fn node_text(&self, node: Node) -> &'a str {
        &self.text[node.start_byte()..node.end_byte()]
    }

    /// Returns `(1-based line, 0-based UTF-16 column)` for the start of `node`.
    #[inline]
    pub fn start_line_col(&self, node: Node) -> (usize, usize) {
        let pt = node.start_position();
        (pt.row + 1, self.utf16_col(pt.row, pt.column, node.start_byte()))
    }

    /// Returns `(1-based line, 0-based UTF-16 column)` for the end of `node`.
    #[inline]
    pub fn end_line_col(&self, node: Node) -> (usize, usize) {
        let pt = node.end_position();
        (pt.row + 1, self.utf16_col(pt.row, pt.column, node.end_byte()))
    }

    #[inline]
    fn utf16_col(&self, row: usize, byte_col: usize, abs_byte: usize) -> usize {
        if !self.has_non_ascii {
            return byte_col;
        }
        let line_start = self.line_starts.get(row).copied().unwrap_or(0);
        if abs_byte <= line_start {
            return 0;
        }
        let slice = &self.text[line_start..abs_byte];
        if slice.is_ascii() {
            byte_col
        } else {
            slice.encode_utf16().count()
        }
    }
}

pub struct FactCollector {
    pub declarations: Vec<ExtractedDeclarationFact>,
    pub imports: Vec<ExtractedImportFact>,
    pub occurrences: Vec<ExtractedOccurrenceFact>,
    occ_seen: HashSet<(Option<usize>, String, Option<String>, String, usize, usize)>,
}

impl FactCollector {
    pub fn new() -> Self {
        Self {
            declarations: Vec::new(),
            imports: Vec::new(),
            occurrences: Vec::new(),
            occ_seen: HashSet::new(),
        }
    }

    pub fn add_declaration(
        &mut self,
        src: &SourceView<'_>,
        parent_decl_ord: Option<usize>,
        name: String,
        qualified_name: String,
        kind: &str,
        node: Node,
        is_exported: bool,
    ) -> usize {
        let decl_ord = self.declarations.len();
        let (start_line, start_col) = src.start_line_col(node);
        let (end_line, end_col) = src.end_line_col(node);
        self.declarations.push(ExtractedDeclarationFact {
            decl_ord,
            parent_decl_ord,
            name,
            qualified_name,
            kind: kind.to_string(),
            start_line,
            end_line,
            start_col,
            end_col,
            is_exported,
        });
        decl_ord
    }

    pub fn add_import(
        &mut self,
        specifier: String,
        imported_name: Option<String>,
        local_name: Option<String>,
        is_reexport: bool,
        is_namespace: bool,
        is_type_only: bool,
        line: usize,
    ) {
        if specifier.is_empty() {
            return;
        }
        let imp_ord = self.imports.len();
        self.imports.push(ExtractedImportFact {
            imp_ord,
            specifier,
            imported_name,
            local_name,
            is_reexport,
            is_namespace,
            is_type_only,
            line,
        });
    }

    pub fn add_occurrence(
        &mut self,
        enclosing_decl_ord: Option<usize>,
        callee_name: String,
        receiver_name: Option<String>,
        kind: &str,
        line: usize,
        col: usize,
    ) {
        if callee_name.is_empty() {
            return;
        }
        let key = (
            enclosing_decl_ord,
            kind.to_string(),
            receiver_name.clone(),
            callee_name.clone(),
            line,
            col,
        );
        if !self.occ_seen.insert(key) {
            return;
        }
        let occ_ord = self.occurrences.len();
        self.occurrences.push(ExtractedOccurrenceFact {
            occ_ord,
            enclosing_decl_ord,
            callee_name,
            receiver_name,
            kind: kind.to_string(),
            line,
            col,
        });
    }

    pub fn mark_exported_by_name(&mut self, local_name: &str) {
        for decl in &mut self.declarations {
            if decl.parent_decl_ord.is_none() && decl.name == local_name {
                decl.is_exported = true;
            }
        }
    }
}

pub fn unquote_string_literal(raw: &str) -> String {
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 {
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'"' && last == b'"')
            || (first == b'\'' && last == b'\'')
            || (first == b'`' && last == b'`')
        {
            return raw[1..raw.len() - 1].to_string();
        }
    }
    raw.to_string()
}

pub fn count_source_lines_bytes(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let mut lines = 1usize;
    for &b in bytes {
        if b == b'\n' {
            lines += 1;
        }
    }
    lines
}

pub fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

pub fn oversize_blob_facts(language: CodeFactsLanguage, bytes: &[u8]) -> ExtractedBlobFacts {
    let stamp = format!("oversize:{}", bytes.len());
    ExtractedBlobFacts {
        blob_sha256: sha256_hex_bytes(stamp.as_bytes()),
        language: language.as_str().to_string(),
        extractor_version: EXTRACTION_VERSION,
        byte_length: bytes.len(),
        line_count: count_source_lines_bytes(bytes),
        oversize: true,
        parse_errors: 0,
        declarations: Vec::new(),
        imports: Vec::new(),
        occurrences: Vec::new(),
    }
}

pub fn count_syntax_errors(root: Node) -> usize {
    if !root.has_error() {
        return 0;
    }
    let mut errors = 0usize;
    let mut stack = vec![root];
    while let Some(current) = stack.pop() {
        if current.kind() == "ERROR" || current.is_missing() {
            errors += 1;
            continue;
        }
        if current.has_error() {
            let count = current.child_count();
            for i in (0..count).rev() {
                if let Some(ch) = current.child(i) {
                    stack.push(ch);
                }
            }
        }
    }
    errors.max(1)
}
