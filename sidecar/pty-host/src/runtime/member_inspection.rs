use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_int, c_void, CString};
use std::time::Instant;

#[path = "function_source.rs"]
mod function_source;
#[path = "class_inspection.rs"]
mod class_inspection;
#[path = "workspace_inspection.rs"]
mod workspace_inspection;
pub(crate) use workspace_inspection::Workspace;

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Target {
    Dollar,
    Slot,
    ClassDollar,
    ClassSlot,
    Workspace { search_only: bool },
    Bracket,
    DoubleBracket,
    // Inspect a stored closure's syntax without invoking it.
    FunctionSource,
    // A grouped symbol in call position uses ordinary value lookup.
    FunctionSourceValue,
    // Read only the tags of a stored closure's formals, never defaults/body.
    FunctionArguments,
    // Read the same bounded formal syntax as a workspace snapshot.
    FunctionSignature,
    // Check a computed receiver's root identity without traversing its value.
    Binding,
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
    fn is_arguments(self) -> bool {
        matches!(self, Self::FunctionArguments | Self::FunctionSignature)
    }

    fn accessor(self) -> &'static str {
        match self {
            Self::Dollar | Self::ClassDollar => "$", Self::Slot | Self::ClassSlot => "@",
            Self::Bracket => "[", Self::DoubleBracket => "[[", Self::FunctionSourceValue => "(",
            Self::FunctionSource | Self::FunctionArguments | Self::FunctionSignature | Self::Binding | Self::Workspace { .. } => "",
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
}

impl MemberQuery {
    pub(crate) fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 6 { return None; }
        // 0x80 requests a native UTF-8 locale check before resolving any name.
        let depth = bytes[1] as usize;
        let target = match bytes[0] & !0xc0 {
            0 => Target::Dollar,
            1 => Target::Slot,
            2 => Target::Bracket,
            3 => Target::DoubleBracket,
            4 if depth == 0 => Target::FunctionSource,
            5 => Target::FunctionArguments,
            6 if depth == 0 && bytes[0] & 0x40 != 0 => Target::Binding,
            7 if depth == 0 && bytes[0] & 0xc0 == 0x40 => Target::FunctionSourceValue,
            8 if bytes[0] & 0x40 != 0 => Target::ClassDollar,
            9 if bytes[0] & 0x40 != 0 => Target::ClassSlot,
            10 | 12 if depth == 0 && bytes[0] & 0xc0 == 0 => Target::Workspace { search_only: bytes[0] == 12 },
            11 if bytes[0] & 0x40 != 0 => Target::FunctionSignature,
            _ => return None,
        };
        if depth > MAX_DEPTH { return None; }
        let mut at = 2;
        let root = read_name(bytes, &mut at)?;
        if matches!(target, Target::Workspace { .. }) && root != ".GlobalEnv" { return None; }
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
            search_path: bytes[0] & 0x40 != 0 })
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
    pub(crate) fn add_capabilities(&self, capabilities: &mut Vec<&'static str>) {
        capabilities.extend(["member-inspection", "member-inspection-utf8-escapes",
            "member-inspection-search-path", "member-inspection-classes",
            "workspace-inspection", "search-path-inspection"]);
        if self.formals.is_none() { return; }
        capabilities.push("function-arguments");
        if self.car.is_none() { return; }
        capabilities.push("function-signature");
        if self.body.is_some() && self.closure_env.is_some() && self.logical_elt.is_some() &&
            self.integer_elt.is_some() && self.real_elt.is_some() && self.is_na.is_some() {
            capabilities.extend(["function-source", "function-source-value"]);
        }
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
    NotCallable,
    PackageBinding,
    Opaque,
    FunctionSource(String),
    FunctionSignature(String),
    FunctionArguments(Vec<String>),
    Workspace(Workspace),
    Suppressed(Suppression),
    Unavailable,
}

enum RootBinding {
    Missing,
    NotCallable,
    Stored(Sexp),
    Package(Sexp),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Accessor {
    Unknown,
    Dollar,
    Slot,
    Method { operator: &'static str, index: usize },
}

// Only exact class sequences have known [ semantics. The discriminants
// match the bracket kind in the member response.
#[derive(PartialEq, Eq)]
enum FrameKind { DataFrame = 1, DataTable = 2 }

fn frame_kind(classes: &[String]) -> Option<FrameKind> {
    match classes {
        [frame] if frame == "data.frame" => Some(FrameKind::DataFrame),
        [table, frame] if table == "data.table" && frame == "data.frame" => Some(FrameKind::DataTable),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Members {
    pub(crate) receiver: Option<(Vec<String>, Accessor)>,
    pub(crate) names: Vec<String>,
    pub(crate) kinds: Vec<u8>,
    // 0 = ordinary, 1 = data.frame, 2 = data.table; only used for [ insertion.
    pub(crate) bracket_kind: u8,
    // The root is absent, rather than a stored object with zero members.
    pub(crate) root_missing: bool,
}

impl Members {
    fn empty() -> Self {
        Self { names: Vec::new(), kinds: Vec::new(), bracket_kind: 0, root_missing: false, receiver: None }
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
    // Only vector and expression receivers can create a slice in step().
    Slice { source: Sexp, index: usize },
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
    primitive_prototypes: OnceCell<HashMap<Sexp, Sexp>>,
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
            primitive_prototypes: OnceCell::new(),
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
                .filter(|name| !name.is_empty()).ok_or(Suppression::UnsafeDispatch)?);
        }
        Ok(names)
    }

    unsafe fn custom_database(&self, env: Sexp) -> Result<bool, Suppression> {
        Ok(self.classes(env)?.iter().any(|class| class == "UserDefinedDatabase"))
    }

    unsafe fn ordinary_dispatch(&self, value: Sexp, accessor: &str) -> Result<bool, Suppression> {
        if (self.is_s4)(value) != 0 { return Ok(false); }
        if (self.is_object)(value) == 0 { return Ok(true); }
        // Primitive $ and [[ read stored elements when no method can
        // dispatch. A [ slice additionally needs a known result class.
        if accessor == "$" || (self.type_of)(value) == ENV {
            return self.ordinary_s3_dispatch(self.global, value, accessor, false);
        }
        let frame = frame_kind(&self.classes(value)?).is_some();
        Ok((frame || accessor == "[[") && self.ordinary_s3_dispatch(self.global, value, accessor, frame)?)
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
        self.stored_binding(env, name)?
            .map(|raw| self.cached_value(raw).ok_or(Suppression::DeferredBinding))
            .transpose()
    }

    // Read only an already-forced value, never force a package/method promise.
    unsafe fn cached_value(&self, value: Sexp) -> Option<Sexp> {
        let value = if (self.type_of)(value) == PROMISE { (self.promise_value)(value) } else { value };
        if value.is_null() || value == self.unbound { None } else { Some(value) }
    }

    // An attached package and its namespace share stored export bindings,
    // including unforced lazy-load promises. Verify that identity before using
    // installed metadata. An environment's display name alone proves nothing.
    unsafe fn package_binding(&self, env: Sexp, name: &str, raw: Sexp) -> Result<bool, Suppression> {
        let namespace = if env == self.base_env { self.base_namespace } else {
            let label = (self.get_attrib)(env, self.symbol("name").ok_or(Suppression::InspectionLimit)?);
            if label == self.nil || (self.type_of)(label) != STRING { return Ok(false); }
            if (self.altrep)(label) != 0 { return Err(Suppression::UnsafeAltRep); }
            if (self.xlength)(label) != 1 { return Ok(false); }
            let Some(label) = self.text((self.string_elt)(label, 0)) else { return Ok(false); };
            let Some(package) = label.strip_prefix("package:") else { return Ok(false); };
            let Some(namespace) = self.stored_binding(self.namespace_registry, package)? else { return Ok(false); };
            if (self.type_of)(namespace) != ENV { return Ok(false); }
            namespace
        };
        let same = |candidate: Sexp| candidate == raw ||
            self.cached_value(raw).is_some_and(|value| self.cached_value(candidate) == Some(value));
        // Re-exported bindings may live in the namespace's imports chain.
        let mut cursor = namespace;
        for _ in 0..128 {
            self.check_deadline()?;
            if cursor == self.global || cursor == self.empty_env { break; }
            if cursor.is_null() || (self.type_of)(cursor) != ENV { return Err(Suppression::UnsafeEnvironment); }
            if let Some(candidate) = self.stored_binding(cursor, name)? {
                if same(candidate) { return Ok(true); }
                break;
            }
            cursor = (self.enclosing_env)(cursor);
        }
        // Lazy datasets are kept in the namespace's separate data environment.
        let Some(info) = self.stored_binding(namespace, ".__NAMESPACE__.")? else { return Ok(false); };
        if (self.type_of)(info) != ENV { return Ok(false); }
        let Some(data) = self.stored_binding(info, "lazydata")? else { return Ok(false); };
        if (self.type_of)(data) != ENV { return Ok(false); }
        Ok(self.stored_binding(data, name)?.is_some_and(same))
    }

    // Resolve the actual search-path binding without evaluating it. Bare
    // function calls skip ordinary non-callable values; member receivers use
    // ordinary value lookup. Unknown promises and active bindings stop lookup.
    unsafe fn root_binding(&self, query: &MemberQuery) -> Result<RootBinding, Suppression> {
        if !query.search_path {
            return Ok(self.binding(self.global, &query.root)?.map(RootBinding::Stored)
                .unwrap_or(RootBinding::Missing));
        }
        let function_lookup = query.target == Target::FunctionSource ||
            (query.target.is_arguments() && query.steps.is_empty());
        let mut env = self.global;
        let mut skipped = false;
        for _ in 0..128 {
            self.check_deadline()?;
            if env == self.empty_env {
                return Ok(if skipped { RootBinding::NotCallable } else { RootBinding::Missing });
            }
            if env.is_null() || (self.type_of)(env) != ENV { return Err(Suppression::UnsafeEnvironment); }
            if let Some(raw) = self.stored_binding(env, &query.root)? {
                let package = env != self.global && self.package_binding(env, &query.root, raw)?;
                let Some(value) = self.cached_value(raw) else {
                    if package { return Ok(RootBinding::Package(raw)); }
                    return Err(Suppression::DeferredBinding);
                };
                if function_lookup && !matches!((self.type_of)(value), CLOSURE | SPECIAL | BUILTIN) {
                    skipped = true;
                    env = (self.enclosing_env)(env);
                    continue;
                }
                return Ok(if package { RootBinding::Package(raw) } else { RootBinding::Stored(value) });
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
        for accessor in query.steps.iter().map(Step::accessor)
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
    unsafe fn registered_target(&self, value: Sexp) -> Result<Option<Sexp>, Suppression> {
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
        let canonical_get = self.stored_binding(self.base_namespace, "get")?
            .and_then(|value| self.cached_value(value));
        let mut cursor = env;
        for _ in 0..128 {
            self.check_deadline()?;
            if cursor == self.empty_env { break; }
            if (self.type_of)(cursor) != ENV { return Ok(None); }
            if let Some(get) = self.stored_binding(cursor, "get")? {
                return Ok(target.filter(|_| canonical_get.is_some() && self.cached_value(get) == canonical_get));
            }
            cursor = (self.enclosing_env)(cursor);
        }
        Ok(None)
    }

    unsafe fn ordinary_s3_dispatch(&self, scope: Sexp, value: Sexp, accessor: &str, storage: bool)
        -> Result<bool, Suppression> {
        if (self.is_s4)(value) != 0 { return Ok(false); }
        if (self.is_object)(value) == 0 { return Ok(true); }
        let classes = self.classes(value)?;
        if !storage {
            return self.check_s3_methods(scope, &classes, accessor, |_, _, _, _| Ok(false));
        }
        let mut installed = Vec::new();
        for class in classes.iter().map(String::as_str).chain(["default"]) {
            installed.push(self.installed_accessor(class, accessor)?);
        }
        self.check_s3_methods(scope, &classes, accessor, |index, env, symbol, _| {
            let Some(expected) = installed[index] else { return Ok(false); };
            if (self.active)(symbol, env) != 0 { return Ok(false); }
            let raw = (self.find)(env, symbol);
            Ok(self.cached_value(raw).unwrap_or(raw) == expected ||
                self.registered_target(raw)? == Some(expected))
        })
    }

    // A call inside a stored accessor can also see methods in its lexical
    // scope. Check that chain and the internal generic's S3 registry.
    unsafe fn check_s3_methods(&self, mut env: Sexp, classes: &[String], accessor: &str,
        mut check: impl FnMut(usize, Sexp, Sexp, bool) -> Result<bool, Suppression>)
        -> Result<bool, Suppression> {
        let mut symbols = Vec::with_capacity(classes.len() + 1);
        for class in classes.iter().map(String::as_str).chain(["default"]) {
            self.check_deadline()?;
            let method = format!("{accessor}.{class}");
            if method.len() > MAX_NAME_BYTES { return Err(Suppression::InspectionLimit); }
            symbols.push(self.symbol(&method).ok_or(Suppression::UnsafeDispatch)?);
        }
        let mut safe_methods = |env: Sexp, registered: bool| -> Result<bool, Suppression> {
            if env.is_null() || (self.type_of)(env) != ENV || self.custom_database(env)? {
                return Err(Suppression::UnsafeEnvironment);
            }
            for (index, symbol) in symbols.iter().copied().enumerate() {
                self.check_deadline()?;
                if (self.exists)(env, symbol) != 0 && !check(index, env, symbol, registered)? {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        let mut depth = 0;
        while env != self.empty_env {
            if depth >= 128 { return Err(Suppression::InspectionLimit); }
            if !safe_methods(env, false)? { return Ok(false); }
            env = (self.enclosing_env)(env);
            depth += 1;
        }
        if let Some(table) = self.stored_binding(self.base_namespace, ".__S3MethodsTable__.")? {
            let table = self.cached_value(table).ok_or(Suppression::DeferredBinding)?;
            if !safe_methods(table, true)? { return Ok(false); }
        }
        Ok(true)
    }

    // R derives names for one-dimensional arrays. getAttrib(names) can
    // ask dim for its length and dimnames for its first element before
    // returning the names vector. Guard all three before their first use.
    unsafe fn vector_names(&self, value: Sexp) -> Result<Sexp, Suppression> {
        let dim = (self.get_attrib)(value, self.symbol("dim").ok_or(Suppression::InspectionLimit)?);
        if dim != self.nil {
            if (self.altrep)(dim) != 0 { return Err(Suppression::UnsafeAltRep); }
            let labels = (self.get_attrib)(value, self.symbol("dimnames").ok_or(Suppression::InspectionLimit)?);
            if (self.altrep)(labels) != 0 { return Err(Suppression::UnsafeAltRep); }
        }
        let names = (self.get_attrib)(value, self.names);
        if (self.altrep)(names) != 0 { return Err(Suppression::UnsafeAltRep); }
        Ok(names)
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

    unsafe fn vector_members(&self, value: Sexp, direct: bool, preview: bool) -> Result<Members, Suppression> {
        self.check_deadline()?;
        let names = self.vector_names(value)?;
        if names == self.nil || (self.type_of)(names) != STRING { return Ok(Members::empty()); }
        let length = (self.xlength)(names);
        if length < 0 { return Ok(Members::empty()); }
        if !preview && length as usize > MAX_NAMES { return Err(Suppression::InspectionLimit); }
        let type_ = (self.type_of)(value);
        let direct = direct && matches!(type_, VECTOR | EXPRESSION);
        let mut members = Members::empty();
        let mut seen = HashSet::new();
        for index in 0..length.min(MAX_NAMES as isize) {
            if index % 32 == 0 { self.check_deadline()?; }
            let Some(name) = self.text((self.string_elt)(names, index)) else { continue; };
            if name.is_empty() || !seen.insert(name.clone()) { continue; }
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
        let names = self.vector_names(value)?;
        if names == self.nil || (self.type_of)(names) != STRING { return Ok(None); }
        let len = (self.xlength)(names);
        if len < 0 || index >= len as usize { return Ok(None); }
        Ok(self.text((self.string_elt)(names, index as isize)))
    }

    unsafe fn pair_members(&self, value: Sexp, direct: bool, preview: bool) -> Result<Members, Suppression> {
        let mut cursor = value;
        let mut members = Members::empty();
        let mut seen = HashSet::new();
        let mut scanned = 0;
        let direct = direct && matches!((self.type_of)(value), LIST | LANGUAGE);
        while cursor != self.nil && members.names.len() < MAX_NAMES && scanned < MAX_SCANNED_ENTRIES {
            if scanned % 32 == 0 { self.check_deadline()?; }
            scanned += 1;
            let tag = (self.tag)(cursor);
            if tag != self.nil {
                if let Some(name) = self.text((self.printname)(tag)) {
                    if !name.is_empty() && seen.insert(name.clone()) {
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
        if !preview && cursor != self.nil { return Err(Suppression::InspectionLimit); }
        Ok(members)
    }

    unsafe fn slot_names(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        let declared = self.declared_slots(value);
        if declared.is_ok() || (self.type_of)(value) != S4 { return declared; }
        // Plain S4 objects still carry their stored slots if the defining
        // package is absent. Basic extensions require the declaration above.
        let mut cursor = (self.attrib)(value);
        let mut names = Vec::new();
        let mut scanned = 0;
        while cursor != self.nil && names.len() < MAX_NAMES && scanned < MAX_SCANNED_ENTRIES {
            if scanned % 32 == 0 { self.check_deadline()?; }
            scanned += 1;
            let tag = (self.tag)(cursor);
            if tag != self.nil {
                if let Some(name) = self.text((self.printname)(tag)) {
                    if !name.is_empty() && name != "class" && name != "_S7_class" {
                        names.push(name);
                    }
                }
            }
            cursor = (self.cdr)(cursor);
        }
        if cursor != self.nil { return Err(Suppression::InspectionLimit); }
        Ok(names)
    }

    unsafe fn environment_names(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        self.environment_names_with_limit(value, MAX_NAMES)?.ok_or(Suppression::InspectionLimit)
    }

    // None means the environment exceeds its binding budget. A deadline or
    // unavailable API remains a transient inspection failure.
    unsafe fn environment_names_with_limit(&self, value: Sexp, limit: usize) -> Result<Option<Vec<String>>, Suppression> {
        self.check_deadline()?;
        if self.custom_database(value)? { return Err(Suppression::UnsafeEnvironment); }
        // R_lsInternal allocates and sorts every binding before returning.
        // Refuse large environments first; when the preflight API is unavailable,
        // avoid full enumeration rather than guessing about its cost.
        let Some(envlength) = self.envlength else { return Err(Suppression::InspectionLimit); };
        let bindings = envlength(value);
        if bindings < 0 { return Err(Suppression::InspectionLimit); }
        if bindings as usize > limit { return Ok(None); }
        self.check_deadline()?;
        // The C callback temporarily PROTECTs the allocation while adding
        // it to R's precious list; release it after converting the names.
        let names = if let Some(ls) = self.ls3 { ls(value, 1, 1) }
            else if let Some(ls) = self.ls2 { ls(value, 1) }
            else { return Err(Suppression::InspectionLimit); };
        if names.is_null() { return Err(Suppression::InspectionLimit); }
        if names == self.nil {
            (self.unprotect)(1); // The C guard also preserves a non-null R_NilValue.
            return Ok(Some(Vec::new()));
        }
        let result = (|| -> Result<Option<Vec<String>>, Suppression> {
            unsafe {
                if (self.altrep)(names) != 0 { return Err(Suppression::UnsafeAltRep); }
                let count = (self.xlength)(names);
                if count < 0 { return Err(Suppression::InspectionLimit); }
                if count as usize > limit { return Ok(None); }
                let mut members = Vec::new();
                for index in 0..count {
                    if index % 32 == 0 { self.check_deadline()?; }
                    let Some(name) = self.text((self.string_elt)(names, index)) else { continue; };
                    if !name.is_empty() { members.push(name); }
                }
                Ok(Some(members))
            }
        })();
        (self.unprotect)(1);
        result
    }

    unsafe fn environment_members(&self, value: Sexp, names: Vec<String>)
        -> Result<Members, Suppression> {
        let mut kinds = Vec::with_capacity(names.len());
        for (index, name) in names.iter().enumerate() {
            if index % 32 == 0 { self.check_deadline()?; }
            kinds.push(self.binding_kind(value, name)?);
        }
        Ok(Members { names, kinds, bracket_kind: 0, root_missing: false, receiver: None })
    }

    // A single bracket can introduce a column expression. For an exact
    // lookup, even a plain field suggestion requires verified storage access.
    unsafe fn storage_dispatch(&self, value: Sexp, target: Target) -> Result<bool, Suppression> {
        let direct = self.ordinary_dispatch(value, target.accessor())?;
        if !direct && target != Target::Bracket { return Err(Suppression::UnsafeDispatch); }
        Ok(direct)
    }

    // R Internals, "Prototypes for primitives": base stores the signatures
    // used by args() in separate closures. Index by the base primitive's
    // identity so that aliases and shadowed names resolve to the right one.
    // Both objects remain rooted in base for this single guarded request.
    unsafe fn primitive_prototypes(&self) -> HashMap<Sexp, Sexp> {
        let mut prototypes = HashMap::new();
        for table in [".ArgsEnv", ".GenericArgsEnv"] {
            let Ok(Some(env)) = self.binding(self.base_namespace, table) else { continue; };
            if (self.type_of)(env) != ENV { continue; }
            let Ok(names) = self.environment_names(env) else { continue; };
            for name in names {
                if self.check_deadline().is_err() { return prototypes; }
                let Ok(Some(primitive)) = self.binding(self.base_namespace, &name) else { continue; };
                if !matches!((self.type_of)(primitive), BUILTIN | SPECIAL) { continue; }
                let Ok(Some(prototype)) = self.binding(env, &name) else { continue; };
                if (self.type_of)(prototype) == CLOSURE {
                    prototypes.insert(primitive, prototype);
                }
            }
        }
        prototypes
    }

    unsafe fn stored_formals(&self, value: Sexp) -> Result<Sexp, Suppression> {
        let formals = self.formals.ok_or(Suppression::InspectionLimit)?;
        let closure = match (self.type_of)(value) {
            CLOSURE => value,
            BUILTIN | SPECIAL => *self.primitive_prototypes.get_or_init(|| self.primitive_prototypes())
                .get(&value).ok_or(Suppression::InspectionLimit)?,
            _ => return Err(Suppression::InspectionLimit),
        };
        Ok(formals(closure))
    }

    // Both consumers need the complete ordered names. Pass the pairlist cell
    // through without reading CAR: a names-only request never touches defaults.
    unsafe fn visit_formals(&self, value: Sexp, limit: usize,
        mut visit: impl FnMut(String, Sexp) -> Result<(), Suppression>) -> Result<(), Suppression> {
        let mut cursor = self.stored_formals(value)?;
        let mut seen = HashSet::new();
        while cursor != self.nil {
            self.check_deadline()?;
            if cursor.is_null() || (self.type_of)(cursor) != LIST || seen.len() >= limit {
                return Err(Suppression::InspectionLimit);
            }
            let tag = (self.tag)(cursor);
            if tag.is_null() || (self.type_of)(tag) != 1 { return Err(Suppression::InspectionLimit); }
            let name = self.text((self.printname)(tag)).ok_or(Suppression::InspectionLimit)?;
            if name.is_empty() || !seen.insert(name.clone()) { return Err(Suppression::InspectionLimit); }
            visit(name, cursor)?;
            cursor = (self.cdr)(cursor);
        }
        Ok(())
    }

    unsafe fn function_arguments(&self, value: Sexp) -> Result<Members, Suppression> {
        let mut members = Members::empty();
        self.visit_formals(value, 128, |name, _| {
            members.names.push(name);
            Ok(())
        })?;
        Ok(members)
    }

    unsafe fn names_for(&self, value: Sexp, target: Target) -> Result<Members, Suppression> {
        self.check_deadline()?;
        if value != self.nil && (self.type_of)(value) == ENV && self.custom_database(value)? {
            return Err(Suppression::UnsafeEnvironment);
        }
        match target {
            Target::FunctionArguments => return self.function_arguments(value),
            Target::Dollar | Target::ClassDollar =>
                return self.class_members(value, Target::Dollar, target == Target::ClassDollar),
            Target::Slot | Target::ClassSlot =>
                return self.class_members(value, Target::Slot, target == Target::ClassSlot),
            _ => {}
        }
        let environment = (self.type_of)(value) == ENV;
        if environment && target != Target::DoubleBracket { return Ok(Members::empty()); }
        let direct = self.storage_dispatch(value, target)?;
        if environment {
            return self.stored_members(value, true, true);
        }
        self.storage_members(value, target, direct)
    }

    unsafe fn storage_members(&self, value: Sexp, target: Target, direct: bool) -> Result<Members, Suppression> {
        let kind = (self.type_of)(value);
        if target == Target::Dollar && !matches!(kind, VECTOR | EXPRESSION | LIST | LANGUAGE) {
            return Ok(Members::empty());
        }
        // Exact keys in a verified [[ preview remain valid beyond the name
        // limit. Accessor tables require complete sets to resolve shadowing.
        let preview = target == Target::DoubleBracket;
        let mut members = if matches!(kind, LIST | LANGUAGE | DOTS) {
            self.pair_members(value, direct, preview)?
        } else if matches!(kind, VECTOR | EXPRESSION | LOGICAL | INTEGER | REAL | COMPLEX | STRING | RAW) {
            self.vector_members(value, direct, preview)?
        } else {
            Members::empty()
        };
        if direct && target == Target::Bracket {
            members.bracket_kind = frame_kind(&self.classes(value)?).map_or(0, |kind| kind as u8);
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
            let names = self.vector_names(value)?;
            if names == self.nil || (self.type_of)(names) != STRING { return Ok(None); }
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
                if kind == ENV && self.custom_database(value)? { return Err(Suppression::UnsafeEnvironment); }
                if let Step::Field(name) | Step::Slot(name) = &step {
                    return Ok(self.class_member(value, step.accessor(), name)?.map(View::Object));
                }
                if !matches!(kind, ENV | VECTOR | EXPRESSION | LIST | LANGUAGE) ||
                    (kind == ENV && !matches!(step, Step::NamedIndex(_))) {
                    return Ok(None);
                }
                if !self.ordinary_dispatch(value, step.accessor())? {
                    return Err(Suppression::UnsafeDispatch);
                }
                // data.table's [ selects rows or performs joins, unlike list
                // and data.frame column slices. Do not invent a storage view
                // of that result or execute its indexing method to obtain one.
                if matches!(step, Step::SliceIndex(_) | Step::SliceName(_)) &&
                    frame_kind(&self.classes(value)?) == Some(FrameKind::DataTable) {
                    return Err(Suppression::UnsafeDispatch);
                }
                match step {
                    Step::NamedIndex(ref name) => Ok(self.stored_member(value, name, false)?.map(View::Object)),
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

    unsafe fn binding_kind(&self, env: Sexp, name: &str) -> Result<u8, Suppression> {
        match self.stored_binding(env, name) {
            Ok(Some(value)) => Ok(self.cached_value(value).map_or(3, |stored| self.stored_kind(stored))),
            Ok(None) => Ok(0),
            Err(Suppression::ActiveBinding) => Ok(2),
            Err(reason) => Err(reason),
        }
    }

    unsafe fn inspect(&self, query: &MemberQuery) -> Result<Inspection, Suppression> {
        self.check_deadline()?;
        self.validate_accessors(query)?;
        let root = match self.root_binding(query)? {
            RootBinding::Missing => return Ok(Inspection::Available(Members::missing())),
            RootBinding::NotCallable => return Ok(Inspection::NotCallable),
            RootBinding::Package(raw) => {
                if query.target == Target::Binding || (query.target.is_arguments() && query.steps.is_empty()) {
                    return Ok(Inspection::PackageBinding);
                }
                // Already materialized package receivers have ordinary live
                // storage too. Read that current value when it is available.
                let Some(value) = self.cached_value(raw) else { return Ok(Inspection::PackageBinding); };
                value
            }
            RootBinding::Stored(_) if query.target == Target::Binding => return Ok(Inspection::Opaque),
            RootBinding::Stored(value) => value,
        };
        (self.protect)(root);
        let mut protected = 1;
        let outcome = (|| -> Result<Inspection, Suppression> {
            unsafe {
                let mut current = View::Object(root);
                for step in &query.steps {
                    let Some(next) = self.step(current, step)? else {
                        return if query.target.is_arguments() { Err(Suppression::InspectionLimit) }
                            else { Ok(Inspection::Available(Members::empty())) };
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
                        if query.target == Target::FunctionSignature {
                            return self.function_signature(value).map(Inspection::FunctionSignature)
                                .ok_or(Suppression::InspectionLimit);
                        }
                        self.names_for(value, query.target).map(Inspection::Available)
                    }
                    View::Slice { source, index } => {
                        if query.target.is_arguments() { return Err(Suppression::InspectionLimit); }
                        if matches!(query.target, Target::Slot | Target::ClassSlot) { return Ok(Inspection::Available(Members::empty())); }
                        let ordinary = self.storage_dispatch(source, query.target)?;
                        let names: Vec<String> = self.name_at(source, index)?.into_iter().collect();
                        let kind = if ordinary {
                            self.item(source, index)?.map(|stored| self.stored_kind(stored)).unwrap_or(0)
                        } else { 0 };
                        let kinds = names.iter().map(|_| kind).collect();
                        // Supported one-column data.frame slices retain their
                        // class, including repeated slices of the same view.
                        // step() rejects custom dispatch and data.table slices
                        // before creating a view; no extraction method runs here.
                        let bracket_kind = if ordinary && query.target == Target::Bracket {
                            frame_kind(&self.classes(source)?).map_or(0, |kind| kind as u8)
                        } else { 0 };
                        Ok(Inspection::Available(Members { names, kinds, bracket_kind, root_missing: false, receiver: None }))
                    }
                }
            }
        })();
        (self.unprotect)(protected);
        match outcome {
            Ok(Inspection::Available(members)) if query.target == Target::FunctionArguments => Ok(Inspection::FunctionArguments(members.names)),
            Ok(result) => Ok(result),
            Err(Suppression::InspectionLimit) if query.search_path && query.target.is_arguments() => Ok(Inspection::Opaque),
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
            if let Target::Workspace { search_only } = query.target {
                native.workspace(search_only).map(Inspection::Workspace)
            } else if matches!(query.target, Target::FunctionSource | Target::FunctionSourceValue) {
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
            target: Target::DoubleBracket, utf8_byte_escapes: false, search_path: false,
        }));
        bytes[0] |= 0x80;
        assert!(MemberQuery::decode(&bytes).unwrap().utf8_byte_escapes);
        bytes[0] = 4;
        assert_eq!(MemberQuery::decode(&bytes), None, "function source cannot traverse selectors");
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
            root: "task".to_owned(), steps: Vec::new(), target: Target::Dollar, utf8_byte_escapes: false, search_path: false,
        }));
        root[0] = 4;
        assert_eq!(MemberQuery::decode(&root), Some(MemberQuery {
            root: "task".to_owned(), steps: Vec::new(), target: Target::FunctionSource, utf8_byte_escapes: false, search_path: false,
        }));
        root[0] = 10;
        assert_eq!(MemberQuery::decode(&root), None);
        let mut workspace = vec![10, 0];
        name(".GlobalEnv", &mut workspace);
        for code in [10, 12] {
            workspace[0] = code;
            assert_eq!(MemberQuery::decode(&workspace).unwrap().target, Target::Workspace { search_only: code == 12 });
            workspace[0] |= 0x40;
            assert_eq!(MemberQuery::decode(&workspace), None);
        }
        for (code, target) in [(8, Target::ClassDollar), (9, Target::ClassSlot), (11, Target::FunctionSignature)] {
            root[0] = code;
            assert_eq!(MemberQuery::decode(&root), None);
            root[0] |= 0x40;
            assert_eq!(MemberQuery::decode(&root).unwrap().target, target);
        }
        root[0] = 6;
        assert_eq!(MemberQuery::decode(&root), None, "binding queries require search-path semantics");
        root[0] = 0x46;
        assert_eq!(MemberQuery::decode(&root).unwrap().target, Target::Binding);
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
