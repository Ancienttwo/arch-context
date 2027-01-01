pub mod l2_graph;
pub mod other_langs;
pub mod parser;
pub mod sqlite_store;
pub mod ts_js;
pub mod types;

use serde::Serialize;
use std::ffi::{CStr, CString};
use std::os::raw::c_char;

use crate::l2_graph::{run_l2_query, L2QueryRequest};
use crate::parser::extract_blob_facts_bytes;
use crate::sqlite_store::{index_blobs_to_sqlite, IndexBlobsRequest};
use crate::types::CodeFactsLanguage;

pub const KERNEL_ABI_VERSION: &str = "archctx-kernel-v1";

#[derive(Serialize)]
#[serde(untagged)]
enum KernelEnvelope<T: Serialize> {
    Ok { ok: bool, data: T },
    Err { ok: bool, error: String },
}

#[no_mangle]
pub extern "C" fn archctx_kernel_version() -> *const c_char {
    static VERSION: &[u8] = b"archctx-kernel-v1\0";
    VERSION.as_ptr() as *const c_char
}

#[no_mangle]
pub unsafe extern "C" fn archctx_kernel_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(CString::from_raw(ptr));
    }
}

pub fn into_c_string_ptr(s: String) -> *mut c_char {
    match CString::new(s) {
        Ok(c) => c.into_raw(),
        Err(_) => CString::new("{\"ok\":false,\"error\":\"interior NUL byte in kernel output\"}")
            .unwrap()
            .into_raw(),
    }
}

pub unsafe fn read_c_str<'a>(ptr: *const c_char) -> Result<&'a str, &'static str> {
    if ptr.is_null() {
        return Err("null pointer argument");
    }
    CStr::from_ptr(ptr)
        .to_str()
        .map_err(|_| "invalid UTF-8 argument")
}

fn serialize_result<T: Serialize>(res: Result<T, String>) -> *mut c_char {
    let encoded = match res {
        Ok(data) => serde_json::to_string(&KernelEnvelope::Ok { ok: true, data }),
        Err(error) => serde_json::to_string(&KernelEnvelope::<()>::Err { ok: false, error }),
    };
    into_c_string_ptr(
        encoded.unwrap_or_else(|e| format!("{{\"ok\":false,\"error\":{:?}}}", e.to_string())),
    )
}

#[no_mangle]
pub unsafe extern "C" fn archctx_kernel_extract_blob(
    language_ptr: *const c_char,
    source_ptr: *const u8,
    source_len: usize,
    strip_bom: u8,
) -> *mut c_char {
    let language_str = match read_c_str(language_ptr) {
        Ok(s) => s,
        Err(e) => return serialize_result::<()>(Err(e.to_string())),
    };
    let Some(language) = CodeFactsLanguage::from_str(language_str) else {
        return serialize_result::<()>(Err(format!("unsupported language: {}", language_str)));
    };
    let bytes = if source_len == 0 {
        &[]
    } else if source_ptr.is_null() {
        return serialize_result::<()>(Err("null source pointer".to_string()));
    } else {
        std::slice::from_raw_parts(source_ptr, source_len)
    };
    serialize_result(extract_blob_facts_bytes(language, bytes, strip_bom != 0))
}

#[no_mangle]
pub unsafe extern "C" fn archctx_kernel_index_blobs_sqlite(req_ptr: *const c_char) -> *mut c_char {
    let req_str = match read_c_str(req_ptr) {
        Ok(s) => s,
        Err(e) => return serialize_result::<()>(Err(e.to_string())),
    };
    let req: IndexBlobsRequest = match serde_json::from_str(req_str) {
        Ok(r) => r,
        Err(e) => return serialize_result::<()>(Err(format!("invalid index request JSON: {e}"))),
    };
    serialize_result(index_blobs_to_sqlite(req))
}

#[no_mangle]
pub unsafe extern "C" fn archctx_kernel_query_l2(req_ptr: *const c_char) -> *mut c_char {
    let req_str = match read_c_str(req_ptr) {
        Ok(s) => s,
        Err(e) => return serialize_result::<()>(Err(e.to_string())),
    };
    let req: L2QueryRequest = match serde_json::from_str(req_str) {
        Ok(r) => r,
        Err(e) => return serialize_result::<()>(Err(format!("invalid L2 query JSON: {e}"))),
    };
    serialize_result(run_l2_query(req))
}
