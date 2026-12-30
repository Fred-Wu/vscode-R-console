use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_int, c_void, CString};
use std::time::Instant;

#[path = "function_source.rs"]
mod function_source;

type Sexp = *mut c_void;
const LIST: c_int = 2;
const CLOSURE: c_int = 3;
const SPECIAL: c_int = 7;
const BUILTIN: c_int = 8;
const ENV: c_int = 4;
const PROMISE: c_int = 5;
const CHAR: c_int = 9;
const LANGUAGE: c_int = 6;
const LOGICAL: c_int = 10;
const INTEGER: c_int = 13;
const REAL: c_int = 14;
const COMPLEX: c_int = 15;
const STRING: c_int = 16;
const DOTS: c_int = 17;
const VECTOR: c_int = 19;
const EXPRESSION: c_int = 20;
const RAW: c_int = 24;
const S4: c_int = 25;
const MAX_DEPTH: usize = 12;
const MAX_NAMES: usize = 1000;
const MAX_NAME_BYTES: usize = 4096;
// Cap native traversal before collecting names or walking indexed pairlists.
const MAX_SCANNED_ENTRIES: usize = 4096;
// Preflight at the same limit as the names we can return: never sort
// thousands of entries only to discard the result.
const MAX_ENV_BINDINGS: c_int = MAX_NAMES as c_int;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Target {
    Dollar,
    // Top-level $ request from a peer that can consume verified dispatch metadata.
    DollarClass,
    Slot,
    Bracket,
    DoubleBracket,
    // Inspect a stored closure's syntax without invoking it.
    FunctionSource,
    // A grouped symbol in call position uses ordinary value lookup.
    FunctionSourceValue,
    // Read only the tags of a stored closure's formals, never defaults/body.
    FunctionArguments,
    // Check a computed receiver's root identity without traversing its value.
    Binding,
    FunctionBinding,
    Workspace,
    // Stored names for a data mask. Only the path to the object has accessors.
    Columns,
    // A computed row selection needs both [ and the final accessor.
    RowDollar,
    RowDoubleBracket,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Step {
    Field(String),
    Slot(String),
    Index(u32),
    NamedIndex(String),
    SliceIndex(u32),
    SliceName(String),
    VariableIndex(String),
    VariableSlice(String),
}

impl Target {
    fn accessor(self) -> &'static str {
        match self {
            Self::Dollar | Self::DollarClass | Self::RowDollar => "$",
            Self::Slot => "@",
            Self::Bracket => "[",
            Self::DoubleBracket | Self::RowDoubleBracket => "[[",
            Self::FunctionSourceValue => "(",
            Self::FunctionSource | Self::FunctionArguments | Self::Binding |
            Self::FunctionBinding | Self::Workspace | Self::Columns => "",
        }
    }
}

impl Step {
    fn accessor(&self) -> &'static str {
        match self {
            Self::Field(_) => "$", Self::Slot(_) => "@",
            Self::SliceIndex(_) | Self::SliceName(_) | Self::VariableSlice(_) => "[",
            _ => "[[",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MemberQuery {
    pub root: String,
    pub steps: Vec<Step>,
    pub target: Target,
    pub utf8_byte_escapes: bool,
    pub search_path: bool,
    pub package_owner: bool,
}

impl MemberQuery {
    pub(crate) fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 6 { return None; }
        // 0x80 requests a native UTF-8 locale check before resolving any name.
        let depth = bytes[1] as usize;
        // Only peers requesting the owner can decode a named package response.
        let package_owner = bytes[0] & 0x20 != 0;
        let search_path = bytes[0] & 0x40 != 0;
        if package_owner && !search_path { return None; }
        let target = match bytes[0] & !0xe0 {
            0 => Target::Dollar,
            1 => Target::Slot,
            2 => Target::Bracket,
            3 => Target::DoubleBracket,
            4 if depth == 0 => Target::FunctionSource,
            5 => Target::FunctionArguments,
            6 if depth == 0 && search_path => Target::Binding,
            7 if depth == 0 && bytes[0] & 0xc0 == 0x40 => Target::FunctionSourceValue,
            8 if depth == 0 && bytes[0] == 0x68 => Target::FunctionBinding,
            9 if bytes[0] == 0x69 => Target::DollarClass,
            10 if depth == 0 && bytes[0] & 0x80 == 0 => Target::Workspace,
            11 => Target::Columns,
            12 => Target::RowDollar,
            13 => Target::RowDoubleBracket,
            _ => return None,
        };
        if depth > MAX_DEPTH { return None; }
        let mut at = 2;
        let root = read_name(bytes, &mut at)?;
        if target == Target::Workspace && root != ".GlobalEnv" { return None; }
        let mut steps = Vec::with_capacity(depth);
        for _ in 0..depth {
            let kind = *bytes.get(at)?;
            at += 1;
            let step = match kind {
                0 => Step::Field(read_name(bytes, &mut at)?),
                1 => Step::Slot(read_name(bytes, &mut at)?),
                2 => Step::Index(read_index(bytes, &mut at)?),
                3 => Step::NamedIndex(read_name(bytes, &mut at)?),
                4 => Step::SliceIndex(read_index(bytes, &mut at)?),
                5 => Step::SliceName(read_name(bytes, &mut at)?),
                6 => Step::VariableIndex(read_name(bytes, &mut at)?),
                7 => Step::VariableSlice(read_name(bytes, &mut at)?),
                _ => return None,
            };
            steps.push(step);
        }
        if at != bytes.len() { return None; }
        Some(Self { root, steps, target, utf8_byte_escapes: bytes[0] & 0x80 != 0,
            search_path, package_owner })
    }
}

fn read_index(bytes: &[u8], at: &mut usize) -> Option<u32> {
    let value = read_u32(bytes, at)?;
    if value == 0 || value > 100_000 { None } else { Some(value) }
}

fn read_u32(bytes: &[u8], at: &mut usize) -> Option<u32> {
    let end = at.checked_add(4)?;
    let value = u32::from_le_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}

fn read_name(bytes: &[u8], at: &mut usize) -> Option<String> {
    let n = read_u32(bytes, at)? as usize;
    if n == 0 || n > MAX_NAME_BYTES { return None; }
    let end = at.checked_add(n)?;
    let text = std::str::from_utf8(bytes.get(*at..end)?).ok()?;
    if text.contains('\0') { return None; }
    *at = end;
    Some(text.to_owned())
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct InspectorApi {
    install: usize,
    find_var: usize,
    active: usize,
    exists: usize,
    typeof_: usize,
    altrep: usize,
    get_attrib: usize,
    attrib: usize,
    tag: usize,
    cdr: usize,
    car: Option<usize>,
    printname: usize,
    vector_elt: usize,
    xlength: usize,
    string_elt: usize,
    utf8: usize,
    is_s4: usize,
    is_object: usize,
    class_symbol: usize,
    protect: usize,
    unprotect: usize,
    raw_protect: usize,
    raw_unprotect: usize,
    top_level: usize,
    with_error_handler: usize,
    jump_to_toplevel: usize,
    char_ce: usize,
    global_env: usize,
    unbound: usize,
    nil: usize,
    na_string: usize,
    names: usize,
    ls3: Option<usize>,
    ls2: Option<usize>,
    integer_elt: Option<usize>,
    real_elt: Option<usize>,
    envlength: Option<usize>,
    enclosing_env: usize,
    promise_value: usize,
    promise_expression: usize,
    promise_environment: usize,
    empty_env: usize,
    base_namespace: usize,
    base_env: usize,
    namespace_registry: usize,
    utf8_locale: Option<usize>,
    vmaxget: usize,
    vmaxset: usize,
    formals: Option<usize>,
    body: Option<usize>,
    closure_env: Option<usize>,
    logical_elt: Option<usize>,
    is_na: Option<usize>,
}

impl InspectorApi {
    pub(crate) fn supports_function_arguments(&self) -> bool {
        self.formals.is_some()
    }

    pub(crate) fn supports_function_source(&self) -> bool {
        self.formals.is_some() && self.body.is_some() && self.closure_env.is_some() && self.car.is_some() &&
            self.logical_elt.is_some() && self.integer_elt.is_some() && self.real_elt.is_some() && self.is_na.is_some()
    }

    pub(crate) unsafe fn load(mut symbol: impl FnMut(&[u8]) -> Option<usize>) -> Option<Self> {
        Some(Self {
            install: symbol(b"Rf_install\0")?,
            find_var: symbol(b"Rf_findVarInFrame\0")?,
            active: symbol(b"R_BindingIsActive\0")?,
            exists: symbol(b"R_existsVarInFrame\0")?,
            typeof_: symbol(b"TYPEOF\0")?,
            altrep: symbol(b"ALTREP\0")?,
            get_attrib: symbol(b"Rf_getAttrib\0")?,
            attrib: symbol(b"ATTRIB\0")?,
            tag: symbol(b"TAG\0")?,
            cdr: symbol(b"CDR\0")?,
            car: symbol(b"CAR\0"),
            printname: symbol(b"PRINTNAME\0")?,
            vector_elt: symbol(b"VECTOR_ELT\0")?,
            xlength: symbol(b"XLENGTH\0")?,
            string_elt: symbol(b"STRING_ELT\0")?,
            utf8: symbol(b"Rf_translateCharUTF8\0")?,
            is_s4: symbol(b"Rf_isS4\0")?,
            is_object: symbol(b"Rf_isObject\0")?,
            class_symbol: symbol(b"R_ClassSymbol\0")?,
            // The C guard retains objects across R_ToplevelExec callbacks
            // with R_PreserveObject, not a cross-callback PROTECT stack entry.
            protect: symbol(b"R_PreserveObject\0")?,
            unprotect: symbol(b"R_ReleaseObject\0")?,
            raw_protect: symbol(b"Rf_protect\0")?,
            raw_unprotect: symbol(b"Rf_unprotect\0")?,
            top_level: symbol(b"R_ToplevelExec\0")?,
            with_error_handler: symbol(b"R_withCallingErrorHandler\0")?,
            jump_to_toplevel: symbol(b"Rf_jump_to_toplevel\0")?,
            char_ce: symbol(b"Rf_getCharCE\0")?,
            global_env: symbol(b"R_GlobalEnv\0")?,
            unbound: symbol(b"R_UnboundValue\0")?,
            nil: symbol(b"R_NilValue\0")?,
            na_string: symbol(b"R_NaString\0")?,
            names: symbol(b"R_NamesSymbol\0")?,
            ls3: symbol(b"R_lsInternal3\0"),
            ls2: symbol(b"R_lsInternal\0"),
            integer_elt: symbol(b"INTEGER_ELT\0"),
            real_elt: symbol(b"REAL_ELT\0"),
            envlength: symbol(b"Rf_envlength\0"),
            enclosing_env: symbol(b"ENCLOS\0")?,
            promise_value: symbol(b"PRVALUE\0")?,
            promise_expression: symbol(b"R_PromiseExpr\0")?,
            promise_environment: symbol(b"PRENV\0")?,
            empty_env: symbol(b"R_EmptyEnv\0")?,
            base_namespace: symbol(b"R_BaseNamespace\0")?,
            base_env: symbol(b"R_BaseEnv\0")?,
            namespace_registry: symbol(b"R_NamespaceRegistry\0")?,
            utf8_locale: symbol(b"utf8locale\0"),
            // Required for bounded copies of R_alloc-backed UTF-8 translations.
            vmaxget: symbol(b"vmaxget\0")?,
            vmaxset: symbol(b"vmaxset\0")?,
            // Stored syntax access only. R_ClosureExpr also exposes byte-compiled source.
            formals: symbol(b"R_ClosureFormals\0").or_else(|| symbol(b"FORMALS\0")),
            body: symbol(b"R_ClosureExpr\0"),
            closure_env: symbol(b"R_ClosureEnv\0").or_else(|| symbol(b"CLOENV\0")),
            logical_elt: symbol(b"LOGICAL_ELT\0"),
            is_na: symbol(b"R_IsNA\0"),
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Inspection {
    Available(Members),
    // Rows hold name, storage type, a signature for functions, then the class vector.
    Workspace { search: Vec<String>, globals: Option<Vec<Vec<String>>> },
    NotCallable,
    PackageBinding(Option<String>),
    Opaque,
    FunctionSource(String),
    FunctionArguments(Vec<String>),
    Suppressed(Suppression),
    Unavailable,
}

enum RootBinding {
    Missing,
    NotCallable,
    Stored(Sexp),
    Package(Sexp, String),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Members {
    pub(crate) names: Vec<String>,
    pub(crate) kinds: Vec<u8>,
    // A bounded suggestion list cannot prove that a virtual method is unshadowed.
    truncated: bool,
    // 0 = ordinary, 1 = data.frame, 2 = data.table, 3 = multi-column data.frame.
    pub(crate) bracket_kind: u8,
    // The root is absent, rather than a stored object with zero members.
    pub(crate) root_missing: bool,
    // Namespace, version, installation path and ordered class vector for a registered $ accessor.
    pub(crate) dollar_class: Vec<String>,
    pub(crate) dispatch_index: u8,
    // Indices into names. Kind 1 carries bound formals, kind 0 an ordered class vector.
    pub(crate) field_metadata: Vec<(u32, Vec<String>)>,
}

impl Members {
    fn empty() -> Self {
        Self { names: Vec::new(), kinds: Vec::new(), truncated: false, bracket_kind: 0, root_missing: false,
            dollar_class: Vec::new(), dispatch_index: 0, field_metadata: Vec::new() }
    }

    fn missing() -> Self {
        Self { root_missing: true, ..Self::empty() }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Suppression {
    ActiveBinding,
    DeferredBinding,
    UnsafeDispatch,
    UnsafeAltRep,
    UnsafeEnvironment,
    InspectionLimit,
}

#[derive(Clone, Copy)]
enum View {
    Object(Sexp),
    Slice { source: Sexp, index: usize },
    // A row selection retains the column schema, but has no stored values.
    Rows(Sexp),
}

// R API calls are guarded by a C-only callback. R errors/interrupts use
// non-local jumps and must never cross Rust frames.
const RMG_INSTALL: c_int = 0;
const RMG_FIND: c_int = 1;
const RMG_EXISTS: c_int = 2;
const RMG_ACTIVE: c_int = 3;
const RMG_TYPEOF: c_int = 4;
const RMG_ALTREP: c_int = 5;
const RMG_ATTRIB: c_int = 6;
const RMG_GET_ATTRIB: c_int = 7;
const RMG_TAG: c_int = 8;
const RMG_CAR: c_int = 9;
const RMG_CDR: c_int = 10;
const RMG_PRINTNAME: c_int = 11;
const RMG_VECTOR_ELT: c_int = 12;
const RMG_XLENGTH: c_int = 13;
const RMG_STRING_ELT: c_int = 14;
const RMG_UTF8: c_int = 15;
const RMG_IS_S4: c_int = 16;
const RMG_IS_OBJECT: c_int = 17;
const RMG_PROTECT: c_int = 18;
const RMG_UNPROTECT: c_int = 19;
const RMG_LS3: c_int = 20;
const RMG_LS2: c_int = 21;
const RMG_INTEGER_ELT: c_int = 22;
const RMG_REAL_ELT: c_int = 23;
const RMG_ENVLENGTH: c_int = 24;
const RMG_ENCLOS: c_int = 28;
const RMG_PRVALUE: c_int = 29;
const RMG_PREXPR: c_int = 30;
const RMG_PRENV: c_int = 31;
const RMG_FORMALS: c_int = 32;
const RMG_BODY: c_int = 33;
const RMG_LOGICAL_ELT: c_int = 34;
const RMG_IS_NA: c_int = 35;
const RMG_CLOSURE_ENV: c_int = 36;

unsafe extern "C" {
    fn rmg_begin(toplevel: usize, funcs: *const usize, count: usize,
        raw_protect: usize, raw_unprotect: usize,
        with_error_handler: usize, jump_to_toplevel: usize, nil: Sexp);
    fn rmg_call(method: c_int, a: usize, b: usize, c: usize, out: *mut u64) -> c_int;
    fn rmg_end() -> c_int;
    #[cfg(test)]
    fn rmg_test_error_and_recovery() -> c_int;
    #[cfg(test)]
    fn rmg_test_enumeration_protection() -> c_int;
    #[cfg(test)]
    fn rmg_test_utf8_copy_and_transient_cleanup() -> c_int;
}

unsafe fn guarded(method: c_int, a: usize, b: usize, c: usize) -> u64 {
    let mut result = 0_u64;
    let _ = rmg_call(method, a, b, c, &mut result);
    result
}

unsafe extern "C" fn guard_install(s: *const c_char) -> Sexp {
    guarded(RMG_INSTALL, s as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_find(a: Sexp, b: Sexp) -> Sexp {
    guarded(RMG_FIND, a as usize, b as usize, 0) as usize as Sexp
}
unsafe extern "C" fn guard_exists(a: Sexp, b: Sexp) -> c_int {
    guarded(RMG_EXISTS, a as usize, b as usize, 0) as u32 as c_int
}
unsafe extern "C" fn guard_active(a: Sexp, b: Sexp) -> c_int {
    guarded(RMG_ACTIVE, a as usize, b as usize, 0) as u32 as c_int
}
unsafe extern "C" fn guard_typeof(a: Sexp) -> c_int {
    guarded(RMG_TYPEOF, a as usize, 0, 0) as u32 as c_int
}
unsafe extern "C" fn guard_altrep(a: Sexp) -> c_int {
    guarded(RMG_ALTREP, a as usize, 0, 0) as u32 as c_int
}
unsafe extern "C" fn guard_attrib(a: Sexp) -> Sexp {
    guarded(RMG_ATTRIB, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_get_attrib(a: Sexp, b: Sexp) -> Sexp {
    guarded(RMG_GET_ATTRIB, a as usize, b as usize, 0) as usize as Sexp
}
unsafe extern "C" fn guard_tag(a: Sexp) -> Sexp {
    guarded(RMG_TAG, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_car(a: Sexp) -> Sexp {
    guarded(RMG_CAR, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_cdr(a: Sexp) -> Sexp {
    guarded(RMG_CDR, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_printname(a: Sexp) -> Sexp {
    guarded(RMG_PRINTNAME, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_vector_elt(a: Sexp, i: isize) -> Sexp {
    guarded(RMG_VECTOR_ELT, a as usize, i as usize, 0) as usize as Sexp
}
unsafe extern "C" fn guard_xlength(a: Sexp) -> isize {
    guarded(RMG_XLENGTH, a as usize, 0, 0) as usize as isize
}
unsafe extern "C" fn guard_string_elt(a: Sexp, i: isize) -> Sexp {
    guarded(RMG_STRING_ELT, a as usize, i as usize, 0) as usize as Sexp
}
unsafe fn guard_utf8_copy(a: Sexp, buffer: &mut [u8]) -> Option<usize> {
    // A zero result means failure or a translation exceeding the buffer.
    let copied = guarded(RMG_UTF8, a as usize, buffer.as_mut_ptr() as usize, buffer.len());
    if copied == 0 || copied as usize > buffer.len() { None }
    else { Some(copied as usize - 1) }
}
unsafe extern "C" fn guard_is_s4(a: Sexp) -> c_int {
    guarded(RMG_IS_S4, a as usize, 0, 0) as u32 as c_int
}
unsafe extern "C" fn guard_is_object(a: Sexp) -> c_int {
    guarded(RMG_IS_OBJECT, a as usize, 0, 0) as u32 as c_int
}
unsafe extern "C" fn guard_protect(a: Sexp) -> Sexp {
    guarded(RMG_PROTECT, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_unprotect(count: c_int) {
    let _ = guarded(RMG_UNPROTECT, count as usize, 0, 0);
}
unsafe extern "C" fn guard_ls3(a: Sexp, b: c_int, c: c_int) -> Sexp {
    guarded(RMG_LS3, a as usize, b as usize, c as usize) as usize as Sexp
}
unsafe extern "C" fn guard_ls2(a: Sexp, b: c_int) -> Sexp {
    guarded(RMG_LS2, a as usize, b as usize, 0) as usize as Sexp
}
unsafe extern "C" fn guard_integer_elt(a: Sexp, i: isize) -> c_int {
    guarded(RMG_INTEGER_ELT, a as usize, i as usize, 0) as u32 as c_int
}
unsafe extern "C" fn guard_real_elt(a: Sexp, i: isize) -> f64 {
    f64::from_bits(guarded(RMG_REAL_ELT, a as usize, i as usize, 0))
}
unsafe extern "C" fn guard_envlength(a: Sexp) -> c_int {
    guarded(RMG_ENVLENGTH, a as usize, 0, 0) as u32 as c_int
}
unsafe extern "C" fn guard_enclosing_env(a: Sexp) -> Sexp {
    guarded(RMG_ENCLOS, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_promise_value(a: Sexp) -> Sexp {
    guarded(RMG_PRVALUE, a as usize, 0, 0) as usize as Sexp
}

unsafe extern "C" fn guard_promise_expression(a: Sexp) -> Sexp {
    guarded(RMG_PREXPR, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_promise_environment(a: Sexp) -> Sexp {
    guarded(RMG_PRENV, a as usize, 0, 0) as usize as Sexp
}

unsafe extern "C" fn guard_formals(a: Sexp) -> Sexp {
    guarded(RMG_FORMALS, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_closure_env(a: Sexp) -> Sexp {
    guarded(RMG_CLOSURE_ENV, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_body(a: Sexp) -> Sexp {
    guarded(RMG_BODY, a as usize, 0, 0) as usize as Sexp
}
unsafe extern "C" fn guard_logical_elt(a: Sexp, index: isize) -> c_int {
    guarded(RMG_LOGICAL_ELT, a as usize, index as usize, 0) as c_int
}
unsafe extern "C" fn guard_is_na(value: f64) -> bool {
    guarded(RMG_IS_NA, value.to_bits() as usize, 0, 0) != 0
}

unsafe fn begin_inspection_guard(api: InspectorApi) {
    let funcs: [usize; 37] = [
        api.install, api.find_var, api.exists, api.active, api.typeof_,
        api.altrep, api.attrib, api.get_attrib, api.tag,
        api.car.unwrap_or(0), api.cdr, api.printname, api.vector_elt,
        api.xlength, api.string_elt, api.utf8, api.is_s4, api.is_object,
        api.protect, api.unprotect, api.ls3.unwrap_or(0), api.ls2.unwrap_or(0),
        api.integer_elt.unwrap_or(0), api.real_elt.unwrap_or(0),
        api.envlength.unwrap_or(0), api.vmaxget, api.vmaxset,
        api.char_ce, api.enclosing_env, api.promise_value, api.promise_expression, api.promise_environment,
        api.formals.unwrap_or(0), api.body.unwrap_or(0), api.logical_elt.unwrap_or(0), api.is_na.unwrap_or(0), api.closure_env.unwrap_or(0),
    ];
    rmg_begin(api.top_level, funcs.as_ptr(), funcs.len(),
        api.raw_protect, api.raw_unprotect,
        api.with_error_handler, api.jump_to_toplevel, *(api.nil as *const Sexp));
}

type Unary = unsafe extern "C" fn(Sexp) -> Sexp;
type Test = unsafe extern "C" fn(Sexp) -> c_int;
type Find = unsafe extern "C" fn(Sexp, Sexp) -> Sexp;
type Install = unsafe extern "C" fn(*const c_char) -> Sexp;
type Attrib = unsafe extern "C" fn(Sexp, Sexp) -> Sexp;
type Element = unsafe extern "C" fn(Sexp, isize) -> Sexp;
type Size = unsafe extern "C" fn(Sexp) -> isize;
type Utf8 = unsafe fn(Sexp, &mut [u8]) -> Option<usize>;
type Unprotect = unsafe extern "C" fn(c_int);

struct Native {
    install: Install,
    find: Find,
    exists: unsafe extern "C" fn(Sexp, Sexp) -> c_int,
    active: unsafe extern "C" fn(Sexp, Sexp) -> c_int,
    type_of: Test,
    altrep: Test,
    attrib: Unary,
    get_attrib: Attrib,
    tag: Unary,
    car: Option<Unary>,
    cdr: Unary,
    printname: Unary,
    vector_elt: Element,
    xlength: Size,
    string_elt: Element,
    utf8: Utf8,
    is_s4: Test,
    is_object: Test,
    protect: Unary,
    unprotect: Unprotect,
    ls3: Option<unsafe extern "C" fn(Sexp, c_int, c_int) -> Sexp>,
    ls2: Option<unsafe extern "C" fn(Sexp, c_int) -> Sexp>,
    integer_elt: Option<unsafe extern "C" fn(Sexp, isize) -> c_int>,
    real_elt: Option<unsafe extern "C" fn(Sexp, isize) -> f64>,
    envlength: Option<unsafe extern "C" fn(Sexp) -> c_int>,
    enclosing_env: Unary,
    promise_value: Unary,
    promise_expression: Unary,
    promise_environment: Unary,
    empty_env: Sexp,
    base_namespace: Sexp,
    base_env: Sexp,
    namespace_registry: Sexp,
    global: Sexp,
    nil: Sexp,
    na_string: Sexp,
    unbound: Sexp,
    names: Sexp,
    class: Sexp,
    deadline: Instant,
    formals: Option<Unary>,
    body: Option<Unary>,
    closure_env: Option<Unary>,
    logical_elt: Option<unsafe extern "C" fn(Sexp, isize) -> c_int>,
    is_na: Option<unsafe extern "C" fn(f64) -> bool>,
}

impl Native {
    // The request carries the host's existing TTL. Check it during bounded
    // traversal, without timers, extra R calls or interrupting submitted code.
    fn check_deadline(&self) -> Result<(), Suppression> {
        if Instant::now() >= self.deadline {
            Err(Suppression::InspectionLimit)
        } else {
            Ok(())
        }
    }

    unsafe fn new(api: InspectorApi, deadline: Instant) -> Option<Self> {
        let global = *(api.global_env as *const Sexp);
        let nil = *(api.nil as *const Sexp);
        if global.is_null() || nil.is_null() { return None; }
        Some(Self {
            install: guard_install,
            find: guard_find,
            exists: guard_exists,
            active: guard_active,
            type_of: guard_typeof,
            altrep: guard_altrep,
            attrib: guard_attrib,
            get_attrib: guard_get_attrib,
            tag: guard_tag,
            car: api.car.map(|_| guard_car as _),
            cdr: guard_cdr,
            printname: guard_printname,
            vector_elt: guard_vector_elt,
            xlength: guard_xlength,
            string_elt: guard_string_elt,
            utf8: guard_utf8_copy,
            is_s4: guard_is_s4,
            is_object: guard_is_object,
            protect: guard_protect,
            unprotect: guard_unprotect,
            ls3: api.ls3.map(|_| guard_ls3 as _),
            ls2: api.ls2.map(|_| guard_ls2 as _),
            integer_elt: api.integer_elt.map(|_| guard_integer_elt as _),
            real_elt: api.real_elt.map(|_| guard_real_elt as _),
            envlength: api.envlength.map(|_| guard_envlength as _),
            enclosing_env: guard_enclosing_env,
            promise_value: guard_promise_value,
            promise_expression: guard_promise_expression,
            promise_environment: guard_promise_environment,
            empty_env: *(api.empty_env as *const Sexp),
            base_namespace: *(api.base_namespace as *const Sexp),
            base_env: *(api.base_env as *const Sexp),
            namespace_registry: *(api.namespace_registry as *const Sexp),
            global,
            nil,
            na_string: *(api.na_string as *const Sexp),
            unbound: *(api.unbound as *const Sexp),
            names: *(api.names as *const Sexp),
            class: *(api.class_symbol as *const Sexp),
            deadline,
            formals: api.formals.map(|_| guard_formals as _),
            body: api.body.map(|_| guard_body as _),
            closure_env: api.closure_env.map(|_| guard_closure_env as _),
            logical_elt: api.logical_elt.map(|_| guard_logical_elt as _),
            is_na: api.is_na.map(|_| guard_is_na as _),
        })
    }

    unsafe fn symbol(&self, name: &str) -> Option<Sexp> {
        let name = CString::new(name).ok()?;
        Some((self.install)(name.as_ptr()))
    }

    unsafe fn text(&self, value: Sexp) -> Option<String> {
        // NA_STRING prints as "NA", but is never a literal member name or
        // character selector. Preserve that distinction before translation.
        if value.is_null() || value == self.nil || value == self.na_string || (self.type_of)(value) != CHAR {
            return None;
        }
        // XLENGTH on CHARSXP gives its stored byte length. Check before UTF-8
        // translation, which otherwise allocates for arbitrarily long names
        // on the R thread even if the name is discarded afterwards.
        let stored_bytes = (self.xlength)(value);
        if stored_bytes < 0 || stored_bytes as usize > MAX_NAME_BYTES {
            return None;
        }
        // R_alloc memory from re-encoding is reset inside the C callback.
        // The bytes have already been copied to a Rust-owned buffer.
        let mut buffer = [0u8; MAX_NAME_BYTES + 1];
        let count = (self.utf8)(value, &mut buffer)?;
        if count > MAX_NAME_BYTES { return None; }
        // Names are lookup identities, not display-only text. Replacing invalid
        // bytes with U+FFFD could alias a different, valid member or selector.
        std::str::from_utf8(&buffer[..count]).ok().map(str::to_owned)
    }

    unsafe fn classes(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        self.check_deadline()?;
        let class = (self.get_attrib)(value, self.class);
        if class == self.nil { return Ok(Vec::new()); }
        if (self.type_of)(class) != STRING { return Ok(Vec::new()); }
        if (self.altrep)(class) != 0 { return Err(Suppression::UnsafeAltRep); }
        let size = (self.xlength)(class);
        if size < 0 || size > 128 { return Err(Suppression::UnsafeDispatch); }
        let mut names = Vec::new();
        for index in 0..size {
            if index % 32 == 0 { self.check_deadline()?; }
            names.push(self.text((self.string_elt)(class, index))
                .ok_or(Suppression::UnsafeDispatch)?);
        }
        Ok(names)
    }

    unsafe fn custom_database(&self, env: Sexp) -> Result<bool, Suppression> {
        Ok(self.classes(env)?.iter().any(|class| class == "UserDefinedDatabase"))
    }

    unsafe fn is_s7(&self, value: Sexp) -> Result<bool, Suppression> {
        Ok(self.classes(value)?.iter().any(|class| class == "S7_object") ||
            (self.get_attrib)(value, self.symbol("_S7_class").ok_or(Suppression::UnsafeDispatch)?) != self.nil)
    }

    unsafe fn ordinary_dispatch(&self, value: Sexp, accessor: &str) -> Result<bool, Suppression> {
        if accessor.is_empty() || (self.is_s4)(value) != 0 { return Ok(false); }
        if (self.is_object)(value) == 0 { return Ok(true); }
        let classes = self.classes(value)?;
        // Only the exact built-in storage layouts are eligible for direct
        // element traversal. Other classes may invoke custom accessors.
        let supported = (classes.len() == 1 && classes[0] == "data.frame") ||
            (classes.len() == 2 && classes[0] == "data.table" && classes[1] == "data.frame");
        Ok(supported && self.ordinary_s3_dispatch(value, accessor, true)?)
    }

    unsafe fn stored_binding(&self, env: Sexp, name: &str) -> Result<Option<Sexp>, Suppression> {
        self.check_deadline()?;
        if self.custom_database(env)? { return Err(Suppression::UnsafeEnvironment); }
        let Some(sym) = self.symbol(name) else { return Ok(None); };
        if (self.exists)(env, sym) == 0 { return Ok(None); }
        if (self.active)(sym, env) != 0 { return Err(Suppression::ActiveBinding); }
        let value = (self.find)(env, sym);
        if value.is_null() || value == self.unbound { return Ok(None); }
        Ok(Some(value))
    }

    unsafe fn binding(&self, env: Sexp, name: &str) -> Result<Option<Sexp>, Suppression> {
        let value = self.stored_binding(env, name)?;
        if value.is_some_and(|value| (self.type_of)(value) == PROMISE) {
            return Err(Suppression::DeferredBinding);
        }
        Ok(value)
    }

    // Read only an already-forced value, never force a package/method promise.
    unsafe fn cached_value(&self, value: Sexp) -> Option<Sexp> {
        let value = if (self.type_of)(value) == PROMISE { (self.promise_value)(value) } else { value };
        if value.is_null() || value == self.unbound { None } else { Some(value) }
    }

    unsafe fn attached_namespace(&self, env: Sexp) -> Result<Option<(Sexp, String)>, Suppression> {
        Ok(Some(if env == self.base_env {
            (self.base_namespace, "base".to_owned())
        } else {
            let label = (self.get_attrib)(env, self.symbol("name").ok_or(Suppression::InspectionLimit)?);
            if label == self.nil || (self.type_of)(label) != STRING { return Ok(None); }
            if (self.altrep)(label) != 0 { return Err(Suppression::UnsafeAltRep); }
            if (self.xlength)(label) != 1 { return Ok(None); }
            let Some(label) = self.text((self.string_elt)(label, 0)) else { return Ok(None); };
            let Some(package) = label.strip_prefix("package:") else { return Ok(None); };
            let Some(namespace) = self.stored_binding(self.namespace_registry, package)? else { return Ok(None); };
            if (self.type_of)(namespace) != ENV { return Ok(None); }
            (namespace, package.to_owned())
        }))
    }

    // An attached package and its namespace share stored export bindings,
    // including unforced lazy-load promises. Verify that identity before using
    // installed metadata. An environment's display name alone proves nothing.
    unsafe fn package_binding(&self, env: Sexp, name: &str, raw: Sexp) -> Result<Option<String>, Suppression> {
        let Some((namespace, owner)) = self.attached_namespace(env)? else { return Ok(None); };
        let same = |candidate: Sexp| candidate == raw ||
            self.cached_value(raw).is_some_and(|value| self.cached_value(candidate) == Some(value));
        // Re-exported bindings may live in the namespace's imports chain.
        let mut cursor = namespace;
        for _ in 0..128 {
            self.check_deadline()?;
            if cursor == self.global || cursor == self.empty_env { break; }
            if cursor.is_null() || (self.type_of)(cursor) != ENV { return Err(Suppression::UnsafeEnvironment); }
            if let Some(candidate) = self.stored_binding(cursor, name)? {
                if same(candidate) { return Ok(Some(owner)); }
                break;
            }
            cursor = (self.enclosing_env)(cursor);
        }
        // Lazy datasets are kept in the namespace's separate data environment.
        let Some(info) = self.stored_binding(namespace, ".__NAMESPACE__.")? else { return Ok(None); };
        if (self.type_of)(info) != ENV { return Ok(None); }
        let Some(data) = self.stored_binding(info, "lazydata")? else { return Ok(None); };
        if (self.type_of)(data) != ENV { return Ok(None); }
        Ok(self.stored_binding(data, name)?.is_some_and(same).then_some(owner))
    }

    // Resolve the actual search-path binding without evaluating it. Bare
    // function calls skip ordinary non-callable values; member receivers use
    // ordinary value lookup. Unknown promises and active bindings stop lookup.
    unsafe fn root_binding(&self, query: &MemberQuery) -> Result<RootBinding, Suppression> {
        if !query.search_path {
            return Ok(self.binding(self.global, &query.root)?.map(RootBinding::Stored)
                .unwrap_or(RootBinding::Missing));
        }
        let function_lookup = matches!(query.target, Target::FunctionSource | Target::FunctionBinding) ||
            (query.target == Target::FunctionArguments && query.steps.is_empty());
        let mut env = self.global;
        let mut skipped = false;
        for _ in 0..128 {
            self.check_deadline()?;
            if env == self.empty_env {
                return Ok(if skipped { RootBinding::NotCallable } else { RootBinding::Missing });
            }
            if env.is_null() || (self.type_of)(env) != ENV { return Err(Suppression::UnsafeEnvironment); }
            if let Some(raw) = self.stored_binding(env, &query.root)? {
                let package = if env == self.global { None } else { self.package_binding(env, &query.root, raw)? };
                let value = if package.is_some() { self.cached_value(raw) } else { Some(raw) };
                if let Some(value) = value {
                    let kind = (self.type_of)(value);
                    if kind == PROMISE { return Err(Suppression::DeferredBinding); }
                    if function_lookup && !matches!(kind, CLOSURE | SPECIAL | BUILTIN) {
                        skipped = true;
                        env = (self.enclosing_env)(env);
                        continue;
                    }
                }
                return Ok(match package { Some(owner) => RootBinding::Package(raw, owner), None => RootBinding::Stored(raw) });
            }
            env = (self.enclosing_env)(env);
        }
        Err(Suppression::InspectionLimit)
    }

    // R resolves the function in a call before dispatching on its receiver.
    // Reproduce only the non-evaluating part of that lookup: ordinary
    // non-functions are skipped, forced promises may supply a stored value,
    // and active/unforced bindings stop inspection rather than being invoked.
    unsafe fn stored_function(&self, mut env: Sexp, name: &str) -> Result<Option<Sexp>, Suppression> {
        for _ in 0..128 {
            self.check_deadline()?;
            if env == self.empty_env { return Ok(None); }
            if env.is_null() || (self.type_of)(env) != ENV {
                return Err(Suppression::UnsafeEnvironment);
            }
            if let Some(raw) = self.stored_binding(env, name)? {
                let value = self.cached_value(raw).ok_or(Suppression::DeferredBinding)?;
                if matches!((self.type_of)(value), CLOSURE | SPECIAL | BUILTIN) {
                    return Ok(Some(value));
                }
            }
            env = (self.enclosing_env)(env);
        }
        Err(Suppression::InspectionLimit)
    }

    // This is a query-wide precondition, not an object-type exception. Check
    // every traversal operator AND the requested final accessor before reading
    // the root, so lists, environments, slots, slices and callable metadata
    // cannot accidentally bypass it. S3/storage checks still run afterward.
    unsafe fn validate_accessors(&self, query: &MemberQuery) -> Result<(), Suppression> {
        let mut checked = HashSet::new();
        let rows = matches!(query.target, Target::RowDollar | Target::RowDoubleBracket);
        for accessor in query.steps.iter().map(Step::accessor)
            .chain(rows.then_some("["))
            .chain(std::iter::once(query.target.accessor())) {
            if accessor.is_empty() { continue; }
            if !checked.insert(accessor) { continue; }
            let primitive = self.stored_binding(self.base_namespace, accessor)?
                .and_then(|value| self.cached_value(value))
                .ok_or(Suppression::UnsafeDispatch)?;
            if !matches!((self.type_of)(primitive), SPECIAL | BUILTIN) ||
                self.stored_function(self.global, accessor)? != Some(primitive) {
                return Err(Suppression::UnsafeDispatch);
            }
        }
        Ok(())
    }

    // Only installed methods whose storage semantics we support may dispatch.
    // Match identity against the defining namespace; a same-named method in the
    // search path or S3 registry is not evidence of the installed implementation.
    unsafe fn installed_accessor(&self, class: &str, accessor: &str) -> Result<Option<Sexp>, Suppression> {
        let namespace = match (class, accessor) {
            ("data.frame", "[" | "[[") => self.base_namespace,
            ("data.table", "[") => {
                let Some(value) = self.stored_binding(self.namespace_registry, "data.table")? else {
                    return Ok(None);
                };
                let Some(namespace) = self.cached_value(value) else { return Ok(None); };
                if (self.type_of)(namespace) != ENV { return Ok(None); }
                namespace
            }
            _ => return Ok(None),
        };
        Ok(self.stored_binding(namespace, &format!("{accessor}.{class}"))?
            .map(|value| self.cached_value(value).unwrap_or(value)))
    }

    // registerS3method stores an inert forwarding promise for a method named
    // by string: get(method, envir = home). Recognize only that exact AST and
    // already-forced method/home bindings, and verify get itself resolves to
    // base::get. No promise expression or arbitrary call is evaluated here.
    unsafe fn registered_forwarder(&self, value: Sexp) -> Result<Option<(Sexp, Sexp)>, Suppression> {
        if (self.type_of)(value) != PROMISE { return Ok(None); }
        let Some(car) = self.car else { return Ok(None); };
        let expr = (self.promise_expression)(value);
        if (self.type_of)(expr) != LANGUAGE || Some(car(expr)) != self.symbol("get") { return Ok(None); }
        let first = (self.cdr)(expr);
        if (self.type_of)(first) != LIST || (self.tag)(first) != self.nil ||
            Some(car(first)) != self.symbol("method") { return Ok(None); }
        let second = (self.cdr)(first);
        if (self.type_of)(second) != LIST || Some((self.tag)(second)) != self.symbol("envir") ||
            Some(car(second)) != self.symbol("home") || (self.cdr)(second) != self.nil { return Ok(None); }
        let env = (self.promise_environment)(value);
        if (self.type_of)(env) != ENV { return Ok(None); }
        let cached_binding = |name| -> Result<Option<Sexp>, Suppression> {
            Ok(self.stored_binding(env, name)?.and_then(|value| self.cached_value(value)))
        };
        let (Some(method), Some(home)) = (cached_binding("method")?, cached_binding("home")?) else { return Ok(None); };
        if (self.type_of)(method) != STRING || (self.altrep)(method) != 0 ||
            (self.xlength)(method) != 1 || (self.type_of)(home) != ENV { return Ok(None); }
        let Some(name) = self.text((self.string_elt)(method, 0)) else { return Ok(None); };
        let target = self.stored_binding(home, &name)?
            .map(|value| self.cached_value(value).unwrap_or(value));
        let Some(target) = target else { return Ok(None); };
        let canonical_get = self.stored_binding(self.base_namespace, "get")?
            .and_then(|value| self.cached_value(value));
        let mut cursor = env;
        for _ in 0..128 {
            self.check_deadline()?;
            if cursor == self.empty_env { break; }
            if (self.type_of)(cursor) != ENV { return Ok(None); }
            if let Some(get) = self.stored_binding(cursor, "get")? {
                return Ok((canonical_get.is_some() && self.cached_value(get) == canonical_get)
                    .then_some((home, target)));
            }
            cursor = (self.enclosing_env)(cursor);
        }
        Ok(None)
    }

    // Installed virtual methods require an exact first-class match. Public R6
    // closures carry their own receiver even when the accessor is inherited.
    unsafe fn dollar_class(&self, query: &MemberQuery, root: Sexp, value: Sexp, members: &mut Members)
        -> Result<(), Suppression> {
        let unknown = Suppression::UnsafeDispatch;
        if members.truncated || !matches!((self.type_of)(value), ENV | VECTOR) || (self.is_s4)(value) != 0 ||
            self.stored_binding(self.global, &query.root)? != Some(root) {
            return Err(unknown);
        }
        let classes = self.classes(value)?;
        if classes.is_empty() || classes.iter().any(String::is_empty) { return Err(unknown); }
        let r6 = (self.type_of)(value) == ENV && classes.iter().any(|c| c == "R6");
        for (index, class) in classes.iter().enumerate() {
            if index > 0 && !r6 { break; }
            let Some((owner, version, path)) = self.dollar_owner(class)? else { continue; };
            members.dollar_class = vec![owner, version, path];
            members.dollar_class.extend(classes);
            members.dispatch_index = index as u8;
            self.field_metadata(value, members, r6);
            break;
        }
        Ok(())
    }

    // Capture immediate field classes and bound method formals. No accessor,
    // method body, argument default or nested field is evaluated.
    unsafe fn field_metadata(&self, value: Sexp, members: &mut Members, r6: bool) {
        let mut remaining = 64 * 1024;
        let env = (self.type_of)(value) == ENV;
        let mut pos = 0;
        for (i, name) in members.names.iter().enumerate() {
            if self.check_deadline().is_err() { break; }
            let field = if env {
                self.binding(value, name)
            } else {
                // The names list omits duplicate and invalid entries.
                while pos < MAX_NAMES && self.name_at(value, pos).ok().flatten().as_ref() != Some(name) {
                    if self.check_deadline().is_err() { return; }
                    pos += 1;
                }
                if pos >= MAX_NAMES { break; }
                pos += 1;
                self.item(value, pos - 1)
            };
            let Ok(Some(field)) = field else { continue; };
            if field.is_null() { continue; }
            let metadata = match (self.type_of)(field) {
                CLOSURE if r6 && !name.starts_with('.') => {
                    let Some(enclosing) = self.closure_env else { continue; };
                    let scope = enclosing(field);
                    if scope.is_null() || (self.type_of)(scope) != ENV ||
                        self.binding(scope, "self") != Ok(Some(value)) { continue; }
                    let Ok(formals) = self.function_arguments(field) else { continue; };
                    formals.names
                }
                ENV | VECTOR if (self.is_s4)(field) == 0 && (self.altrep)(field) == 0 => {
                    let Ok(classes) = self.classes(field) else { continue; };
                    if classes.is_empty() || classes.iter().any(String::is_empty) { continue; }
                    classes
                }
                _ => continue,
            };
            let bytes = 8 + metadata.iter().map(|s| s.len() + 4).sum::<usize>();
            if bytes > remaining { continue; }
            remaining -= bytes;
            if (self.type_of)(field) == CLOSURE { members.kinds[i] = 1; }
            members.field_metadata.push((i as u32, metadata));
        }
    }

    // None proves absence on both the search path and the method table.
    // An unknown or masked implementation always returns a suppression.
    unsafe fn dollar_owner(&self, class: &str) -> Result<Option<(String, String, String)>, Suppression> {
        let unknown = Suppression::UnsafeDispatch;
        let method = format!("$.{class}");
        if method.len() > MAX_NAME_BYTES || self.stored_function(self.global, &method)?.is_some() {
            return Err(unknown);
        }
        let registry = self.stored_binding(self.base_namespace, ".__S3MethodsTable__.")?
            .and_then(|obj| self.cached_value(obj)).ok_or(unknown)?;
        if (self.type_of)(registry) != ENV { return Err(unknown); }
        let Some(raw) = self.stored_binding(registry, &method)? else { return Ok(None); };
        let (namespace, target) = if let Some(target) = self.cached_value(raw) {
            if (self.type_of)(target) != CLOSURE { return Err(unknown); }
            ((self.closure_env.ok_or(unknown)?)(target), target)
        } else {
            self.registered_forwarder(raw)?.ok_or(unknown)?
        };
        if namespace.is_null() || (self.type_of)(namespace) != ENV { return Err(unknown); }
        let installed = self.stored_binding(namespace, &method)?.ok_or(unknown)?;
        if self.cached_value(installed).unwrap_or(installed) != target { return Err(unknown); }
        let info = self.binding(namespace, ".__NAMESPACE__.")?.ok_or(unknown)?;
        if (self.type_of)(info) != ENV { return Err(unknown); }
        let spec = self.binding(info, "spec")?.ok_or(unknown)?;
        if (self.type_of)(spec) != STRING || (self.altrep)(spec) != 0 || (self.xlength)(spec) != 2 {
            return Err(unknown);
        }
        let owner = self.text((self.string_elt)(spec, 0)).ok_or(unknown)?;
        let version = self.text((self.string_elt)(spec, 1)).ok_or(unknown)?;
        if owner.is_empty() || version.is_empty() ||
            self.binding(self.namespace_registry, &owner)? != Some(namespace) { return Err(unknown); }
        let path = self.binding(info, "path")?.ok_or(unknown)?;
        if (self.type_of)(path) != STRING || (self.altrep)(path) != 0 || (self.xlength)(path) != 1 {
            return Err(unknown);
        }
        let path = self.text((self.string_elt)(path, 0)).ok_or(unknown)?;
        if path.is_empty() { return Err(unknown); }
        Ok(Some((owner, version, path)))
    }

    unsafe fn ordinary_environment_dispatch(&self, value: Sexp, accessor: &str)
        -> Result<bool, Suppression> {
        self.ordinary_s3_dispatch(value, accessor, false)
    }

    unsafe fn ordinary_s3_dispatch(&self, value: Sexp, accessor: &str, storage: bool)
        -> Result<bool, Suppression> {
        if (self.is_s4)(value) != 0 { return Ok(false); }
        if (self.is_object)(value) == 0 { return Ok(true); }
        let mut classes = self.classes(value)?;
        // An object restored from disk may retain its data.table class
        // without a registered [ method. In that case [ falls through
        // to data.frame and a single subscript selects columns.
        let needs_table_method = storage && accessor == "[" &&
            classes.first().is_some_and(|class| class == "data.table");
        let mut verified = !needs_table_method;
        classes.push("default".into());
        let mut methods = Vec::with_capacity(classes.len());
        for class in classes {
            self.check_deadline()?;
            let method = format!("{accessor}.{class}");
            if method.len() > MAX_NAME_BYTES { return Err(Suppression::InspectionLimit); }
            let symbol = self.symbol(&method).ok_or(Suppression::UnsafeDispatch)?;
            let installed = if storage { self.installed_accessor(&class, accessor)? } else { None };
            methods.push((symbol, installed));
        }
        let mut safe_methods = |env: Sexp| -> Result<bool, Suppression> {
            self.check_deadline()?;
            if env.is_null() || (self.type_of)(env) != ENV {
                return Err(Suppression::UnsafeEnvironment);
            }
            if self.custom_database(env)? { return Err(Suppression::UnsafeEnvironment); }
            for (index, (symbol, installed)) in methods.iter().enumerate() {
                self.check_deadline()?;
                if (self.exists)(env, *symbol) == 0 { continue; }
                // Check active bindings before fetching, and promises before
                // comparing: the inspection must never execute a method loader.
                if installed.is_none() || (self.active)(*symbol, env) != 0 { return Ok(false); }
                let raw = (self.find)(env, *symbol);
                let candidate = self.cached_value(raw).unwrap_or(raw);
                if Some(candidate) != *installed && self.registered_forwarder(raw)?.map(|(_, target)| target) != *installed {
                    return Ok(false);
                }
                if index == 0 { verified = true; }
            }
            Ok(true)
        };
        let mut env = self.global;
        let mut depth = 0;
        while env != self.empty_env {
            if depth >= 128 { return Err(Suppression::InspectionLimit); }
            if !safe_methods(env)? { return Ok(false); }
            env = (self.enclosing_env)(env);
            depth += 1;
        }
        if let Some(table) = self.stored_binding(self.base_namespace, ".__S3MethodsTable__.")? {
            let table = self.cached_value(table).ok_or(Suppression::DeferredBinding)?;
            if !safe_methods(table)? { return Ok(false); }
        }
        Ok(verified)
    }

    // Collect names and stored-member kinds in the same linear pass. Looking
    // each name up again would rescan all preceding names on wide data frames.
    unsafe fn stored_kind(&self, value: Sexp) -> u8 {
        if value.is_null() || value == self.nil || value == self.unbound { return 0; }
        match (self.type_of)(value) {
            CLOSURE | SPECIAL | BUILTIN => 1,
            PROMISE => 3,
            _ => 0,
        }
    }

    unsafe fn vector_members(&self, value: Sexp, target: Target) -> Result<Members, Suppression> {
        self.check_deadline()?;
        if value == self.nil || (self.type_of)(value) == 9 { return Ok(Members::empty()); }
        let names = (self.get_attrib)(value, self.names);
        if names == self.nil || (self.type_of)(names) != STRING { return Ok(Members::empty()); }
        if (self.altrep)(names) != 0 { return Err(Suppression::UnsafeAltRep); }
        let length = (self.xlength)(names);
        if length < 0 { return Ok(Members::empty()); }
        let truncated = length as usize > MAX_NAMES;
        if truncated && target == Target::Slot { return Err(Suppression::InspectionLimit); }
        let type_ = (self.type_of)(value);
        let direct = matches!(type_, VECTOR | EXPRESSION) && self.ordinary_dispatch(value, target.accessor())?;
        let mut members = Members { truncated, ..Members::empty() };
        let mut seen = HashSet::new();
        for index in 0..length.min(MAX_NAMES as isize) {
            if index % 32 == 0 { self.check_deadline()?; }
            let Some(name) = self.text((self.string_elt)(names, index)) else { continue; };
            if name.is_empty() || name.len() > MAX_NAME_BYTES || !seen.insert(name.clone()) { continue; }
            let kind = if direct {
                self.item(value, index as usize)?
                    .map(|stored| self.stored_kind(stored)).unwrap_or(0)
            } else { 0 };
            members.names.push(name);
            members.kinds.push(kind);
        }
        Ok(members)
    }

    unsafe fn name_at(&self, value: Sexp, index: usize) -> Result<Option<String>, Suppression> {
        self.check_deadline()?;
        let names = (self.get_attrib)(value, self.names);
        if names == self.nil || (self.type_of)(names) != STRING { return Ok(None); }
        if (self.altrep)(names) != 0 { return Err(Suppression::UnsafeAltRep); }
        let len = (self.xlength)(names);
        if len < 0 || index >= len as usize { return Ok(None); }
        Ok(self.text((self.string_elt)(names, index as isize)))
    }

    unsafe fn pair_members(&self, value: Sexp, target: Target) -> Result<Members, Suppression> {
        let mut cursor = value;
        let mut members = Members::empty();
        let mut seen = HashSet::new();
        let mut scanned = 0;
        let type_ = (self.type_of)(value);
        let direct = matches!(type_, LIST | LANGUAGE) && self.ordinary_dispatch(value, target.accessor())?;
        while cursor != self.nil && members.names.len() < MAX_NAMES && scanned < MAX_SCANNED_ENTRIES {
            if scanned % 32 == 0 { self.check_deadline()?; }
            scanned += 1;
            let tag = (self.tag)(cursor);
            if tag != self.nil {
                if let Some(name) = self.text((self.printname)(tag)) {
                    if !name.is_empty() && name.len() <= MAX_NAME_BYTES && seen.insert(name.clone()) {
                        let kind = if direct {
                            self.car.map(|car| self.stored_kind(car(cursor))).unwrap_or(0)
                        } else { 0 };
                        members.names.push(name);
                        members.kinds.push(kind);
                    }
                }
            }
            cursor = (self.cdr)(cursor);
        }
        if cursor != self.nil { return Err(Suppression::InspectionLimit); }
        Ok(members)
    }

    unsafe fn slot_names(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        let mut cursor = (self.attrib)(value);
        let mut names = Vec::new();
        let mut scanned = 0;
        while cursor != self.nil && names.len() < MAX_NAMES && scanned < MAX_SCANNED_ENTRIES {
            if scanned % 32 == 0 { self.check_deadline()?; }
            scanned += 1;
            let tag = (self.tag)(cursor);
            if tag != self.nil {
                if let Some(name) = self.text((self.printname)(tag)) {
                    if name != "class" && name != "_S7_class" &&
                        !name.is_empty() && name.len() <= MAX_NAME_BYTES {
                        names.push(name);
                    }
                }
            }
            cursor = (self.cdr)(cursor);
        }
        if cursor != self.nil { return Err(Suppression::InspectionLimit); }
        Ok(names)
    }

    // Basic S4 extensions keep .Data in the underlying storage. Only the
    // stored class definition distinguishes declared slots from attributes.
    unsafe fn declared_slots(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        let unavailable = Suppression::InspectionLimit;
        let classes = self.classes(value)?;
        let [name] = classes.as_slice() else { return Err(unavailable); };
        let class = (self.get_attrib)(value, self.class);
        let package = (self.get_attrib)(class, self.symbol("package").ok_or(unavailable)?);
        if (self.type_of)(package) != STRING || (self.altrep)(package) != 0 || (self.xlength)(package) != 1 {
            return Err(unavailable);
        }
        let owner = self.text((self.string_elt)(package, 0)).ok_or(unavailable)?;
        let env = if owner == ".GlobalEnv" { self.global } else {
            self.binding(self.namespace_registry, &owner)?.ok_or(unavailable)?
        };
        if (self.type_of)(env) != ENV { return Err(unavailable); }
        let definition = self.stored_binding(env, &format!(".__C__{name}"))?
            .and_then(|raw| self.cached_value(raw)).ok_or(unavailable)?;
        if (self.is_s4)(definition) == 0 { return Err(unavailable); }
        let slots = (self.get_attrib)(definition, self.symbol("slots").ok_or(unavailable)?);
        if (self.type_of)(slots) != VECTOR || (self.altrep)(slots) != 0 { return Err(unavailable); }
        Ok(self.vector_members(slots, Target::Slot)?.names)
    }

    unsafe fn environment_names(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        self.check_deadline()?;
        if self.custom_database(value)? { return Err(Suppression::UnsafeEnvironment); }
        // R_lsInternal allocates and sorts every binding before returning.
        // Refuse large environments first; when the preflight API is unavailable,
        // avoid full enumeration rather than guessing about its cost.
        let Some(envlength) = self.envlength else { return Err(Suppression::InspectionLimit); };
        let bindings = envlength(value);
        if bindings < 0 || bindings > MAX_ENV_BINDINGS { return Err(Suppression::InspectionLimit); }
        self.check_deadline()?;
        // The C callback temporarily PROTECTs the allocation while adding
        // it to R's precious list; release it after converting the names.
        let names = if let Some(ls) = self.ls3 { ls(value, 1, 1) }
            else if let Some(ls) = self.ls2 { ls(value, 1) }
            else { return Err(Suppression::InspectionLimit); };
        if names.is_null() { return Ok(Vec::new()); }
        if names == self.nil {
            (self.unprotect)(1); // The C guard also preserves a non-null R_NilValue.
            return Ok(Vec::new());
        }
        let result = (|| -> Result<Vec<String>, Suppression> {
            unsafe {
                if (self.altrep)(names) != 0 { return Err(Suppression::UnsafeAltRep); }
                let count = (self.xlength)(names);
                if count < 0 { return Ok(Vec::new()); }
                if count as usize > MAX_NAMES { return Err(Suppression::InspectionLimit); }
                let mut members = Vec::new();
                for index in 0..count.min(MAX_NAMES as isize) {
                    if index % 32 == 0 { self.check_deadline()?; }
                    let Some(name) = self.text((self.string_elt)(names, index)) else { continue; };
                    if !name.is_empty() && name.len() <= MAX_NAME_BYTES { members.push(name); }
                }
                Ok(members)
            }
        })();
        (self.unprotect)(1);
        result
    }

    unsafe fn classify_unindexed(&self, value: Sexp, target: Target, names: Vec<String>)
        -> Result<Members, Suppression> {
        let mut kinds = Vec::with_capacity(names.len());
        for (index, name) in names.iter().enumerate() {
            if index % 32 == 0 { self.check_deadline()?; }
            kinds.push(self.member_kind(value, target, name)?);
        }
        Ok(Members { names, kinds, ..Members::empty() })
    }

    unsafe fn bracket_kind(&self, value: Sexp) -> Result<u8, Suppression> {
        if !self.ordinary_dispatch(value, "[")? { return Ok(0); }
        let classes = self.classes(value)?;
        // Custom subclasses can override bracket semantics. Only exact
        // built-in class sequences supply installed method metadata.
        Ok(if classes.len() == 2 && classes[0] == "data.table" && classes[1] == "data.frame" {
            2
        } else if classes.len() == 1 && classes[0] == "data.frame" {
            1
        } else {
            0
        })
    }

    unsafe fn function_arguments(&self, value: Sexp) -> Result<Members, Suppression> {
        if (self.type_of)(value) != CLOSURE { return Err(Suppression::InspectionLimit); }
        let formals = self.formals.ok_or(Suppression::InspectionLimit)?;
        let mut cursor = formals(value);
        let mut members = Members::empty();
        let mut seen = HashSet::new();
        while cursor != self.nil {
            self.check_deadline()?;
            if cursor.is_null() || (self.type_of)(cursor) != LIST || members.names.len() >= 128 {
                return Err(Suppression::InspectionLimit);
            }
            let tag = (self.tag)(cursor);
            if tag.is_null() || (self.type_of)(tag) != 1 { return Err(Suppression::InspectionLimit); }
            let name = self.text((self.printname)(tag)).ok_or(Suppression::InspectionLimit)?;
            if name.is_empty() || !seen.insert(name.clone()) { return Err(Suppression::InspectionLimit); }
            members.names.push(name);
            // Do not read CAR: defaults may contain arbitrary callback-bearing
            // objects. Only the argument names are needed for matching.
            cursor = (self.cdr)(cursor);
        }
        Ok(members)
    }

    unsafe fn names_for(&self, value: Sexp, target: Target) -> Result<Members, Suppression> {
        self.check_deadline()?;
        if target == Target::FunctionArguments { return self.function_arguments(value); }
        if value == self.nil { return Ok(Members::empty()); }
        let kind = (self.type_of)(value);
        if target == Target::Slot {
            if (self.is_s4)(value) != 0 && kind != S4 {
                return self.classify_unindexed(value, target, self.declared_slots(value)?);
            }
            return if (self.is_s4)(value) != 0 || self.is_s7(value)? {
                self.classify_unindexed(value, target, self.slot_names(value)?)
            } else { Ok(Members::empty()) };
        }
        if kind == ENV {
            if target == Target::Columns {
                let names = self.environment_names(value)?;
                return Ok(Members { kinds: vec![0; names.len()], names, ..Members::empty() });
            }
            return if matches!(target, Target::Dollar | Target::DoubleBracket) {
                let names = self.environment_names(value)?;
                let accessor = if target == Target::Dollar { "$" } else { "[[" };
                if !self.ordinary_environment_dispatch(value, accessor)? {
                    // Names remain safe storage metadata, like a custom list.
                    // A stored function need not be callable through its method.
                    let kinds = vec![0; names.len()];
                    Ok(Members { names, kinds, ..Members::empty() })
                } else {
                    self.classify_unindexed(value, target, names)
                }
            } else { Ok(Members::empty()) };
        }
        if target == Target::Dollar && !matches!(kind, VECTOR | EXPRESSION | LIST | LANGUAGE) {
            return Ok(Members::empty());
        }
        let mut members = if matches!(kind, LIST | LANGUAGE | DOTS) {
            self.pair_members(value, target)?
        } else if matches!(kind, VECTOR | EXPRESSION | LOGICAL | INTEGER | REAL | COMPLEX | STRING | RAW) {
            self.vector_members(value, target)?
        } else {
            Members::empty()
        };
        if target == Target::Bracket {
            members.bracket_kind = self.bracket_kind(value)?;
            // Column count determines dimension dropping. The suggestion
            // list can omit duplicate, empty or unrepresentable names.
            if members.bracket_kind == 1 && kind == VECTOR && (self.altrep)(value) == 0 &&
                (self.xlength)(value) > 1 {
                members.bracket_kind = 3;
            }
        } else if target == Target::Columns && kind == VECTOR && (self.is_object)(value) != 0 {
            // A data mask may need evidence of row semantics. Its plain
            // stored names remain available independently of dispatch.
            if self.bracket_kind(value) == Ok(2) { members.bracket_kind = 2; }
        }
        Ok(members)
    }

    unsafe fn index_of(&self, value: Sexp, name: &str, partial: bool) -> Result<Option<usize>, Suppression> {
        let mut candidate = None;
        let mut ambiguous = false;
        let mut unknown = false;
        let mut matches = |stored: Option<String>, index: usize| {
            let Some(stored) = stored else {
                // An undecodable or oversized name could hide a second
                // partial match. Exact matches remain safe and authoritative.
                unknown = true;
                return false;
            };
            if stored == name { return true; }
            if partial && stored.starts_with(name) {
                if candidate.is_some() { ambiguous = true; }
                else { candidate = Some(index); }
            }
            false
        };
        let kind = (self.type_of)(value);
        let exhausted;
        if matches!(kind, LIST | LANGUAGE | DOTS) {
            let mut cursor = value;
            let mut index = 0;
            while cursor != self.nil && index < MAX_SCANNED_ENTRIES {
                if index % 32 == 0 { self.check_deadline()?; }
                let tag = (self.tag)(cursor);
                if tag != self.nil && matches(self.text((self.printname)(tag)), index) {
                    return Ok(Some(index));
                }
                cursor = (self.cdr)(cursor);
                index += 1;
            }
            exhausted = cursor == self.nil;
        } else {
            let names = (self.get_attrib)(value, self.names);
            if names == self.nil || (self.type_of)(names) != STRING { return Ok(None); }
            if (self.altrep)(names) != 0 { return Err(Suppression::UnsafeAltRep); }
            let len = (self.xlength)(names);
            if len < 0 { return Ok(None); }
            for index in 0..len.min(MAX_SCANNED_ENTRIES as isize) {
                if index % 32 == 0 { self.check_deadline()?; }
                let stored = (self.string_elt)(names, index);
                // A missing name is a known non-match, not an undecodable
                // name that might conceal another partial match.
                if stored == self.na_string { continue; }
                if matches(self.text(stored), index as usize) {
                    return Ok(Some(index as usize));
                }
            }
            exhausted = len as usize <= MAX_SCANNED_ENTRIES;
        }
        if !exhausted || (partial && unknown) { return Err(Suppression::InspectionLimit); }
        Ok(if ambiguous { None } else { candidate })
    }

    unsafe fn item(&self, value: Sexp, index: usize) -> Result<Option<Sexp>, Suppression> {
        let kind = (self.type_of)(value);
        if matches!(kind, VECTOR | EXPRESSION) {
            if (self.altrep)(value) != 0 { return Err(Suppression::UnsafeAltRep); }
            let len = (self.xlength)(value);
            if len < 0 || index >= len as usize { return Ok(None); }
            return Ok(Some((self.vector_elt)(value, index as isize)));
        }
        if matches!(kind, LIST | LANGUAGE | DOTS) {
            if index >= MAX_SCANNED_ENTRIES { return Ok(None); }
            let mut cursor = value;
            for offset in 0..index {
                if offset % 32 == 0 { self.check_deadline()?; }
                if cursor == self.nil { return Ok(None); }
                cursor = (self.cdr)(cursor);
            }
            return if cursor == self.nil { Ok(None) } else {
                Ok(self.car.map(|car| car(cursor)))
            };
        }
        Ok(None)
    }

    unsafe fn scalar_index(&self, name: &str) -> Result<Option<Step>, Suppression> {
        self.check_deadline()?;
        let Some(value) = self.binding(self.global, name)? else { return Ok(None); };
        if (self.altrep)(value) != 0 { return Err(Suppression::UnsafeAltRep); }
        if (self.is_object)(value) != 0 { return Err(Suppression::UnsafeDispatch); }
        let kind = (self.type_of)(value);
        if !matches!(kind, INTEGER | REAL | STRING) { return Ok(None); }
        if (self.xlength)(value) != 1 { return Ok(None); }
        match kind {
            INTEGER if self.integer_elt.is_some() => {
                let number = self.integer_elt.unwrap()(value, 0);
                if number > 0 && number <= 100_000 { Ok(Some(Step::Index(number as u32))) }
                else { Ok(None) }
            }
            REAL if self.real_elt.is_some() => {
                let number = self.real_elt.unwrap()(value, 0);
                if number.is_finite() && number.fract() == 0.0 &&
                   (1.0..=100_000.0).contains(&number) {
                    Ok(Some(Step::Index(number as u32)))
                } else { Ok(None) }
            }
            STRING => {
                let text = self.text((self.string_elt)(value, 0));
                Ok(text.map(Step::NamedIndex))
            }
            _ => Ok(None),
        }
    }

    unsafe fn step(&self, view: View, step: &Step) -> Result<Option<View>, Suppression> {
        self.check_deadline()?;
        if let Step::VariableSlice(name) = step {
            let table = match view {
                View::Rows(source) => Some(source),
                View::Object(value) if (self.type_of)(value) == VECTOR &&
                    self.bracket_kind(value)? == 2 => Some(value),
                _ => None,
            };
            if let Some(source) = table {
                // [.data.table binds .N to the row count in i. This binding
                // takes precedence over a same-named variable in the caller.
                if name == ".N" { return Ok(Some(View::Rows(source))); }
                let Some(index) = self.binding(self.global, name)? else { return Ok(None); };
                // The column schema is independent of which rows survive.
                // Reading only the type also leaves ALTREP indices untouched.
                if (self.is_object)(index) == 0 && matches!((self.type_of)(index), LOGICAL | INTEGER | REAL) {
                    return Ok(Some(View::Rows(source)));
                }
                return Err(Suppression::UnsafeDispatch);
            }
        }
        let checked = match step {
            Step::VariableIndex(name) => self.scalar_index(name)?,
            Step::VariableSlice(name) => self.scalar_index(name)?.map(|index| match index {
                Step::Index(value) => Step::SliceIndex(value),
                Step::NamedIndex(value) => Step::SliceName(value),
                other => other,
            }),
            other => Some(other.clone()),
        };
        let Some(step) = checked else { return Ok(None); };
        match view {
            View::Rows(source) => match step {
                Step::SliceIndex(_) => Ok(Some(View::Rows(source))),
                _ => Err(Suppression::UnsafeDispatch),
            },
            View::Slice { source, index } => {
                if !self.ordinary_dispatch(source, step.accessor())? {
                    return Err(Suppression::UnsafeDispatch);
                }
                let selected_name = self.name_at(source, index)?;
                match &step {
                    Step::Index(1) | Step::SliceIndex(1) => {
                        if matches!(step, Step::SliceIndex(_)) {
                            Ok(Some(View::Slice { source, index }))
                        } else {
                            Ok(self.item(source, index)?.map(View::Object))
                        }
                    }
                    Step::Field(name) if selected_name.as_ref().is_some_and(|selected| selected.starts_with(name)) => {
                        Ok(self.item(source, index)?.map(View::Object))
                    }
                    Step::NamedIndex(name) | Step::SliceName(name)
                        if selected_name.as_deref() == Some(name.as_str()) => {
                        if matches!(step, Step::SliceName(_)) {
                            Ok(Some(View::Slice { source, index }))
                        } else {
                            Ok(self.item(source, index)?.map(View::Object))
                        }
                    }
                    _ => Ok(None),
                }
            }
            View::Object(value) => {
                if value == self.nil { return Ok(None); }
                let kind = (self.type_of)(value);
                if matches!(step, Step::Slot(_)) {
                    if self.is_s7(value)? { return Err(Suppression::UnsafeDispatch); }
                    if (self.is_s4)(value) == 0 { return Ok(None); }
                    if let Step::Slot(name) = step {
                        if !self.slot_names(value)?.iter().any(|part| part == &name) {
                            return Ok(None);
                        }
                        let Some(symbol) = self.symbol(&name) else { return Ok(None); };
                        let next = (self.get_attrib)(value, symbol);
                        return Ok(Some(View::Object(next)));
                    }
                }
                if kind == ENV {
                    if self.custom_database(value)? { return Err(Suppression::UnsafeEnvironment); }
                    let accessor = match step {
                        Step::Field(_) => "$",
                        Step::NamedIndex(_) => "[[",
                        _ => return Ok(None),
                    };
                    if !self.ordinary_environment_dispatch(value, accessor)? {
                        return Err(Suppression::UnsafeDispatch);
                    }
                    return match step {
                        Step::Field(name) | Step::NamedIndex(name) =>
                            Ok(self.binding(value, &name)?.map(View::Object)),
                        _ => Ok(None),
                    };
                }
                if !matches!(kind, VECTOR | EXPRESSION | LIST | LANGUAGE) {
                    return Ok(None);
                }
                if !self.ordinary_dispatch(value, step.accessor())? {
                    return Err(Suppression::UnsafeDispatch);
                }
                // Dispatch above has verified the exact class and indexing
                // method. Numeric positions preserve columns. Character keys
                // can perform joins, whose result schema is unknown here.
                if matches!(step, Step::SliceIndex(_) | Step::SliceName(_)) &&
                    self.classes(value)?.iter().any(|class| class == "data.table") {
                    if kind == VECTOR && matches!(step, Step::SliceIndex(_)) {
                        return Ok(Some(View::Rows(value)));
                    }
                    return Err(Suppression::UnsafeDispatch);
                }
                match step {
                    Step::Field(ref name) | Step::NamedIndex(ref name) => {
                        // Only $ partially matches a unique stored name. [[,
                        // environments and slots retain exact lookup semantics.
                        let partial = matches!(step, Step::Field(_));
                        let Some(index) = self.index_of(value, name, partial)? else { return Ok(None); };
                        Ok(self.item(value, index)?.map(View::Object))
                    }
                    Step::Index(index) => {
                        Ok(self.item(value, index as usize - 1)?.map(View::Object))
                    }
                    Step::SliceIndex(index) if matches!(kind, VECTOR | EXPRESSION) => {
                        if self.item(value, index as usize - 1)?.is_some() {
                            Ok(Some(View::Slice { source: value, index: index as usize - 1 }))
                        } else { Ok(None) }
                    }
                    Step::SliceName(name) if matches!(kind, VECTOR | EXPRESSION) => {
                        Ok(self.index_of(value, &name, false)?.map(|index| View::Slice { source: value, index }))
                    }
                    _ => Ok(None),
                }
            }
        }
    }

    unsafe fn member_kind(&self, value: Sexp, target: Target, name: &str) -> Result<u8, Suppression> {
        let kind = (self.type_of)(value);
        let stored = if kind == ENV && matches!(target, Target::Dollar | Target::DoubleBracket) {
            if self.custom_database(value)? { return Err(Suppression::UnsafeEnvironment); }
            let Some(symbol) = self.symbol(name) else { return Ok(0); };
            if (self.exists)(value, symbol) == 0 { return Ok(0); }
            if (self.active)(symbol, value) != 0 { return Ok(2); }
            (self.find)(value, symbol)
        } else if target == Target::Slot {
            if self.is_s7(value)? { return Ok(2); }
            if (self.is_s4)(value) == 0 { return Ok(0); }
            let Some(symbol) = self.symbol(name) else { return Ok(0); };
            (self.get_attrib)(value, symbol)
        } else {
            return Ok(0);
        };
        Ok(self.stored_kind(stored))
    }

    // R stores formal lists for primitives in base. Match aliases by the
    // primitive's identity, using only materialized bindings in those tables.
    unsafe fn primitive_formals(&self) -> Result<HashMap<Sexp, Sexp>, Suppression> {
        let mut prototypes = HashMap::new();
        for table in [".ArgsEnv", ".GenericArgsEnv"] {
            let Some(env) = self.stored_binding(self.base_namespace, table)?
                .and_then(|v| self.cached_value(v)) else { continue; };
            if (self.type_of)(env) != ENV { continue; }
            for name in self.environment_names(env)? {
                let Some(primitive) = self.stored_binding(self.base_namespace, &name)?
                    .and_then(|v| self.cached_value(v)) else { continue; };
                let Some(prototype) = self.stored_binding(env, &name)?
                    .and_then(|v| self.cached_value(v)) else { continue; };
                if (self.type_of)(prototype) == CLOSURE { prototypes.insert(primitive, prototype); }
            }
        }
        Ok(prototypes)
    }

    unsafe fn workspace(&self) -> Result<Inspection, Suppression> {
        let mut search = Vec::new();
        let mut env = (self.enclosing_env)(self.global);
        for _ in 0..128 {
            self.check_deadline()?;
            if env == self.empty_env { break; }
            if env.is_null() || (self.type_of)(env) != ENV { return Err(Suppression::UnsafeEnvironment); }
            if let Ok(Some((_, package))) = self.attached_namespace(env) {
                search.push(format!("package:{package}"));
            }
            if env == self.base_env { break; }
            env = (self.enclosing_env)(env);
        }

        if env != self.base_env { return Err(Suppression::InspectionLimit); }

        // Keep package order even when the global frame exceeds the inspection limit.
        // Only read stored metadata. Active bindings and unforced promises contribute
        // a name without a value, and fields are inspected on demand as usual.
        let Ok(names) = self.environment_names(self.global) else {
            return Ok(Inspection::Workspace { search, globals: None });
        };
        let mut globals = Vec::with_capacity(names.len());
        let mut primitives = None;
        let mut size = 6 + search.iter().map(|s| 4 + s.len()).sum::<usize>();
        for name in names {
            if self.check_deadline().is_err() {
                return Ok(Inspection::Workspace { search, globals: None });
            }
            let value = self.stored_binding(self.global, &name).ok().flatten()
                .and_then(|raw| self.cached_value(raw));
            let kind = match value.map(|v| (self.type_of)(v)) {
                Some(0) => "NULL", Some(1) => "symbol", Some(LIST) => "pairlist",
                Some(CLOSURE) => "closure", Some(ENV) => "environment", Some(LANGUAGE) => "language",
                Some(SPECIAL) => "special", Some(BUILTIN) => "builtin", Some(LOGICAL) => "logical",
                Some(INTEGER) => "integer", Some(REAL) => "double", Some(COMPLEX) => "complex",
                Some(STRING) => "character", Some(VECTOR) => "list", Some(EXPRESSION) => "expression",
                Some(22) => "externalptr", Some(RAW) => "raw", Some(S4) => "S4", _ => "unknown",
            };
            let mut row = vec![name, kind.to_owned()];
            if let Some(value) = value {
                if matches!(kind, "closure" | "builtin" | "special") {
                    let prototype = if kind == "closure" { Some(value) } else {
                        primitives.get_or_insert_with(|| self.primitive_formals().unwrap_or_default()).get(&value).copied()
                    };
                    row.push(prototype.and_then(|function| self.stored_signature(function).ok())
                        .filter(|text| text.len() <= MAX_NAME_BYTES).unwrap_or_default());
                }
                if (self.is_object)(value) != 0 {
                    row.extend(self.classes(value).unwrap_or_default());
                }
            }
            size += 4 + row.iter().map(|s| 4 + s.len()).sum::<usize>();
            if size > 1024 * 1024 { return Ok(Inspection::Workspace { search, globals: None }); }
            globals.push(row);
        }
        Ok(Inspection::Workspace { search, globals: Some(globals) })
    }

    unsafe fn inspect(&self, query: &MemberQuery) -> Result<Inspection, Suppression> {
        self.check_deadline()?;
        if query.target == Target::Workspace { return self.workspace(); }
        self.validate_accessors(query)?;
        let root = match self.root_binding(query)? {
            RootBinding::Missing => return Ok(Inspection::Available(Members::missing())),
            RootBinding::NotCallable => return Ok(Inspection::NotCallable),
            RootBinding::Package(raw, owner) => {
                if matches!(query.target, Target::Binding | Target::FunctionBinding) || (query.target == Target::FunctionArguments && query.steps.is_empty()) {
                    return Ok(Inspection::PackageBinding(query.package_owner.then_some(owner)));
                }
                // Already materialized package receivers have ordinary live
                // storage too. Read that current value when it is available.
                let Some(value) = self.cached_value(raw) else { return Ok(Inspection::PackageBinding(query.package_owner.then_some(owner))); };
                value
            }
            RootBinding::Stored(_) if matches!(query.target, Target::Binding | Target::FunctionBinding) => return Ok(Inspection::Opaque),
            RootBinding::Stored(value) => value,
        };
        (self.protect)(root);
        let mut protected = 1;
        let outcome = (|| -> Result<Members, Suppression> {
            unsafe {
                let mut current = View::Object(root);
                for step in &query.steps {
                    self.check_deadline()?;
                    let Some(next) = self.step(current, step)? else {
                        return if query.target == Target::FunctionArguments { Err(Suppression::InspectionLimit) }
                            else { Ok(Members::empty()) };
                    };
                    if let View::Object(value) = next {
                        if value.is_null() { return Err(Suppression::InspectionLimit); }
                        if (self.type_of)(value) == PROMISE { return Err(Suppression::DeferredBinding); }
                        (self.protect)(value);
                        protected += 1;
                    }
                    current = next;
                }
                match current {
                    View::Object(value) => {
                        if (self.type_of)(value) == PROMISE { return Err(Suppression::DeferredBinding); }
                        if query.target == Target::DollarClass {
                            let mut members = self.names_for(value, Target::Dollar)?;
                            // A failed optional check must leave ordinary storage available.
                            let _ = self.dollar_class(query, root, value, &mut members);
                            Ok(members)
                        } else if matches!(query.target, Target::RowDollar | Target::RowDoubleBracket) {
                            self.names_for(value, Target::Bracket)
                        } else {
                            self.names_for(value, query.target)
                        }
                    }
                    View::Rows(source) => {
                        if !matches!(query.target, Target::Dollar | Target::DollarClass | Target::Bracket |
                            Target::DoubleBracket | Target::Columns) {
                            return Err(Suppression::UnsafeDispatch);
                        }
                        // Read only the stored column names. The selected rows
                        // cannot supply element values or callable metadata.
                        let mut members = self.vector_members(source, Target::Columns)?;
                        if query.target == Target::Bracket {
                            members.bracket_kind = self.bracket_kind(source)?;
                        }
                        Ok(members)
                    }
                    View::Slice { source, index } => {
                        if query.target == Target::FunctionArguments { return Err(Suppression::InspectionLimit); }
                        if query.target == Target::Slot { return Ok(Members::empty()); }
                        let type_ = (self.type_of)(source);
                        if matches!(query.target, Target::Dollar | Target::DollarClass) && !matches!(type_, VECTOR | EXPRESSION) {
                            return Ok(Members::empty());
                        }
                        let names: Vec<String> = self.name_at(source, index)?.into_iter().collect();
                        let kind = if matches!(type_, VECTOR | EXPRESSION) && self.ordinary_dispatch(source, query.target.accessor())? {
                            self.item(source, index)?.map(|stored| self.stored_kind(stored)).unwrap_or(0)
                        } else { 0 };
                        let kinds = names.iter().map(|_| kind).collect();
                        // Supported one-column data.frame slices retain their
                        // class, including repeated slices of the same view.
                        let bracket_kind = if query.target == Target::Bracket {
                            self.bracket_kind(source)?
                        } else { 0 };
                        Ok(Members { names, kinds, bracket_kind, ..Members::empty() })
                    }
                }
            }
        })();
        (self.unprotect)(protected);
        match outcome {
            Ok(members) if query.target == Target::FunctionArguments => Ok(Inspection::FunctionArguments(members.names)),
            Ok(members) => Ok(Inspection::Available(members)),
            Err(Suppression::InspectionLimit) if query.search_path && query.target == Target::FunctionArguments => Ok(Inspection::Opaque),
            Err(reason) => Err(reason),
        }
    }
}

pub(crate) fn inspect(api: InspectorApi, query: MemberQuery, deadline: Instant) -> Inspection {
    // Every R API call is made in the C guard. In particular, do not execute
    // Rust code as an R_ToplevelExec callback: R errors/interrupts use longjmp.
    if Instant::now() >= deadline { return Inspection::Unavailable; }
    unsafe {
        // The locale can change during a session. Recheck on the R thread for
        // every escaped-byte query, and fail closed on older R exports.
        if query.utf8_byte_escapes && !api.utf8_locale.is_some_and(|ptr| *(ptr as *const c_int) != 0) {
            return Inspection::Unavailable;
        }
        begin_inspection_guard(api);
        let result = Native::new(api, deadline).map(|native| {
            if matches!(query.target, Target::FunctionSource | Target::FunctionSourceValue) {
                native.inspect_function_source(&query)
            } else {
                native.inspect(&query)
            }
        });
        if rmg_end() != 0 {
            return Inspection::Unavailable;
        }
        match result {
            Some(Ok(result)) => result,
            Some(Err(Suppression::InspectionLimit)) => Inspection::Unavailable,
            Some(Err(reason)) => Inspection::Suppressed(reason),
            None => Inspection::Unavailable,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(s: &str, out: &mut Vec<u8>) {
        out.extend_from_slice(&(s.len() as u32).to_le_bytes());
        out.extend_from_slice(s.as_bytes());
    }

    #[test]
    fn r_error_and_interrupt_jumps_are_caught_without_crossing_rust() {
        assert_eq!(unsafe { rmg_test_error_and_recovery() }, 1);
    }

    #[test]
    fn enumeration_is_protected_before_returning_to_rust() {
        assert_eq!(unsafe { rmg_test_enumeration_protection() }, 1);
    }

    #[test]
    fn utf8_translation_copies_before_releasing_temporary_r_memory() {
        assert_eq!(unsafe { rmg_test_utf8_copy_and_transient_cleanup() }, 1);
    }

    #[test]
    fn native_guard_tests_are_thread_isolated() {
        // C-only jump, protection and temporary-memory fixtures must work
        // correctly while other Rust test threads run concurrently.
        std::thread::scope(|threads| {
            for _ in 0..8 {
                threads.spawn(|| {
                    for _ in 0..30 {
                        assert_eq!(unsafe { rmg_test_error_and_recovery() }, 1);
                        assert_eq!(unsafe { rmg_test_enumeration_protection() }, 1);
                        assert_eq!(unsafe { rmg_test_utf8_copy_and_transient_cleanup() }, 1);
                    }
                });
            }
        });
    }

    #[test]
    fn structured_paths_and_targets() {
        let mut bytes = vec![3, 3];
        name("obj", &mut bytes);
        bytes.push(0); name("inner", &mut bytes);
        bytes.push(3); name("a b", &mut bytes);
        bytes.push(2); bytes.extend_from_slice(&1u32.to_le_bytes());
        assert_eq!(MemberQuery::decode(&bytes), Some(MemberQuery {
            root: "obj".to_owned(),
            steps: vec![Step::Field("inner".to_owned()),
                Step::NamedIndex("a b".to_owned()), Step::Index(1)],
            target: Target::DoubleBracket, utf8_byte_escapes: false, search_path: false, package_owner: false,
        }));
        bytes[0] |= 0x80;
        assert!(MemberQuery::decode(&bytes).unwrap().utf8_byte_escapes);
        bytes[0] = 4;
        assert_eq!(MemberQuery::decode(&bytes), None, "function source cannot traverse selectors");
        bytes[0] = 0x69;
        assert_eq!(MemberQuery::decode(&bytes).unwrap().target, Target::DollarClass);
        bytes[0] = 0xc3;
        assert!(MemberQuery::decode(&bytes).unwrap().search_path);
        bytes[0] = 0x20;
        assert_eq!(MemberQuery::decode(&bytes), None);
        bytes[0] = 3;
        assert_eq!(MemberQuery::decode(&bytes[..bytes.len()-1]), None);
        bytes[1] = 13;
        assert_eq!(MemberQuery::decode(&bytes), None);
        let mut root = vec![0, 0];
        name("task", &mut root);
        assert_eq!(MemberQuery::decode(&root), Some(MemberQuery {
            root: "task".to_owned(), steps: Vec::new(), target: Target::Dollar, utf8_byte_escapes: false, search_path: false, package_owner: false,
        }));
        root[0] = 4;
        assert_eq!(MemberQuery::decode(&root), Some(MemberQuery {
            root: "task".to_owned(), steps: Vec::new(), target: Target::FunctionSource, utf8_byte_escapes: false, search_path: false, package_owner: false,
        }));
        root[0] = 6;
        assert_eq!(MemberQuery::decode(&root), None, "binding queries require search-path semantics");
        root[0] = 0x46;
        assert_eq!(MemberQuery::decode(&root).unwrap().target, Target::Binding);
        root[0] = 0x66;
        assert!(MemberQuery::decode(&root).unwrap().package_owner);
        root[0] = 0x48;
        assert_eq!(MemberQuery::decode(&root), None);
        root[0] = 0x68;
        assert_eq!(MemberQuery::decode(&root).unwrap().target, Target::FunctionBinding);
        for flags in [9, 0x49, 0xe9] {
            root[0] = flags;
            assert_eq!(MemberQuery::decode(&root), None);
        }
        root[0] = 0x69;
        let query = MemberQuery::decode(&root).unwrap();
        assert_eq!(query.target, Target::DollarClass);
        assert_eq!(query.target.accessor(), "$");
        root[0] = 0x6a;
        assert_eq!(MemberQuery::decode(&root), None);
        let mut workspace = vec![0x6a, 0];
        name(".GlobalEnv", &mut workspace);
        assert_eq!(MemberQuery::decode(&workspace).unwrap().target, Target::Workspace);
        root[0] = 0x6b;
        let columns = MemberQuery::decode(&root).unwrap();
        assert_eq!(columns.target, Target::Columns);
        assert_eq!(columns.target.accessor(), "");
        for (code, accessor) in [(0x6c, "$"), (0x6d, "[[")] {
            root[0] = code;
            assert_eq!(MemberQuery::decode(&root).unwrap().target.accessor(), accessor);
        }
        workspace[1] = 1;
        workspace.push(0);
        name("obj", &mut workspace);
        assert_eq!(MemberQuery::decode(&workspace), None);
        root[0] = 7;
        assert_eq!(MemberQuery::decode(&root), None, "value source requires search-path lookup");
        root[0] = 0xc7;
        assert_eq!(MemberQuery::decode(&root), None, "source names cannot use byte-escape flags");
        root[0] = 0x47;
        assert_eq!(MemberQuery::decode(&root).unwrap().target, Target::FunctionSourceValue);
        root[1] = 1;
        assert_eq!(MemberQuery::decode(&root), None, "value source never traverses selectors");
        root[0] = 0x46;
        assert_eq!(MemberQuery::decode(&root), None, "binding queries never traverse selectors");
    }
}
