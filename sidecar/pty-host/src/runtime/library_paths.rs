// Read the effective R library search order only at a completed main prompt.
// This fixed base-environment call never evaluates user-supplied console text.
use crate::protocol::OutputSink;
use std::ffi::{c_char, c_int, c_void};
use std::sync::{Mutex, OnceLock};

type Sexp = *mut c_void;
type WithErrorHandler = unsafe extern "C" fn(
    unsafe extern "C" fn(*mut c_void) -> Sexp, *mut c_void,
    unsafe extern "C" fn(Sexp, *mut c_void) -> Sexp, *mut c_void,
) -> Sexp;

#[derive(Clone, Copy)]
#[repr(C)]
// Keep the layout in sync with RlpApi in r_api_guard.c.
pub(crate) struct LibraryPathsApi {
    pub install: unsafe extern "C" fn(*const c_char) -> Sexp,
    pub lang1: unsafe extern "C" fn(Sexp) -> Sexp,
    pub eval: unsafe extern "C" fn(Sexp, Sexp) -> Sexp,
    pub protect: unsafe extern "C" fn(Sexp) -> Sexp,
    pub unprotect: unsafe extern "C" fn(c_int),
    pub length: unsafe extern "C" fn(Sexp) -> c_int,
    pub is_string: unsafe extern "C" fn(Sexp) -> c_int,
    pub string_elt: unsafe extern "C" fn(Sexp, isize) -> Sexp,
    pub translate_utf8: unsafe extern "C" fn(Sexp) -> *const c_char,
    pub top_level_exec: unsafe extern "C" fn(unsafe extern "C" fn(*mut c_void), *mut c_void) -> c_int,
    pub base_env: usize,
    pub vmax_get: unsafe extern "C" fn() -> *mut c_void,
    pub vmax_set: unsafe extern "C" fn(*const c_void),
    pub with_error_handler: WithErrorHandler,
    pub jump_to_toplevel: unsafe extern "C" fn(),
    pub nil: usize,
}

extern "C" {
    fn rlp_read(api: *const LibraryPathsApi, bytes: *mut u8, capacity: usize,
        lengths: *mut usize, max_paths: usize, count: *mut usize) -> c_int;
}

const MAX_PATHS: usize = 256;
// Leave room for the count and every length prefix in the 128 KiB control frame.
const MAX_PATH_BYTES: usize = 128 * 1024 - 4 * (MAX_PATHS + 1);

impl LibraryPathsApi {
    // Must run on R's main thread, never while R is evaluating a submission.
    fn read(self) -> Option<Vec<String>> {
        // All buffers live outside the C-only R error boundary. No transient
        // R string pointer or partially read snapshot escapes it.
        let mut bytes = vec![0u8; MAX_PATH_BYTES];
        let mut lengths = [0usize; MAX_PATHS];
        let mut count = 0;
        let ok = unsafe {
            rlp_read(&self, bytes.as_mut_ptr(), bytes.len(),
                lengths.as_mut_ptr(), lengths.len(), &mut count)
        };
        if ok == 0 { return None; }
        let lengths = lengths.get(..count)?;
        let mut paths = Vec::with_capacity(count);
        let mut offset = 0usize;
        let mut utf8_bytes = 0usize;
        for &length in lengths {
            let end = offset.checked_add(length)?;
            let value = String::from_utf8_lossy(bytes.get(offset..end)?).into_owned();
            utf8_bytes = utf8_bytes.checked_add(value.len())?;
            // Lossy conversion can expand invalid bytes. Bound the actual
            // UTF-8 payload as well as the raw native copy.
            if utf8_bytes > MAX_PATH_BYTES { return None; }
            paths.push(value);
            offset = end;
        }
        Some(paths)
    }
}

#[derive(Default)]
struct Snapshot {
    paths: Option<Vec<String>>,
}

impl Snapshot {
    fn update(&mut self, paths: Vec<String>) -> bool {
        if self.paths.as_ref() == Some(&paths) {
            return false;
        }
        self.paths = Some(paths);
        true
    }
}

static SNAPSHOT: OnceLock<Mutex<Snapshot>> = OnceLock::new();

fn snapshot() -> &'static Mutex<Snapshot> {
    SNAPSHOT.get_or_init(|| Mutex::new(Snapshot::default()))
}

pub(crate) fn publish_if_changed(api: LibraryPathsApi, output: &OutputSink) {
    let Some(paths) = api.read() else { return };
    let changed = snapshot().lock().map(|mut current| current.update(paths.clone())).unwrap_or(false);
    if changed {
        let _ = output.emit_library_paths(&paths);
    }
}

// The R reader cannot run from the socket thread. Replay the last completed
// main-prompt snapshot to reconnecting clients, including during a busy session.
pub(crate) fn publish_latest(output: &OutputSink) {
    let paths = snapshot().lock().ok().and_then(|current| current.paths.clone());
    if let Some(paths) = paths {
        let _ = output.emit_library_paths(&paths);
    }
}

#[cfg(test)]
mod tests {
    use super::Snapshot;

    extern "C" {
        fn rlp_test_error_and_recovery() -> std::ffi::c_int;
        fn r_api_test_feature_isolation() -> std::ffi::c_int;
    }

    #[test]
    fn library_path_errors_and_interrupts_stay_inside_c_and_recover() {
        assert_eq!(unsafe { rlp_test_error_and_recovery() }, 1);
    }

    #[test]
    fn library_path_failures_leave_member_inspection_state_untouched() {
        assert_eq!(unsafe { r_api_test_feature_isolation() }, 1);
    }

    #[test]
    fn tracks_add_remove_reorder_and_unchanged_paths() {
        let mut snapshot = Snapshot::default();
        let base = vec!["/base".to_string(), "/site".to_string()];
        assert!(snapshot.update(base.clone()));
        assert!(!snapshot.update(base.clone()));
        assert!(snapshot.update(vec!["/extra".into(), "/base".into(), "/site".into()]));
        assert!(snapshot.update(vec!["/base".into(), "/extra".into(), "/site".into()]));
        assert!(snapshot.update(base.clone()));
        assert!(!snapshot.update(base));
    }
}
