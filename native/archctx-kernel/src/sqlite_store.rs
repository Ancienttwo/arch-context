use base64::Engine;
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::time::Duration;
use unicode_general_category::{get_general_category, GeneralCategory};

use crate::parser::extract_blob_facts_bytes;
use crate::types::{
    sha256_hex_bytes, CodeFactsLanguage, ExtractedBlobFacts, EXTRACTION_VERSION,
    MAX_EXTRACTION_SOURCE_BYTES,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexBlobItem {
    pub language: String,
    pub blob_sha256: String,
    pub byte_length: usize,
    pub oversize: bool,
    pub disk_path: Option<String>,
    pub bytes_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexBlobsRequest {
    pub database_path: String,
    pub now_ms: i64,
    pub items: Vec<IndexBlobItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexBlobsResult {
    pub inserted: usize,
    pub touched: usize,
}

#[inline]
fn is_unicode_letter(c: char) -> bool {
    matches!(
        get_general_category(c),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
    )
}

#[inline]
fn is_unicode_mark(c: char) -> bool {
    matches!(
        get_general_category(c),
        GeneralCategory::NonspacingMark
            | GeneralCategory::SpacingMark
            | GeneralCategory::EnclosingMark
    )
}

#[inline]
fn is_unicode_number(c: char) -> bool {
    matches!(
        get_general_category(c),
        GeneralCategory::DecimalNumber
            | GeneralCategory::LetterNumber
            | GeneralCategory::OtherNumber
    )
}

#[inline]
fn is_unicode_lower(c: char) -> bool {
    matches!(get_general_category(c), GeneralCategory::LowercaseLetter)
}

#[inline]
fn is_unicode_upper_or_title(c: char) -> bool {
    matches!(
        get_general_category(c),
        GeneralCategory::UppercaseLetter | GeneralCategory::TitlecaseLetter
    )
}

#[inline]
fn is_ident_char(c: char) -> bool {
    is_unicode_letter(c) || is_unicode_mark(c) || is_unicode_number(c)
}

fn identifier_segments(value: &str) -> Vec<String> {
    let lower = value.to_lowercase();
    let mut out = Vec::new();
    let mut current = String::new();
    for c in lower.chars() {
        if is_ident_char(c) {
            current.push(c);
        } else if !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// Mirrors TS `splitCamelAndSeparators`:
/// 1. `.replace(/([\p{Ll}\p{N}]\p{M}*)(?=[\p{Lu}\p{Lt}])/gu, "$1 ")`
/// 2. `.replace(/([\p{Lu}\p{Lt}]\p{M}*)(?=[\p{Lu}\p{Lt}]\p{M}*\p{Ll})/gu, "$1 ")`
fn split_camel_and_separators(value: &str) -> Vec<String> {
    // Pass 1: ([\p{Ll}\p{N}]\p{M}*)(?=[\p{Lu}\p{Lt}])
    let chars1: Vec<char> = value.chars().collect();
    let mut pass1 = String::with_capacity(value.len() + 8);
    let mut i = 0;
    while i < chars1.len() {
        let c = chars1[i];
        pass1.push(c);
        if is_unicode_lower(c) || is_unicode_number(c) {
            let mut j = i + 1;
            while j < chars1.len() && is_unicode_mark(chars1[j]) {
                pass1.push(chars1[j]);
                j += 1;
            }
            if j < chars1.len() && is_unicode_upper_or_title(chars1[j]) {
                pass1.push(' ');
            }
            i = j;
        } else {
            i += 1;
        }
    }

    // Pass 2: ([\p{Lu}\p{Lt}]\p{M}*)(?=[\p{Lu}\p{Lt}]\p{M}*\p{Ll})
    let chars2: Vec<char> = pass1.chars().collect();
    let mut pass2 = String::with_capacity(pass1.len() + 8);
    let mut i = 0;
    while i < chars2.len() {
        let c = chars2[i];
        pass2.push(c);
        if is_unicode_upper_or_title(c) {
            let mut j = i + 1;
            while j < chars2.len() && is_unicode_mark(chars2[j]) {
                pass2.push(chars2[j]);
                j += 1;
            }
            if j < chars2.len() && is_unicode_upper_or_title(chars2[j]) {
                let mut k = j + 1;
                while k < chars2.len() && is_unicode_mark(chars2[k]) {
                    k += 1;
                }
                if k < chars2.len() && is_unicode_lower(chars2[k]) {
                    pass2.push(' ');
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }

    identifier_segments(&pass2)
}

pub fn tokenize_identifier_for_fts(value: &str) -> String {
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for seg in identifier_segments(value)
        .into_iter()
        .chain(split_camel_and_separators(value))
    {
        if seen.insert(seg.clone()) {
            ordered.push(seg);
        }
    }
    ordered.join(" ")
}

pub fn index_blobs_to_sqlite(req: IndexBlobsRequest) -> Result<IndexBlobsResult, String> {
    if req.items.is_empty() {
        return Ok(IndexBlobsResult {
            inserted: 0,
            touched: 0,
        });
    }

    // Deduplicate input batch by (blob_sha256, language) preserving order.
    let mut seen_keys = HashSet::with_capacity(req.items.len());
    let mut unique_items = Vec::with_capacity(req.items.len());
    for item in req.items {
        if seen_keys.insert((item.blob_sha256.clone(), item.language.clone())) {
            unique_items.push(item);
        }
    }

    // Extract in bounded parallel thread pool (up to 4 threads to cap transient RSS).
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 4))
        .unwrap_or(2);
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()
        .map_err(|e| format!("failed to build rayon pool: {e}"))?;

    let extracted: Result<Vec<ExtractedBlobFacts>, String> = pool.install(|| {
        unique_items
            .par_iter()
            .map(|item| {
                let lang = CodeFactsLanguage::from_str(&item.language)
                    .ok_or_else(|| format!("unsupported language: {}", item.language))?;
                if item.oversize {
                    if item.byte_length <= MAX_EXTRACTION_SOURCE_BYTES {
                        return Err(format!(
                            "oversize blob identity mismatch for {} ({}): byte_length {} <= {}",
                            item.blob_sha256,
                            item.language,
                            item.byte_length,
                            MAX_EXTRACTION_SOURCE_BYTES
                        ));
                    }
                    let expected_stamp = format!("oversize:{}", item.byte_length);
                    let expected_sha = sha256_hex_bytes(expected_stamp.as_bytes());
                    if item.blob_sha256 != expected_sha {
                        return Err(format!(
                            "oversize blob digest mismatch for {}: expected {}, got {}",
                            item.language, expected_sha, item.blob_sha256
                        ));
                    }
                    return Ok(ExtractedBlobFacts {
                        blob_sha256: expected_sha,
                        language: item.language.clone(),
                        extractor_version: EXTRACTION_VERSION,
                        byte_length: item.byte_length,
                        line_count: 0,
                        oversize: true,
                        parse_errors: 0,
                        declarations: Vec::new(),
                        imports: Vec::new(),
                        occurrences: Vec::new(),
                    });
                }
                let bytes: Vec<u8> = if let Some(ref b64) = item.bytes_base64 {
                    base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| format!("invalid base64 blob: {e}"))?
                } else if let Some(ref path) = item.disk_path {
                    fs::read(path)
                        .map_err(|e| format!("failed to read blob source {}: {e}", path))?
                } else {
                    return Err(format!(
                        "missing source bytes for blob {} ({})",
                        item.blob_sha256, item.language
                    ));
                };
                if bytes.len() > MAX_EXTRACTION_SOURCE_BYTES {
                    return Err(format!(
                        "non-oversize blob {} ({}) exceeded max bytes: {} > {}",
                        item.blob_sha256,
                        item.language,
                        bytes.len(),
                        MAX_EXTRACTION_SOURCE_BYTES
                    ));
                }
                let facts = extract_blob_facts_bytes(lang, &bytes, true)?;
                if facts.blob_sha256 != item.blob_sha256
                    || facts.byte_length != item.byte_length
                    || facts.oversize != item.oversize
                {
                    return Err(format!(
                        "blob identity mismatch for {}: expected (sha={}, len={}, oversize={}), extracted (sha={}, len={}, oversize={})",
                        item.language,
                        item.blob_sha256,
                        item.byte_length,
                        item.oversize,
                        facts.blob_sha256,
                        facts.byte_length,
                        facts.oversize
                    ));
                }
                Ok(facts)
            })
            .collect()
    });

    let batch: Vec<ExtractedBlobFacts> = extracted?;
    if batch.is_empty() {
        return Ok(IndexBlobsResult {
            inserted: 0,
            touched: 0,
        });
    }

    let mut conn = Connection::open_with_flags(
        &req.database_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("failed to open code-facts sqlite: {e}"))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| format!("failed to set busy_timeout: {e}"))?;
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")
        .map_err(|e| format!("failed to configure sqlite pragmas: {e}"))?;

    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("failed to begin write transaction: {e}"))?;

    let mut inserted = 0usize;
    let mut touched = 0usize;
    {
        let mut exists_stmt = tx
            .prepare_cached(
                "SELECT 1 FROM blob_facts WHERE blob_sha256 = ?1 AND language = ?2 AND extractor_version = ?3",
            )
            .map_err(|e| format!("prepare exists failed: {e}"))?;
        let mut touch_stmt = tx
            .prepare_cached(
                "UPDATE blob_facts SET last_seen_at = ?1 WHERE blob_sha256 = ?2 AND language = ?3 AND extractor_version = ?4",
            )
            .map_err(|e| format!("prepare touch failed: {e}"))?;
        let mut insert_blob_stmt = tx
            .prepare_cached(
                "INSERT INTO blob_facts (
                    blob_sha256, language, extractor_version, byte_length, line_count, oversize, parse_errors, last_seen_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(|e| format!("prepare insert_blob failed: {e}"))?;
        let mut insert_decl_stmt = tx
            .prepare_cached(
                "INSERT INTO blob_declarations (
                    blob_sha256, language, extractor_version, decl_ord, parent_decl_ord,
                    name, qualified_name, kind, start_line, end_line, start_col, end_col, is_exported
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )
            .map_err(|e| format!("prepare insert_decl failed: {e}"))?;
        let mut insert_fts_stmt = tx
            .prepare_cached(
                "INSERT INTO blob_decl_fts (
                    blob_sha256, language, extractor_version, decl_ord, name_tokens, qualified_tokens
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(|e| format!("prepare insert_fts failed: {e}"))?;
        let mut insert_imp_stmt = tx
            .prepare_cached(
                "INSERT INTO blob_imports (
                    blob_sha256, language, extractor_version, imp_ord, specifier,
                    imported_name, local_name, is_reexport, is_namespace, is_type_only, line
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )
            .map_err(|e| format!("prepare insert_imp failed: {e}"))?;
        let mut insert_occ_stmt = tx
            .prepare_cached(
                "INSERT INTO blob_occurrences (
                    blob_sha256, language, extractor_version, occ_ord, enclosing_decl_ord,
                    callee_name, receiver_name, kind, line, col
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )
            .map_err(|e| format!("prepare insert_occ failed: {e}"))?;

        let ver_i64 = EXTRACTION_VERSION as i64;
        let ver_str = EXTRACTION_VERSION.to_string();

        for item in &batch {
            let exists = exists_stmt
                .exists(params![&item.blob_sha256, &item.language, ver_i64])
                .map_err(|e| format!("exists query failed: {e}"))?;
            if exists {
                touch_stmt
                    .execute(params![req.now_ms, &item.blob_sha256, &item.language, ver_i64])
                    .map_err(|e| format!("touch failed: {e}"))?;
                touched += 1;
                continue;
            }

            insert_blob_stmt
                .execute(params![
                    &item.blob_sha256,
                    &item.language,
                    ver_i64,
                    item.byte_length as i64,
                    item.line_count as i64,
                    if item.oversize { 1i64 } else { 0i64 },
                    item.parse_errors as i64,
                    req.now_ms,
                ])
                .map_err(|e| format!("insert blob_facts failed: {e}"))?;

            for decl in &item.declarations {
                insert_decl_stmt
                    .execute(params![
                        &item.blob_sha256,
                        &item.language,
                        ver_i64,
                        decl.decl_ord as i64,
                        decl.parent_decl_ord.map(|v| v as i64),
                        &decl.name,
                        &decl.qualified_name,
                        &decl.kind,
                        decl.start_line as i64,
                        decl.end_line as i64,
                        decl.start_col as i64,
                        decl.end_col as i64,
                        if decl.is_exported { 1i64 } else { 0i64 },
                    ])
                    .map_err(|e| format!("insert decl failed: {e}"))?;
                insert_fts_stmt
                    .execute(params![
                        &item.blob_sha256,
                        &item.language,
                        &ver_str,
                        decl.decl_ord.to_string(),
                        tokenize_identifier_for_fts(&decl.name),
                        tokenize_identifier_for_fts(&decl.qualified_name),
                    ])
                    .map_err(|e| format!("insert fts failed: {e}"))?;
            }

            for imp in &item.imports {
                insert_imp_stmt
                    .execute(params![
                        &item.blob_sha256,
                        &item.language,
                        ver_i64,
                        imp.imp_ord as i64,
                        &imp.specifier,
                        imp.imported_name.as_deref(),
                        imp.local_name.as_deref(),
                        if imp.is_reexport { 1i64 } else { 0i64 },
                        if imp.is_namespace { 1i64 } else { 0i64 },
                        if imp.is_type_only { 1i64 } else { 0i64 },
                        imp.line as i64,
                    ])
                    .map_err(|e| format!("insert imp failed: {e}"))?;
            }

            for occ in &item.occurrences {
                insert_occ_stmt
                    .execute(params![
                        &item.blob_sha256,
                        &item.language,
                        ver_i64,
                        occ.occ_ord as i64,
                        occ.enclosing_decl_ord.map(|v| v as i64),
                        &occ.callee_name,
                        occ.receiver_name.as_deref(),
                        &occ.kind,
                        occ.line as i64,
                        occ.col as i64,
                    ])
                    .map_err(|e| format!("insert occ failed: {e}"))?;
            }

            inserted += 1;
        }
    }

    tx.commit()
        .map_err(|e| format!("commit write transaction failed: {e}"))?;

    Ok(IndexBlobsResult { inserted, touched })
}
