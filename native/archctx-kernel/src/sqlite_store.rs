use base64::Engine;
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::time::Duration;

use crate::parser::extract_blob_facts_bytes;
use crate::types::{
    CodeFactsLanguage, ExtractedBlobFacts, EXTRACTION_VERSION, MAX_EXTRACTION_SOURCE_BYTES,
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

fn is_combining_mark(c: char) -> bool {
    matches!(
        c as u32,
        0x0300..=0x036F
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x20D0..=0x20FF
            | 0xFE20..=0xFE2F
    )
}

fn is_ident_char(c: char) -> bool {
    c.is_alphabetic() || c.is_numeric() || is_combining_mark(c)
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

fn split_camel_and_separators(value: &str) -> Vec<String> {
    let chars: Vec<char> = value.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(value.len() + 8);
    let mut i = 0;
    while i < len {
        let c = chars[i];
        out.push(c);
        // Attach following combining marks to this base char before checking split boundary.
        let mut j = i + 1;
        while j < len && is_combining_mark(chars[j]) {
            out.push(chars[j]);
            j += 1;
        }
        if j < len {
            let next = chars[j];
            let next_is_upper = next.is_uppercase();
            if (c.is_lowercase() || c.is_numeric()) && next_is_upper {
                out.push(' ');
            } else if c.is_uppercase() && next_is_upper {
                // Check if next upper is followed by optional marks then lowercase: ([Lu][Mn]*)(?=[Lu][Mn]*[Ll])
                let mut k = j + 1;
                while k < len && is_combining_mark(chars[k]) {
                    k += 1;
                }
                if k < len && chars[k].is_lowercase() {
                    out.push(' ');
                }
            }
        }
        i = j;
    }
    identifier_segments(&out)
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

    let extracted: Result<Vec<Option<ExtractedBlobFacts>>, String> = pool.install(|| {
        unique_items
            .par_iter()
            .map(|item| {
                let lang = CodeFactsLanguage::from_str(&item.language)
                    .ok_or_else(|| format!("unsupported language: {}", item.language))?;
                if item.oversize {
                    return Ok(Some(ExtractedBlobFacts {
                        blob_sha256: item.blob_sha256.clone(),
                        language: item.language.clone(),
                        extractor_version: EXTRACTION_VERSION,
                        byte_length: item.byte_length,
                        line_count: 0,
                        oversize: true,
                        parse_errors: 0,
                        declarations: Vec::new(),
                        imports: Vec::new(),
                        occurrences: Vec::new(),
                    }));
                }
                let bytes: Vec<u8> = if let Some(ref b64) = item.bytes_base64 {
                    base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| format!("invalid base64 blob: {e}"))?
                } else if let Some(ref path) = item.disk_path {
                    match fs::read(path) {
                        Ok(b) => b,
                        Err(_) => return Ok(None),
                    }
                } else {
                    return Ok(None);
                };
                if bytes.len() > MAX_EXTRACTION_SOURCE_BYTES {
                    return Ok(Some(ExtractedBlobFacts {
                        blob_sha256: item.blob_sha256.clone(),
                        language: item.language.clone(),
                        extractor_version: EXTRACTION_VERSION,
                        byte_length: bytes.len(),
                        line_count: 0,
                        oversize: true,
                        parse_errors: 0,
                        declarations: Vec::new(),
                        imports: Vec::new(),
                        occurrences: Vec::new(),
                    }));
                }
                let mut facts = extract_blob_facts_bytes(lang, &bytes)?;
                // Preserve caller-supplied expected hash if provided (matches disk/git bytes).
                facts.blob_sha256 = item.blob_sha256.clone();
                Ok(Some(facts))
            })
            .collect()
    });

    let batch: Vec<ExtractedBlobFacts> = extracted?.into_iter().flatten().collect();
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
