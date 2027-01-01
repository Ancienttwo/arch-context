use std::cell::RefCell;
use tree_sitter::{Language, Parser};

use crate::other_langs::{extract_go_facts, extract_python_facts, extract_rust_facts};
use crate::ts_js::extract_ts_js_facts;
use crate::types::{
    count_source_lines_bytes, count_syntax_errors, oversize_blob_facts, sha256_hex_bytes,
    CodeFactsLanguage, ExtractedBlobFacts, SourceView, EXTRACTION_VERSION,
    MAX_EXTRACTION_SOURCE_BYTES,
};

fn ts_language(lang: CodeFactsLanguage) -> Language {
    match lang {
        CodeFactsLanguage::Typescript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        CodeFactsLanguage::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        CodeFactsLanguage::Javascript => tree_sitter_javascript::LANGUAGE.into(),
        CodeFactsLanguage::Python => tree_sitter_python::LANGUAGE.into(),
        CodeFactsLanguage::Go => tree_sitter_go::LANGUAGE.into(),
        CodeFactsLanguage::Rust => tree_sitter_rust::LANGUAGE.into(),
    }
}

thread_local! {
    static THREAD_PARSER: RefCell<(Parser, Option<CodeFactsLanguage>)> =
        RefCell::new((Parser::new(), None));
}

pub fn extract_blob_facts_bytes(
    language: CodeFactsLanguage,
    raw_bytes: &[u8],
    strip_utf8_bom: bool,
) -> Result<ExtractedBlobFacts, String> {
    if raw_bytes.len() > MAX_EXTRACTION_SOURCE_BYTES {
        return Ok(oversize_blob_facts(language, raw_bytes));
    }
    let full_text = std::str::from_utf8(raw_bytes).map_err(|_| "invalid_utf8".to_string())?;
    let text = if strip_utf8_bom {
        full_text.strip_prefix('\u{FEFF}').unwrap_or(full_text)
    } else {
        full_text
    };
    let blob_sha256 = sha256_hex_bytes(text.as_bytes());
    let line_count = count_source_lines_bytes(text.as_bytes());

    let (parse_errors, declarations, imports, occurrences) = THREAD_PARSER.with(|cell| {
        let mut guard = cell.borrow_mut();
        let (parser, current_lang) = &mut *guard;
        if *current_lang != Some(language) {
            parser
                .set_language(&ts_language(language))
                .map_err(|e| format!("failed to set tree-sitter language: {e}"))?;
            *current_lang = Some(language);
        }
        let tree = parser
            .parse(text, None)
            .ok_or_else(|| format!("tree-sitter failed to parse {}", language.as_str()))?;
        let root = tree.root_node();
        let parse_errors = count_syntax_errors(root);
        let src = SourceView::new(text);
        let collector = match language {
            CodeFactsLanguage::Typescript
            | CodeFactsLanguage::Tsx
            | CodeFactsLanguage::Javascript => extract_ts_js_facts(root, &src),
            CodeFactsLanguage::Python => extract_python_facts(root, &src),
            CodeFactsLanguage::Go => extract_go_facts(root, &src),
            CodeFactsLanguage::Rust => extract_rust_facts(root, &src),
        };
        Ok::<_, String>((
            parse_errors,
            collector.declarations,
            collector.imports,
            collector.occurrences,
        ))
    })?;

    Ok(ExtractedBlobFacts {
        blob_sha256,
        language: language.as_str().to_string(),
        extractor_version: EXTRACTION_VERSION,
        byte_length: raw_bytes.len(),
        line_count,
        oversize: false,
        parse_errors,
        declarations,
        imports,
        occurrences,
    })
}
