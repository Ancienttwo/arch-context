use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// UTF-16 code-unit comparison matching JavaScript `<` / `>` ordering (`compareText` in `module-resolver.ts`).
#[inline]
fn cmp_utf16(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.cmp(b)
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

enum OccurrenceFilter<'a> {
    All,
    Paths(&'a HashSet<String>),
    DeclIds(&'a HashSet<String>),
}

use crate::types::{
    CodeFactsLanguage, ExtractedDeclarationFact, ExtractedImportFact, ExtractedOccurrenceFact,
    EXTRACTION_VERSION,
};

const TS_JS_EXTENSIONS: &[&str] = &[
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json",
];
const MAX_REEXPORT_DEPTH: usize = 8;

fn is_self_receiver(name: &str) -> bool {
    matches!(name, "this" | "self" | "cls" | "Self")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntryInput {
    pub path: String,
    pub blob_sha256: String,
    pub language: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageInput {
    pub name: String,
    pub root: String,
    pub exports: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoModuleInput {
    pub module_path: String,
    pub root_dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustCrateRootInput {
    pub crate_dir: String,
    pub entry_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleIndexInput {
    pub visible_paths: Vec<String>,
    pub workspace_packages: Vec<WorkspacePackageInput>,
    pub go_modules: Vec<GoModuleInput>,
    pub rust_crate_roots: Vec<RustCrateRootInput>,
    pub go_files_by_dir: HashMap<String, Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorQueryInput {
    pub node_id: String,
    pub entrypoint_id: String,
    pub source_path: String,
    pub source_symbol: String,
    pub sink_id: String,
    pub sink_path: String,
    pub sink_symbol: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum L2QueryRequest {
    #[serde(rename_all = "camelCase")]
    StructuralFacts {
        database_path: String,
        entries: Vec<ManifestEntryInput>,
        module_index: ModuleIndexInput,
        tracked_paths: Vec<String>,
        call_edge_limit: usize,
        runtime_builtin_call_names: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    SelectorEvidence {
        database_path: String,
        entries: Vec<ManifestEntryInput>,
        module_index: ModuleIndexInput,
        selectors: Vec<SelectorQueryInput>,
        runtime_builtin_call_names: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Callees {
        database_path: String,
        entries: Vec<ManifestEntryInput>,
        module_index: ModuleIndexInput,
        ids: Vec<String>,
        runtime_builtin_call_names: Vec<String>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallEdgeFactOut {
    pub from_path: String,
    pub to_path: String,
    pub from_symbol: String,
    pub to_symbol: String,
    pub kind: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopLevelSymbolOut {
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub start_line: usize,
    pub end_line: usize,
    pub is_exported: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntraEdgeOut {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStructureOut {
    pub path: String,
    pub line_count: usize,
    pub top_level_symbols: Vec<TopLevelSymbolOut>,
    pub intra_file_edges: Vec<IntraEdgeOut>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedFileOut {
    pub path: String,
    pub content_hash: String,
    pub node_count: usize,
    pub errors: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralFactsOut {
    pub complete: bool,
    pub call_edges: Vec<CallEdgeFactOut>,
    pub call_edge_count: usize,
    pub call_edge_limit: usize,
    pub call_edge_limit_exceeded: bool,
    pub file_structures: Vec<FileStructureOut>,
    pub indexed_files: Vec<IndexedFileOut>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorSiteOut {
    pub path: String,
    pub line: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorEvidenceOut {
    pub node_id: String,
    pub entrypoint_id: String,
    pub source_path: String,
    pub source_symbol: String,
    pub sink_id: String,
    pub sink_path: String,
    pub sink_symbol: String,
    pub matched: bool,
    pub ambiguous: bool,
    pub truncated: bool,
    pub call_sites: Vec<SelectorSiteOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reference_sites: Vec<SelectorSiteOut>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorEvidenceResponseOut {
    pub complete: bool,
    pub selector_evidence: Vec<SelectorEvidenceOut>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalleeOut {
    pub id: String,
    pub kind: String,
    pub path: String,
    pub name: String,
    pub qualified_name: String,
    pub start_line: usize,
    pub end_line: usize,
    pub container_kinds: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalleesResponseOut {
    pub callees: HashMap<String, Vec<CalleeOut>>,
}

// --- POSIX path helpers matching Node's `path.posix` ---

fn posix_dirname(p: &str) -> &str {
    match p.rfind('/') {
        None => ".",
        Some(0) => "/",
        Some(idx) => &p[..idx],
    }
}

fn posix_basename(p: &str) -> &str {
    match p.rfind('/') {
        None => p,
        Some(idx) => &p[idx + 1..],
    }
}

fn posix_join(a: &str, b: &str) -> String {
    if a.is_empty() || a == "." {
        posix_normalize(b)
    } else if b.is_empty() {
        posix_normalize(a)
    } else {
        posix_normalize(&format!("{}/{}", a, b))
    }
}

fn posix_normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".to_string();
    }
    let is_abs = p.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last() {
                if last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if !is_abs {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    if is_abs {
        format!("/{}", parts.join("/"))
    } else if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

struct ModuleIndex {
    visible_paths: HashSet<String>,
    workspace_packages: Vec<WorkspacePackageInput>,
    go_modules: Vec<GoModuleInput>,
    rust_crate_roots: Vec<RustCrateRootInput>,
    go_files_by_dir: HashMap<String, Vec<String>>,
}

impl ModuleIndex {
    fn from_input(inp: ModuleIndexInput) -> Self {
        Self {
            visible_paths: inp.visible_paths.into_iter().collect(),
            workspace_packages: inp.workspace_packages,
            go_modules: inp.go_modules,
            rust_crate_roots: inp.rust_crate_roots,
            go_files_by_dir: inp.go_files_by_dir,
        }
    }

    fn resolve_ts_js_candidate_base(&self, raw_base: &str) -> Option<String> {
        if raw_base.is_empty()
            || raw_base == "."
            || raw_base.starts_with("../")
            || raw_base.starts_with('/')
        {
            return None;
        }
        let mut candidates = Vec::with_capacity(24);
        candidates.push(raw_base.to_string());
        let lower = raw_base.to_ascii_lowercase();
        if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
            let ext_len = if lower.ends_with(".js") { 3 } else { 4 };
            let stem = &raw_base[..raw_base.len() - ext_len];
            if raw_base.ends_with(".mjs") {
                candidates.push(format!("{stem}.mts"));
                candidates.push(format!("{stem}.mjs"));
            } else if raw_base.ends_with(".cjs") {
                candidates.push(format!("{stem}.cts"));
                candidates.push(format!("{stem}.cjs"));
            } else {
                candidates.push(format!("{stem}.ts"));
                candidates.push(format!("{stem}.tsx"));
                candidates.push(format!("{stem}.js"));
                candidates.push(format!("{stem}.jsx"));
            }
        }
        for ext in TS_JS_EXTENSIONS {
            candidates.push(format!("{raw_base}{ext}"));
        }
        for ext in TS_JS_EXTENSIONS {
            candidates.push(posix_join(raw_base, &format!("index{ext}")));
        }
        candidates.into_iter().find(|c| self.visible_paths.contains(c))
    }

    fn resolve_ts_js(&self, from_path: &str, specifier: &str) -> Vec<String> {
        if specifier.starts_with('.') {
            let base = posix_join(posix_dirname(from_path), specifier);
            return self
                .resolve_ts_js_candidate_base(&base)
                .into_iter()
                .collect();
        }
        for pkg in &self.workspace_packages {
            let is_exact = specifier == pkg.name;
            let is_sub = specifier.len() > pkg.name.len()
                && specifier.starts_with(&pkg.name)
                && specifier.as_bytes()[pkg.name.len()] == b'/';
            if !is_exact && !is_sub {
                continue;
            }
            let subpath = if is_exact {
                ".".to_string()
            } else {
                format!("./{}", &specifier[pkg.name.len() + 1..])
            };
            let Some(exported_target) = pkg.exports.get(&subpath) else {
                return Vec::new();
            };
            let normalized_rel = exported_target.strip_prefix("./").unwrap_or(exported_target);
            let base = posix_join(&pkg.root, normalized_rel);
            return self
                .resolve_ts_js_candidate_base(&base)
                .into_iter()
                .collect();
        }
        Vec::new()
    }

    fn try_python_base(&self, base_rel: &str) -> Option<String> {
        if base_rel.is_empty() || base_rel.starts_with("../") || base_rel.starts_with('/') {
            return None;
        }
        if base_rel == "." {
            return if self.visible_paths.contains("__init__.py") {
                Some("__init__.py".to_string())
            } else {
                None
            };
        }
        for cand in [
            format!("{base_rel}.py"),
            format!("{base_rel}.pyi"),
            posix_join(base_rel, "__init__.py"),
        ] {
            if self.visible_paths.contains(&cand) {
                return Some(cand);
            }
        }
        None
    }

    fn resolve_python(
        &self,
        from_path: &str,
        specifier: &str,
        imported_name: Option<&str>,
    ) -> Vec<String> {
        if specifier.starts_with('.') {
            let level = specifier.bytes().take_while(|&b| b == b'.').count();
            let rest = &specifier[level..];
            let mut current_dir = posix_dirname(from_path).to_string();
            for _ in 1..level {
                if current_dir == "." || current_dir.is_empty() {
                    return Vec::new();
                }
                current_dir = posix_dirname(&current_dir).to_string();
            }
            if rest.is_empty() {
                if let Some(imp_name) = imported_name {
                    if imp_name != "*" {
                        let sub_cand = if current_dir == "." {
                            imp_name.to_string()
                        } else {
                            posix_join(&current_dir, imp_name)
                        };
                        if let Some(hit) = self.try_python_base(&sub_cand) {
                            return vec![hit];
                        }
                    }
                }
            }
            let mod_rel = if rest.is_empty() {
                String::new()
            } else {
                rest.replace('.', "/")
            };
            let target_base = if mod_rel.is_empty() {
                current_dir
            } else if current_dir == "." {
                mod_rel
            } else {
                posix_join(&current_dir, &mod_rel)
            };
            return self.try_python_base(&target_base).into_iter().collect();
        }

        let mod_rel = specifier.replace('.', "/");
        for prefix in ["", "src/"] {
            if let Some(hit) = self.try_python_base(&format!("{prefix}{mod_rel}")) {
                return vec![hit];
            }
            if let Some(imp_name) = imported_name {
                if imp_name != "*" {
                    if let Some(hit) =
                        self.try_python_base(&format!("{prefix}{mod_rel}/{imp_name}"))
                    {
                        return vec![hit];
                    }
                }
            }
        }
        Vec::new()
    }

    fn resolve_go(&self, specifier: &str) -> Vec<String> {
        for m in &self.go_modules {
            let is_exact = specifier == m.module_path;
            let is_sub = specifier.len() > m.module_path.len()
                && specifier.starts_with(&m.module_path)
                && specifier.as_bytes()[m.module_path.len()] == b'/';
            if !is_exact && !is_sub {
                continue;
            }
            let rel_pkg = if is_exact {
                ""
            } else {
                &specifier[m.module_path.len() + 1..]
            };
            let pkg_dir = if !m.root_dir.is_empty() {
                if rel_pkg.is_empty() {
                    m.root_dir.clone()
                } else {
                    format!("{}/{}", m.root_dir, rel_pkg)
                }
            } else {
                rel_pkg.to_string()
            };
            return self.go_files_by_dir.get(&pkg_dir).cloned().unwrap_or_default();
        }
        Vec::new()
    }

    fn rust_module_child_dir(file_path: &str) -> String {
        let dir = posix_dirname(file_path);
        let base_full = posix_basename(file_path);
        let base = base_full.strip_suffix(".rs").unwrap_or(base_full);
        if matches!(base, "lib" | "main" | "mod") {
            if dir == "." {
                String::new()
            } else {
                dir.to_string()
            }
        } else if dir == "." {
            base.to_string()
        } else {
            format!("{dir}/{base}")
        }
    }

    fn resolve_rust_segments(&self, start_dir: &str, segments: &[&str]) -> Option<String> {
        let mut current_file: Option<String> = None;
        let mut dir = start_dir.to_string();
        for seg in segments {
            let file_cand = if dir.is_empty() {
                format!("{seg}.rs")
            } else {
                format!("{dir}/{seg}.rs")
            };
            let mod_cand = if dir.is_empty() {
                format!("{seg}/mod.rs")
            } else {
                format!("{dir}/{seg}/mod.rs")
            };
            if self.visible_paths.contains(&file_cand) {
                current_file = Some(file_cand);
                dir = if dir.is_empty() {
                    (*seg).to_string()
                } else {
                    format!("{dir}/{seg}")
                };
            } else if self.visible_paths.contains(&mod_cand) {
                current_file = Some(mod_cand);
                dir = if dir.is_empty() {
                    (*seg).to_string()
                } else {
                    format!("{dir}/{seg}")
                };
            } else {
                return current_file;
            }
        }
        current_file
    }

    fn resolve_rust(&self, from_path: &str, specifier: &str) -> Vec<String> {
        if let Some(mod_name) = specifier.strip_prefix("mod::") {
            if mod_name.is_empty() || mod_name.contains('/') {
                return Vec::new();
            }
            let child_dir = Self::rust_module_child_dir(from_path);
            return self
                .resolve_rust_segments(&child_dir, &[mod_name])
                .into_iter()
                .collect();
        }
        if !specifier.contains("::") {
            let clean = specifier.strip_prefix("./").unwrap_or(specifier);
            if clean.is_empty() || clean.contains('/') {
                return Vec::new();
            }
            let child_dir = Self::rust_module_child_dir(from_path);
            return self
                .resolve_rust_segments(&child_dir, &[clean])
                .into_iter()
                .collect();
        }
        let parts: Vec<&str> = specifier.split("::").filter(|s| !s.is_empty()).collect();
        if parts.is_empty() {
            return Vec::new();
        }
        match parts[0] {
            "crate" => {
                let Some(crate_root) = self.rust_crate_roots.iter().find(|c| {
                    c.crate_dir.is_empty()
                        || (from_path.len() > c.crate_dir.len()
                            && from_path.starts_with(&c.crate_dir)
                            && from_path.as_bytes()[c.crate_dir.len()] == b'/')
                }) else {
                    return Vec::new();
                };
                if parts.len() == 1 {
                    return vec![crate_root.entry_path.clone()];
                }
                let dn = posix_dirname(&crate_root.entry_path);
                let src_dir = if dn == "." { "" } else { dn };
                match self.resolve_rust_segments(src_dir, &parts[1..]) {
                    Some(hit) => vec![hit],
                    None => vec![crate_root.entry_path.clone()],
                }
            }
            "self" => {
                let dir = Self::rust_module_child_dir(from_path);
                self.resolve_rust_segments(&dir, &parts[1..])
                    .into_iter()
                    .collect()
            }
            "super" => {
                let mut dir = Self::rust_module_child_dir(from_path);
                let mut idx = 0;
                while idx < parts.len() && parts[idx] == "super" {
                    dir = if dir.contains('/') {
                        posix_dirname(&dir).to_string()
                    } else {
                        String::new()
                    };
                    idx += 1;
                }
                let rest = &parts[idx..];
                if rest.is_empty() {
                    let mod_rs = if dir.is_empty() {
                        "src/lib.rs".to_string()
                    } else {
                        format!("{dir}/mod.rs")
                    };
                    return if self.visible_paths.contains(&mod_rs) {
                        vec![mod_rs]
                    } else {
                        Vec::new()
                    };
                }
                self.resolve_rust_segments(&dir, rest).into_iter().collect()
            }
            _ => Vec::new(),
        }
    }

    fn resolve_import(
        &self,
        from_path: &str,
        language: CodeFactsLanguage,
        specifier: &str,
        imported_name: Option<&str>,
    ) -> Vec<String> {
        match language {
            CodeFactsLanguage::Typescript
            | CodeFactsLanguage::Tsx
            | CodeFactsLanguage::Javascript => self.resolve_ts_js(from_path, specifier),
            CodeFactsLanguage::Python => self.resolve_python(from_path, specifier, imported_name),
            CodeFactsLanguage::Go => self.resolve_go(specifier),
            CodeFactsLanguage::Rust => self.resolve_rust(from_path, specifier),
        }
    }
}

struct LoadedBlob {
    blob_sha256: String,
    language: CodeFactsLanguage,
    line_count: usize,
    oversize: bool,
    parse_errors: usize,
    declarations: Vec<ExtractedDeclarationFact>,
    imports: Vec<ExtractedImportFact>,
}

#[derive(Clone)]
struct ResolvedDecl {
    id: String,
    path: String,
    decl_ord: usize,
    parent_decl_ord: Option<usize>,
    root_symbol_key: String,
    name: String,
    qualified_name: String,
    kind: String,
    start_line: usize,
    end_line: usize,
    is_exported: bool,
}

#[derive(Clone)]
struct SymbolEdge {
    to_id: String,
    to_path: String,
    kind: String,
    line: usize,
}

enum ExportLookup {
    Resolved(usize, usize), // (file_idx, decl_idx)
    NotFound,
    Ambiguous,
    Unknown,
}

fn open_readonly_sqlite(database_path: &str) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        database_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("failed to open code-facts sqlite read-only: {e}"))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| format!("failed to set busy_timeout: {e}"))?;
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    Ok(conn)
}

fn load_blob_headers_decls_imports(
    conn: &Connection,
    entries: &[ManifestEntryInput],
) -> Result<(Vec<Option<LoadedBlob>>, bool), String> {
    let mut header_stmt = conn
        .prepare_cached(
            "SELECT line_count, oversize, parse_errors
             FROM blob_facts
             WHERE blob_sha256 = ?1 AND language = ?2 AND extractor_version = ?3",
        )
        .map_err(|e| format!("prepare header stmt: {e}"))?;
    let mut decl_stmt = conn
        .prepare_cached(
            "SELECT decl_ord, parent_decl_ord, name, qualified_name, kind,
                    start_line, end_line, start_col, end_col, is_exported
             FROM blob_declarations
             WHERE blob_sha256 = ?1 AND language = ?2 AND extractor_version = ?3
             ORDER BY decl_ord ASC",
        )
        .map_err(|e| format!("prepare decl stmt: {e}"))?;
    let mut imp_stmt = conn
        .prepare_cached(
            "SELECT imp_ord, specifier, imported_name, local_name,
                    is_reexport, is_namespace, is_type_only, line
             FROM blob_imports
             WHERE blob_sha256 = ?1 AND language = ?2 AND extractor_version = ?3
             ORDER BY imp_ord ASC",
        )
        .map_err(|e| format!("prepare imp stmt: {e}"))?;

    let ver = EXTRACTION_VERSION as i64;
    let mut complete = true;
    let mut out = Vec::with_capacity(entries.len());

    for entry in entries {
        let Some(lang) = CodeFactsLanguage::from_str(&entry.language) else {
            out.push(None);
            continue;
        };
        let header: Option<(i64, i64, i64)> = header_stmt
            .query_row(params![&entry.blob_sha256, &entry.language, ver], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .ok();
        let Some((line_count, oversize_i, parse_errors)) = header else {
            complete = false;
            out.push(None);
            continue;
        };
        let declarations: Vec<ExtractedDeclarationFact> = decl_stmt
            .query_map(params![&entry.blob_sha256, &entry.language, ver], |row| {
                Ok(ExtractedDeclarationFact {
                    decl_ord: row.get::<_, i64>(0)? as usize,
                    parent_decl_ord: row.get::<_, Option<i64>>(1)?.map(|v| v as usize),
                    name: row.get(2)?,
                    qualified_name: row.get(3)?,
                    kind: row.get(4)?,
                    start_line: row.get::<_, i64>(5)? as usize,
                    end_line: row.get::<_, i64>(6)? as usize,
                    start_col: row.get::<_, i64>(7)? as usize,
                    end_col: row.get::<_, i64>(8)? as usize,
                    is_exported: row.get::<_, i64>(9)? == 1,
                })
            })
            .map_err(|e| format!("query decls: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("collect decls: {e}"))?;

        let imports: Vec<ExtractedImportFact> = imp_stmt
            .query_map(params![&entry.blob_sha256, &entry.language, ver], |row| {
                Ok(ExtractedImportFact {
                    imp_ord: row.get::<_, i64>(0)? as usize,
                    specifier: row.get(1)?,
                    imported_name: row.get(2)?,
                    local_name: row.get(3)?,
                    is_reexport: row.get::<_, i64>(4)? == 1,
                    is_namespace: row.get::<_, i64>(5)? == 1,
                    is_type_only: row.get::<_, i64>(6)? == 1,
                    line: row.get::<_, i64>(7)? as usize,
                })
            })
            .map_err(|e| format!("query imps: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("collect imps: {e}"))?;

        out.push(Some(LoadedBlob {
            blob_sha256: entry.blob_sha256.clone(),
            language: lang,
            line_count: line_count.max(0) as usize,
            oversize: oversize_i == 1,
            parse_errors: parse_errors.max(0) as usize,
            declarations,
            imports,
        }));
    }

    Ok((out, complete))
}

fn load_occurrences_for_entry(
    conn: &Connection,
    entry: &ManifestEntryInput,
) -> Result<Vec<ExtractedOccurrenceFact>, String> {
    let mut occ_stmt = conn
        .prepare_cached(
            "SELECT occ_ord, enclosing_decl_ord, callee_name, receiver_name, kind, line, col
             FROM blob_occurrences
             WHERE blob_sha256 = ?1 AND language = ?2 AND extractor_version = ?3
             ORDER BY occ_ord ASC",
        )
        .map_err(|e| format!("prepare occ stmt: {e}"))?;
    let ver = EXTRACTION_VERSION as i64;
    let rows = occ_stmt
        .query_map(params![&entry.blob_sha256, &entry.language, ver], |row| {
            Ok(ExtractedOccurrenceFact {
                occ_ord: row.get::<_, i64>(0)? as usize,
                enclosing_decl_ord: row.get::<_, Option<i64>>(1)?.map(|v| v as usize),
                callee_name: row.get(2)?,
                receiver_name: row.get(3)?,
                kind: row.get(4)?,
                line: row.get::<_, i64>(5)? as usize,
                col: row.get::<_, i64>(6)? as usize,
            })
        })
        .map_err(|e| format!("query occs: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("collect occs: {e}"))?;
    Ok(rows)
}

struct L2Graph {
    path_to_idx: HashMap<String, usize>,
    decls_by_file: Vec<Vec<ResolvedDecl>>,
    top_level_by_file: Vec<Vec<usize>>,
    intra_edges_by_file: Vec<Vec<IntraEdgeOut>>,
    outgoing_by_id: HashMap<String, Vec<SymbolEdge>>,
    decl_by_id: HashMap<String, (usize, usize)>,
    unresolved_field_calls: HashMap<String, HashSet<String>>,
    cross_edges: Vec<CallEdgeFactOut>,
}

fn build_l2_graph(
    conn: &Connection,
    entries: &[ManifestEntryInput],
    blobs: &[Option<LoadedBlob>],
    module_index: &ModuleIndex,
    runtime_builtins: &HashSet<String>,
    collect_all_edges: bool,
    occurrence_filter: OccurrenceFilter<'_>,
) -> Result<L2Graph, String> {
    let n = entries.len();
    let mut path_to_idx = HashMap::with_capacity(n);
    let mut decls_by_file: Vec<Vec<ResolvedDecl>> = Vec::with_capacity(n);
    let mut top_level_by_file: Vec<Vec<usize>> = Vec::with_capacity(n);
    let mut decl_by_id: HashMap<String, (usize, usize)> = HashMap::new();

    for (file_idx, entry) in entries.iter().enumerate() {
        path_to_idx.insert(entry.path.clone(), file_idx);
        let Some(blob) = blobs[file_idx].as_ref() else {
            decls_by_file.push(Vec::new());
            top_level_by_file.push(Vec::new());
            continue;
        };
        let mut by_ord: HashMap<usize, usize> = HashMap::with_capacity(blob.declarations.len());
        for (i, d) in blob.declarations.iter().enumerate() {
            by_ord.insert(d.decl_ord, i);
        }
        let mut file_nodes = Vec::with_capacity(blob.declarations.len());
        for (i, d) in blob.declarations.iter().enumerate() {
            let mut cur_idx = i;
            let mut seen = HashSet::new();
            seen.insert(d.decl_ord);
            while let Some(pord) = blob.declarations[cur_idx].parent_decl_ord {
                if seen.contains(&pord) {
                    break;
                }
                if let Some(&pidx) = by_ord.get(&pord) {
                    seen.insert(pord);
                    cur_idx = pidx;
                } else {
                    break;
                }
            }
            let root_decl = &blob.declarations[cur_idx];
            let root_key = if !root_decl.qualified_name.is_empty() {
                root_decl.qualified_name.clone()
            } else {
                root_decl.name.clone()
            };
            let id = format!("sym:{}#{}:{}", entry.path, d.decl_ord, d.qualified_name);
            decl_by_id.insert(id.clone(), (file_idx, i));
            file_nodes.push(ResolvedDecl {
                id,
                path: entry.path.clone(),
                decl_ord: d.decl_ord,
                parent_decl_ord: d.parent_decl_ord,
                root_symbol_key: root_key,
                name: d.name.clone(),
                qualified_name: d.qualified_name.clone(),
                kind: d.kind.clone(),
                start_line: d.start_line,
                end_line: d.end_line,
                is_exported: d.is_exported,
            });
        }
        let mut top_indices: Vec<usize> = file_nodes
            .iter()
            .enumerate()
            .filter(|(_, d)| d.parent_decl_ord.is_none())
            .map(|(i, _)| i)
            .collect();
        top_indices.sort_by(|&a, &b| {
            file_nodes[a]
                .start_line
                .cmp(&file_nodes[b].start_line)
                .then_with(|| cmp_utf16(&file_nodes[a].root_symbol_key, &file_nodes[b].root_symbol_key))
        });
        decls_by_file.push(file_nodes);
        top_level_by_file.push(top_indices);
    }

    fn lookup_export_in_file(
        file_path: &str,
        exported_name: &str,
        depth: usize,
        visited: &mut HashSet<String>,
        path_to_idx: &HashMap<String, usize>,
        blobs: &[Option<LoadedBlob>],
        decls_by_file: &[Vec<ResolvedDecl>],
        module_index: &ModuleIndex,
    ) -> ExportLookup {
        if depth > MAX_REEXPORT_DEPTH {
            return ExportLookup::Unknown;
        }
        let visit_key = format!("{file_path}#{exported_name}");
        if !visited.insert(visit_key) {
            return ExportLookup::NotFound;
        }
        let Some(&file_idx) = path_to_idx.get(file_path) else {
            return ExportLookup::Unknown;
        };
        let Some(blob) = blobs[file_idx].as_ref() else {
            return ExportLookup::Unknown;
        };
        if blob.oversize || blob.parse_errors > 0 {
            return ExportLookup::Unknown;
        }
        let decls = &decls_by_file[file_idx];
        let mut direct_match: Option<usize> = None;
        for (i, d) in decls.iter().enumerate() {
            if d.parent_decl_ord.is_none() && d.is_exported && d.name == exported_name {
                if direct_match.is_some() {
                    return ExportLookup::Ambiguous;
                }
                direct_match = Some(i);
            }
        }
        if let Some(di) = direct_match {
            return ExportLookup::Resolved(file_idx, di);
        }

        // Explicit named re-exports
        for imp in &blob.imports {
            if !imp.is_reexport {
                continue;
            }
            if !imp.is_namespace && imp.imported_name.as_deref() != Some("*") {
                let exposed_as = imp
                    .local_name
                    .as_deref()
                    .or(imp.imported_name.as_deref());
                if exposed_as != Some(exported_name) {
                    continue;
                }
                let targets = module_index.resolve_import(
                    file_path,
                    blob.language,
                    &imp.specifier,
                    imp.imported_name.as_deref(),
                );
                if targets.is_empty() {
                    return ExportLookup::Unknown;
                }
                let target_sym = imp.imported_name.as_deref().unwrap_or(exported_name);
                let mut resolved_nodes: Vec<(usize, usize)> = Vec::new();
                let mut saw_unknown = false;
                for t in &targets {
                    let mut branch_visited = visited.clone();
                    match lookup_export_in_file(
                        t,
                        target_sym,
                        depth + 1,
                        &mut branch_visited,
                        path_to_idx,
                        blobs,
                        decls_by_file,
                        module_index,
                    ) {
                        ExportLookup::NotFound => {}
                        ExportLookup::Ambiguous => return ExportLookup::Ambiguous,
                        ExportLookup::Unknown => saw_unknown = true,
                        ExportLookup::Resolved(fi, di) => resolved_nodes.push((fi, di)),
                    }
                }
                if saw_unknown {
                    return ExportLookup::Unknown;
                }
                if resolved_nodes.len() == 1 {
                    return ExportLookup::Resolved(resolved_nodes[0].0, resolved_nodes[0].1);
                }
                if resolved_nodes.len() > 1 {
                    return ExportLookup::Ambiguous;
                }
            }
        }

        // Wildcard re-exports
        let mut wildcard_candidates: HashMap<String, (usize, usize)> = HashMap::new();
        for imp in &blob.imports {
            if !imp.is_reexport {
                continue;
            }
            let is_wild = imp.imported_name.as_deref() == Some("*")
                || (imp.is_namespace
                    && matches!(imp.local_name.as_deref(), None | Some("*")));
            if !is_wild {
                continue;
            }
            if imp.is_namespace
                && imp
                    .local_name
                    .as_deref()
                    .is_some_and(|ln| ln != "*" && ln == exported_name)
            {
                continue;
            }
            let targets =
                module_index.resolve_import(file_path, blob.language, &imp.specifier, Some("*"));
            for t in &targets {
                let mut branch_visited = visited.clone();
                match lookup_export_in_file(
                    t,
                    exported_name,
                    depth + 1,
                    &mut branch_visited,
                    path_to_idx,
                    blobs,
                    decls_by_file,
                    module_index,
                ) {
                    ExportLookup::Ambiguous => return ExportLookup::Ambiguous,
                    ExportLookup::Resolved(fi, di) => {
                        let id = decls_by_file[fi][di].id.clone();
                        wildcard_candidates.insert(id, (fi, di));
                    }
                    _ => {}
                }
            }
        }
        if wildcard_candidates.len() > 1 {
            return ExportLookup::Ambiguous;
        }
        if let Some(&(fi, di)) = wildcard_candidates.values().next() {
            return ExportLookup::Resolved(fi, di);
        }
        ExportLookup::NotFound
    }

    let lookup_across = |targets: &[String], symbol_name: &str| -> Option<(usize, usize)> {
        if targets.is_empty() {
            return None;
        }
        let mut found: HashMap<String, (usize, usize)> = HashMap::new();
        for t in targets {
            let mut visited = HashSet::new();
            match lookup_export_in_file(
                t,
                symbol_name,
                0,
                &mut visited,
                &path_to_idx,
                blobs,
                &decls_by_file,
                module_index,
            ) {
                ExportLookup::Ambiguous | ExportLookup::Unknown => return None,
                ExportLookup::Resolved(fi, di) => {
                    let id = decls_by_file[fi][di].id.clone();
                    found.insert(id, (fi, di));
                }
                ExportLookup::NotFound => {}
            }
        }
        if found.len() == 1 {
            found.values().next().copied()
        } else {
            None
        }
    };

    let mut intra_edges_by_file: Vec<Vec<IntraEdgeOut>> = Vec::with_capacity(n);
    let mut outgoing_by_id: HashMap<String, Vec<SymbolEdge>> = HashMap::new();
    let mut unresolved_field_calls: HashMap<String, HashSet<String>> = HashMap::new();
    let mut cross_edges: Vec<CallEdgeFactOut> = Vec::new();
    let mut seen_cross_keys: HashSet<String> = HashSet::new();

    let resolved_decl_file_indices: Option<HashSet<usize>> = match occurrence_filter {
        OccurrenceFilter::DeclIds(ids) => {
            let mut set = HashSet::new();
            for id in ids {
                if let Some(&(fi, _)) = decl_by_id.get(id) {
                    set.insert(fi);
                }
            }
            Some(set)
        }
        _ => None,
    };

    for (file_idx, entry) in entries.iter().enumerate() {
        let Some(blob) = blobs[file_idx].as_ref() else {
            intra_edges_by_file.push(Vec::new());
            continue;
        };
        let file_decls = &decls_by_file[file_idx];
        let want_occs = match occurrence_filter {
            OccurrenceFilter::All => true,
            OccurrenceFilter::Paths(filter) => filter.contains(&entry.path),
            OccurrenceFilter::DeclIds(_) => resolved_decl_file_indices
                .as_ref()
                .is_some_and(|set| set.contains(&file_idx)),
        };
        if !want_occs || blob.oversize || blob.parse_errors > 0 || file_decls.is_empty() {
            intra_edges_by_file.push(Vec::new());
            continue;
        }
        // Stream occurrences one file at a time so full-repo occurrences never accumulate in RAM.
        let file_occurrences = load_occurrences_for_entry(conn, entry)?;
        if file_occurrences.is_empty() {
            intra_edges_by_file.push(Vec::new());
            continue;
        }

        let mut decl_idx_by_ord: HashMap<usize, usize> = HashMap::with_capacity(file_decls.len());
        for (i, d) in file_decls.iter().enumerate() {
            decl_idx_by_ord.insert(d.decl_ord, i);
        }

        let mut direct_import_by_local: HashMap<&str, Vec<(&str, &str, bool)>> = HashMap::new();
        let mut ns_import_by_local: HashMap<&str, Vec<&str>> = HashMap::new();

        for imp in &blob.imports {
            if imp.is_reexport && blob.language != CodeFactsLanguage::Rust {
                continue;
            }
            if imp.is_namespace || (imp.imported_name.is_none() && imp.local_name.is_some()) {
                if let Some(alias) = imp.local_name.as_deref() {
                    ns_import_by_local
                        .entry(alias)
                        .or_default()
                        .push(&imp.specifier);
                }
                continue;
            }
            if blob.language == CodeFactsLanguage::Go
                && imp.imported_name.is_none()
                && imp.local_name.is_none()
            {
                let default_alias = posix_basename(&imp.specifier);
                if !default_alias.is_empty() && default_alias != "." && default_alias != "_" {
                    ns_import_by_local
                        .entry(default_alias)
                        .or_default()
                        .push(&imp.specifier);
                }
                continue;
            }
            if let Some(local) = imp.local_name.as_deref() {
                let imported = imp.imported_name.as_deref().unwrap_or(local);
                direct_import_by_local
                    .entry(local)
                    .or_default()
                    .push((&imp.specifier, imported, imp.is_type_only));
            }
        }

        let mut intra_map: HashSet<(String, String)> = HashSet::new();

        for occ in &file_occurrences {
            let Some(enclosing_ord) = occ.enclosing_decl_ord else {
                continue;
            };
            let Some(&src_di) = decl_idx_by_ord.get(&enclosing_ord) else {
                continue;
            };
            let source_decl = &file_decls[src_di];
            if occ.kind == "calls"
                && occ
                    .receiver_name
                    .as_deref()
                    .is_some_and(|r| r.starts_with("this."))
            {
                unresolved_field_calls
                    .entry(source_decl.id.clone())
                    .or_default()
                    .insert(occ.callee_name.clone());
                continue;
            }

            let mut resolved_target: Option<(usize, usize)> = None;

            // 1. Intra-file resolution
            if occ.receiver_name.is_none() {
                let mut scope_ord: Option<usize> = Some(source_decl.decl_ord);
                let mut visited_scopes = HashSet::new();
                loop {
                    let mut single: Option<usize> = None;
                    let mut multi = false;
                    for (i, d) in file_decls.iter().enumerate() {
                        if d.parent_decl_ord == scope_ord && d.name == occ.callee_name {
                            if single.is_some() {
                                multi = true;
                                break;
                            }
                            single = Some(i);
                        }
                    }
                    if !multi && single.is_some() {
                        resolved_target = Some((file_idx, single.unwrap()));
                        break;
                    }
                    if multi || scope_ord.is_none() {
                        break;
                    }
                    let cur = scope_ord.unwrap();
                    if !visited_scopes.insert(cur) {
                        break;
                    }
                    scope_ord = decl_idx_by_ord
                        .get(&cur)
                        .and_then(|&idx| file_decls[idx].parent_decl_ord);
                }
            } else {
                let recv = occ.receiver_name.as_deref().unwrap();
                if is_self_receiver(recv) || recv == source_decl.root_symbol_key {
                    let mut single = None;
                    let mut multi = false;
                    for (i, d) in file_decls.iter().enumerate() {
                        if d.root_symbol_key == source_decl.root_symbol_key
                            && d.name == occ.callee_name
                        {
                            if single.is_some() {
                                multi = true;
                                break;
                            }
                            single = Some(i);
                        }
                    }
                    if !multi {
                        if let Some(di) = single {
                            resolved_target = Some((file_idx, di));
                        }
                    }
                } else {
                    let mut owner_single = None;
                    let mut owner_multi = false;
                    for (i, d) in file_decls.iter().enumerate() {
                        if d.parent_decl_ord.is_none() && d.name == recv {
                            if owner_single.is_some() {
                                owner_multi = true;
                                break;
                            }
                            owner_single = Some(i);
                        }
                    }
                    if !owner_multi {
                        if let Some(oi) = owner_single {
                            let owner = &file_decls[oi];
                            let mut dm_single = None;
                            let mut dm_count = 0usize;
                            for (i, d) in file_decls.iter().enumerate() {
                                if d.parent_decl_ord == Some(owner.decl_ord)
                                    && d.name == occ.callee_name
                                {
                                    dm_single = Some(i);
                                    dm_count += 1;
                                }
                            }
                            if dm_count == 1 {
                                resolved_target = Some((file_idx, dm_single.unwrap()));
                            } else if dm_count == 0 {
                                let mut cm_single = None;
                                let mut cm_count = 0usize;
                                for (i, d) in file_decls.iter().enumerate() {
                                    if d.root_symbol_key == owner.root_symbol_key
                                        && d.name == occ.callee_name
                                        && d.decl_ord != owner.decl_ord
                                    {
                                        cm_single = Some(i);
                                        cm_count += 1;
                                    }
                                }
                                if cm_count == 1 {
                                    resolved_target = Some((file_idx, cm_single.unwrap()));
                                }
                            }
                        }
                    }
                }
            }

            // 2. Cross-file direct import or Go sibling package
            if resolved_target.is_none() && occ.receiver_name.is_none() {
                if let Some(bindings) = direct_import_by_local.get(occ.callee_name.as_str()) {
                    if bindings.len() == 1 {
                        let (spec, imported, _) = bindings[0];
                        let target_paths = module_index.resolve_import(
                            &entry.path,
                            blob.language,
                            spec,
                            Some(imported),
                        );
                        resolved_target = lookup_across(&target_paths, imported);
                    }
                } else if blob.language == CodeFactsLanguage::Go {
                    let dn = posix_dirname(&entry.path);
                    let pkg_dir = if dn == "." { "" } else { dn };
                    if let Some(sibs) = module_index.go_files_by_dir.get(pkg_dir) {
                        let mut matches = Vec::new();
                        for sib in sibs {
                            if sib == &entry.path {
                                continue;
                            }
                            let Some(&sfi) = path_to_idx.get(sib) else {
                                continue;
                            };
                            let Some(sblob) = blobs[sfi].as_ref() else {
                                continue;
                            };
                            if sblob.oversize || sblob.parse_errors > 0 {
                                continue;
                            }
                            for (di, d) in decls_by_file[sfi].iter().enumerate() {
                                if d.parent_decl_ord.is_none() && d.name == occ.callee_name {
                                    matches.push((sfi, di));
                                }
                            }
                        }
                        if matches.len() == 1 {
                            resolved_target = Some(matches[0]);
                        }
                    }
                }
            }

            // 3. Cross-file namespace / module / Rust path / imported owner receiver
            if resolved_target.is_none() {
                if let Some(recv) = occ.receiver_name.as_deref() {
                    if !is_self_receiver(recv) {
                        if let Some(ns_specs) = ns_import_by_local.get(recv) {
                            if ns_specs.len() == 1 {
                                let target_paths = module_index.resolve_import(
                                    &entry.path,
                                    blob.language,
                                    ns_specs[0],
                                    Some(&occ.callee_name),
                                );
                                resolved_target = lookup_across(&target_paths, &occ.callee_name);
                            }
                        } else if blob.language == CodeFactsLanguage::Rust && recv.contains("::") {
                            let target_paths = module_index.resolve_rust(&entry.path, recv);
                            resolved_target = lookup_across(&target_paths, &occ.callee_name);
                        } else if let Some(direct_recv) = direct_import_by_local.get(recv) {
                            if direct_recv.len() == 1 {
                                let (spec, imported, is_type_only) = direct_recv[0];
                                let target_paths = module_index.resolve_import(
                                    &entry.path,
                                    blob.language,
                                    spec,
                                    Some(imported),
                                );
                                let owner_decl = lookup_across(&target_paths, imported);
                                if let Some((ofi, odi)) = owner_decl {
                                    let owner = &decls_by_file[ofi][odi];
                                    let owner_decls = &decls_by_file[ofi];
                                    let mut dm_single = None;
                                    let mut dm_count = 0usize;
                                    for (i, d) in owner_decls.iter().enumerate() {
                                        if d.parent_decl_ord == Some(owner.decl_ord)
                                            && d.name == occ.callee_name
                                        {
                                            dm_single = Some(i);
                                            dm_count += 1;
                                        }
                                    }
                                    if dm_count == 1 {
                                        resolved_target = Some((ofi, dm_single.unwrap()));
                                    } else if dm_count == 0 {
                                        let mut cm_single = None;
                                        let mut cm_count = 0usize;
                                        for (i, d) in owner_decls.iter().enumerate() {
                                            if d.root_symbol_key == owner.root_symbol_key
                                                && d.name == occ.callee_name
                                                && d.decl_ord != owner.decl_ord
                                            {
                                                cm_single = Some(i);
                                                cm_count += 1;
                                            }
                                        }
                                        if cm_count == 1 {
                                            resolved_target = Some((ofi, cm_single.unwrap()));
                                        }
                                    }
                                }
                                let ts_js = matches!(
                                    blob.language,
                                    CodeFactsLanguage::Typescript
                                        | CodeFactsLanguage::Tsx
                                        | CodeFactsLanguage::Javascript
                                );
                                if resolved_target.is_none()
                                    && ts_js
                                    && occ.kind == "calls"
                                    && !is_type_only
                                {
                                    if let Some((ofi, odi)) = owner_decl {
                                        let okind = decls_by_file[ofi][odi].kind.as_str();
                                        if okind == "constant" || okind == "variable" {
                                            resolved_target = Some((ofi, odi));
                                        }
                                    }
                                }
                                if resolved_target.is_none() && !ts_js {
                                    if let Some(sub_hit) =
                                        lookup_across(&target_paths, &occ.callee_name)
                                    {
                                        resolved_target = Some(sub_hit);
                                    } else if target_paths.len() == 1 {
                                        if let Some(&tfi) = path_to_idx.get(&target_paths[0]) {
                                            let mut sm_single = None;
                                            let mut sm_count = 0usize;
                                            for (i, d) in decls_by_file[tfi].iter().enumerate() {
                                                if d.root_symbol_key == imported
                                                    && d.name == occ.callee_name
                                                {
                                                    sm_single = Some(i);
                                                    sm_count += 1;
                                                }
                                            }
                                            if sm_count == 1 {
                                                resolved_target = Some((tfi, sm_single.unwrap()));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let Some((tfi, tdi)) = resolved_target else {
                continue;
            };
            let target_decl = &decls_by_file[tfi][tdi];

            if !collect_all_edges {
                outgoing_by_id
                    .entry(source_decl.id.clone())
                    .or_default()
                    .push(SymbolEdge {
                        to_id: target_decl.id.clone(),
                        to_path: target_decl.path.clone(),
                        kind: occ.kind.clone(),
                        line: occ.line,
                    });
                continue;
            }

            if tfi == file_idx {
                if source_decl.root_symbol_key != target_decl.root_symbol_key {
                    let (left, right) = if cmp_utf16(
                        &source_decl.root_symbol_key,
                        &target_decl.root_symbol_key,
                    ) != Ordering::Greater
                    {
                        (
                            source_decl.root_symbol_key.clone(),
                            target_decl.root_symbol_key.clone(),
                        )
                    } else {
                        (
                            target_decl.root_symbol_key.clone(),
                            source_decl.root_symbol_key.clone(),
                        )
                    };
                    intra_map.insert((left, right));
                }
            } else {
                let has_explicit_import = direct_import_by_local.contains_key(occ.callee_name.as_str())
                    || occ.receiver_name.as_deref().is_some_and(|r| {
                        ns_import_by_local.contains_key(r) || direct_import_by_local.contains_key(r)
                    });
                if runtime_builtins.contains(&target_decl.name) && !has_explicit_import {
                    continue;
                }
                let from_symbol = if !source_decl.qualified_name.is_empty() {
                    &source_decl.qualified_name
                } else {
                    &source_decl.name
                };
                let to_symbol = if !target_decl.qualified_name.is_empty() {
                    &target_decl.qualified_name
                } else {
                    &target_decl.name
                };
                let cross_key = format!(
                    "{}\0{}\0{}\0{}\0{}",
                    entry.path, target_decl.path, from_symbol, to_symbol, occ.kind
                );
                if seen_cross_keys.insert(cross_key) {
                    cross_edges.push(CallEdgeFactOut {
                        from_path: entry.path.clone(),
                        to_path: target_decl.path.clone(),
                        from_symbol: from_symbol.to_string(),
                        to_symbol: to_symbol.to_string(),
                        kind: occ.kind.clone(),
                    });
                }
            }
        }

        let mut intra_sorted: Vec<(String, String)> = intra_map.into_iter().collect();
        intra_sorted.sort_by(|a, b| cmp_utf16(&a.0, &b.0).then_with(|| cmp_utf16(&a.1, &b.1)));
        intra_edges_by_file.push(
            intra_sorted
                .into_iter()
                .map(|(from, to)| IntraEdgeOut { from, to })
                .collect(),
        );
    }

    if collect_all_edges {
        cross_edges.sort_by(|a, b| {
            cmp_utf16(&a.from_path, &b.from_path)
                .then_with(|| cmp_utf16(&a.to_path, &b.to_path))
                .then_with(|| cmp_utf16(&a.from_symbol, &b.from_symbol))
                .then_with(|| cmp_utf16(&a.to_symbol, &b.to_symbol))
                .then_with(|| cmp_utf16(&a.kind, &b.kind))
        });
    }

    Ok(L2Graph {
        path_to_idx,
        decls_by_file,
        top_level_by_file,
        intra_edges_by_file,
        outgoing_by_id,
        decl_by_id,
        unresolved_field_calls,
        cross_edges,
    })
}

fn collect_contained_ids(file_decls: &[ResolvedDecl], root_ord: usize) -> Vec<String> {
    let mut children_by_parent: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, d) in file_decls.iter().enumerate() {
        if let Some(p) = d.parent_decl_ord {
            children_by_parent.entry(p).or_default().push(i);
        }
    }
    let mut out = Vec::new();
    let mut seen_ords = HashSet::new();
    seen_ords.insert(root_ord);
    let mut stack = vec![root_ord];
    while let Some(cur) = stack.pop() {
        if let Some(children) = children_by_parent.get(&cur) {
            for &ci in children {
                let ord = file_decls[ci].decl_ord;
                if seen_ords.insert(ord) {
                    out.push(file_decls[ci].id.clone());
                    stack.push(ord);
                }
            }
        }
    }
    out
}

pub fn run_l2_query(req: L2QueryRequest) -> Result<serde_json::Value, String> {
    match req {
        L2QueryRequest::StructuralFacts {
            database_path,
            entries,
            module_index,
            tracked_paths,
            call_edge_limit,
            runtime_builtin_call_names,
        } => {
            let conn = open_readonly_sqlite(&database_path)?;
            let (blobs, complete) = load_blob_headers_decls_imports(&conn, &entries)?;
            let mod_idx = ModuleIndex::from_input(module_index);
            let builtins: HashSet<String> = runtime_builtin_call_names.into_iter().collect();
            let graph = build_l2_graph(&conn, &entries, &blobs, &mod_idx, &builtins, true, OccurrenceFilter::All)?;

            let mut indexed_files = Vec::new();
            let mut indexed_path_set = HashSet::new();
            for (i, entry) in entries.iter().enumerate() {
                if let Some(blob) = blobs[i].as_ref() {
                    if blob.oversize {
                        continue;
                    }
                    indexed_path_set.insert(entry.path.clone());
                    indexed_files.push(IndexedFileOut {
                        path: entry.path.clone(),
                        content_hash: blob.blob_sha256.clone(),
                        node_count: blob.declarations.len() + blob.imports.len(),
                        errors: blob.parse_errors,
                    });
                }
            }

            let mut query_paths: Vec<String> = tracked_paths
                .into_iter()
                .filter(|p| indexed_path_set.contains(p))
                .collect();
            query_paths.sort_by(|a, b| cmp_utf16(a, b));
            query_paths.dedup();
            let query_set: HashSet<String> = query_paths.iter().cloned().collect();

            let mut scoped_edges: Vec<CallEdgeFactOut> = graph
                .cross_edges
                .into_iter()
                .filter(|e| query_set.contains(&e.from_path) && query_set.contains(&e.to_path))
                .collect();
            let limit = call_edge_limit.max(1);
            let call_edge_limit_exceeded = scoped_edges.len() > limit;
            if call_edge_limit_exceeded {
                scoped_edges.truncate(limit);
            }
            let call_edge_count = scoped_edges.len();

            let mut file_structures = Vec::with_capacity(query_paths.len());
            for path in &query_paths {
                let Some(&fi) = graph.path_to_idx.get(path) else {
                    continue;
                };
                let Some(blob) = blobs[fi].as_ref() else {
                    continue;
                };
                let top_indices = &graph.top_level_by_file[fi];
                let mut max_end = 0usize;
                let mut top_symbols = Vec::with_capacity(top_indices.len());
                for &ti in top_indices {
                    let node = &graph.decls_by_file[fi][ti];
                    max_end = max_end.max(node.end_line);
                    top_symbols.push(TopLevelSymbolOut {
                        name: node.name.clone(),
                        qualified_name: if node.qualified_name.is_empty() {
                            node.name.clone()
                        } else {
                            node.qualified_name.clone()
                        },
                        kind: node.kind.clone(),
                        start_line: node.start_line,
                        end_line: node.end_line,
                        is_exported: node.is_exported,
                    });
                }
                file_structures.push(FileStructureOut {
                    path: path.clone(),
                    line_count: blob.line_count.max(max_end),
                    top_level_symbols: top_symbols,
                    intra_file_edges: graph.intra_edges_by_file[fi]
                        .iter()
                        .map(|e| IntraEdgeOut {
                            from: e.from.clone(),
                            to: e.to.clone(),
                        })
                        .collect(),
                });
            }

            let resp = StructuralFactsOut {
                complete,
                call_edges: scoped_edges,
                call_edge_count,
                call_edge_limit: limit,
                call_edge_limit_exceeded,
                file_structures,
                indexed_files,
            };
            serde_json::to_value(resp).map_err(|e| format!("serialize structural facts: {e}"))
        }

        L2QueryRequest::SelectorEvidence {
            database_path,
            entries,
            module_index,
            selectors,
            runtime_builtin_call_names,
        } => {
            let conn = open_readonly_sqlite(&database_path)?;
            let occ_filter: HashSet<String> = selectors
                .iter()
                .map(|s| s.source_path.clone())
                .collect();
            let (blobs, complete) = load_blob_headers_decls_imports(&conn, &entries)?;
            let mod_idx = ModuleIndex::from_input(module_index);
            let builtins: HashSet<String> = runtime_builtin_call_names.into_iter().collect();
            let graph = build_l2_graph(
                &conn,
                &entries,
                &blobs,
                &mod_idx,
                &builtins,
                false,
                OccurrenceFilter::Paths(&occ_filter),
            )?;

            let mut out = Vec::with_capacity(selectors.len());
            for sel in selectors {
                let entry_decls: &[ResolvedDecl] = graph
                    .path_to_idx
                    .get(&sel.source_path)
                    .map(|&fi| graph.decls_by_file[fi].as_slice())
                    .unwrap_or(&[]);
                let sources: Vec<&ResolvedDecl> = entry_decls
                    .iter()
                    .filter(|d| d.name == sel.source_symbol)
                    .collect();
                let sink_count = graph
                    .path_to_idx
                    .get(&sel.sink_path)
                    .map(|&fi| {
                        graph.decls_by_file[fi]
                            .iter()
                            .filter(|d| d.name == sel.sink_symbol)
                            .count()
                    })
                    .unwrap_or(0);

                let mut body_ids = Vec::new();
                for s in &sources {
                    body_ids.push(s.id.clone());
                    body_ids.extend(collect_contained_ids(entry_decls, s.decl_ord));
                }

                let mut calls: Vec<(&SymbolEdge, &ResolvedDecl)> = Vec::new();
                let mut refs: Vec<(&SymbolEdge, &ResolvedDecl)> = Vec::new();
                for bid in &body_ids {
                    if let Some(edges) = graph.outgoing_by_id.get(bid) {
                        for edge in edges {
                            if edge.to_path == sel.sink_path {
                                if let Some(&(tfi, tdi)) = graph.decl_by_id.get(&edge.to_id) {
                                    let target = &graph.decls_by_file[tfi][tdi];
                                    if target.name == sel.sink_symbol {
                                        if edge.kind == "calls" {
                                            calls.push((edge, target));
                                        } else {
                                            refs.push((edge, target));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                let references = if calls.is_empty() { refs } else { Vec::new() };
                let sink_identities: HashSet<&str> =
                    calls.iter().map(|(_, t)| t.id.as_str()).collect();
                let ambiguous =
                    sources.len() > 1 || sink_count > 1 || sink_identities.len() > 1;
                let truncated = calls.is_empty()
                    && body_ids.iter().any(|id| {
                        graph
                            .unresolved_field_calls
                            .get(id)
                            .is_some_and(|set| set.contains(&sel.sink_symbol))
                    });

                let to_sites = |items: &[(&SymbolEdge, &ResolvedDecl)]| -> Vec<SelectorSiteOut> {
                    let mut lines: Vec<usize> = items.iter().map(|(e, _)| e.line).collect();
                    lines.sort_unstable();
                    lines.dedup();
                    lines
                        .into_iter()
                        .map(|line| SelectorSiteOut {
                            path: sel.source_path.clone(),
                            line,
                        })
                        .collect()
                };

                out.push(SelectorEvidenceOut {
                    node_id: sel.node_id,
                    entrypoint_id: sel.entrypoint_id,
                    source_path: sel.source_path.clone(),
                    source_symbol: sel.source_symbol,
                    sink_id: sel.sink_id,
                    sink_path: sel.sink_path,
                    sink_symbol: sel.sink_symbol,
                    matched: !ambiguous && sink_identities.len() == 1,
                    ambiguous,
                    truncated,
                    call_sites: to_sites(&calls),
                    reference_sites: to_sites(&references),
                });
            }

            let resp = SelectorEvidenceResponseOut {
                complete,
                selector_evidence: out,
            };
            serde_json::to_value(resp).map_err(|e| format!("serialize selector evidence: {e}"))
        }

        L2QueryRequest::Callees {
            database_path,
            entries,
            module_index,
            ids,
            runtime_builtin_call_names,
        } => {
            let conn = open_readonly_sqlite(&database_path)?;
            let (blobs, _complete) = load_blob_headers_decls_imports(&conn, &entries)?;
            let mod_idx = ModuleIndex::from_input(module_index);
            let builtins: HashSet<String> = runtime_builtin_call_names.into_iter().collect();
            let requested_ids: HashSet<String> = ids.iter().cloned().collect();
            let graph = build_l2_graph(
                &conn,
                &entries,
                &blobs,
                &mod_idx,
                &builtins,
                false,
                OccurrenceFilter::DeclIds(&requested_ids),
            )?;

            let mut callees: HashMap<String, Vec<CalleeOut>> = HashMap::new();
            for id in ids {
                let Some(edges) = graph.outgoing_by_id.get(&id) else {
                    continue;
                };
                if edges.is_empty() {
                    continue;
                }
                let mut by_target: Vec<(String, CalleeOut)> = Vec::new();
                let mut target_pos: HashMap<String, usize> = HashMap::new();
                for edge in edges {
                    let Some(&(tfi, tdi)) = graph.decl_by_id.get(&edge.to_id) else {
                        continue;
                    };
                    let target = &graph.decls_by_file[tfi][tdi];
                    let target_file_decls = &graph.decls_by_file[tfi];
                    let mut container_kinds = Vec::new();
                    let mut parent_ord = target.parent_decl_ord;
                    let mut seen = HashSet::new();
                    while let Some(pord) = parent_ord {
                        if !seen.insert(pord) {
                            break;
                        }
                        if let Some(parent) = target_file_decls.iter().find(|d| d.decl_ord == pord)
                        {
                            container_kinds.push(parent.kind.clone());
                            parent_ord = parent.parent_decl_ord;
                        } else {
                            break;
                        }
                    }
                    let item = CalleeOut {
                        id: target.id.clone(),
                        kind: target.kind.clone(),
                        path: target.path.clone(),
                        name: target.name.clone(),
                        qualified_name: target.qualified_name.clone(),
                        start_line: target.start_line,
                        end_line: target.end_line,
                        container_kinds,
                    };
                    if let Some(&pos) = target_pos.get(&target.id) {
                        by_target[pos].1 = item;
                    } else {
                        target_pos.insert(target.id.clone(), by_target.len());
                        by_target.push((target.id.clone(), item));
                    }
                }
                if !by_target.is_empty() {
                    callees.insert(id, by_target.into_iter().map(|(_, v)| v).collect());
                }
            }
            let resp = CalleesResponseOut { callees };
            serde_json::to_value(resp).map_err(|e| format!("serialize callees: {e}"))
        }
    }
}
