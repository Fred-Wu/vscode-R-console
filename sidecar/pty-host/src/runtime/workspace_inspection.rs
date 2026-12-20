// A workspace refresh is automatic. Build its metadata in a single guarded
// read on the R thread, including the binding check and the value read.
use super::*;
use crate::protocol::MAX_FRAME_BYTES;
use std::collections::HashMap;

// Whole environments have a larger enumeration budget than member completion.
const MAX_WORKSPACE_BINDINGS: usize = 10_000;
// Each name requires guarded R calls and a decoded string in the frontend.
// Bound this optional work independently of the per-list and byte limits.
const MAX_WORKSPACE_LIST_NAMES: usize = 64 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Workspace {
    pub search: Vec<String>,
    pub namespaces: Vec<String>,
    pub globals: Vec<Global>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Global {
    pub name: String,
    pub kind: &'static str,
    pub classes: Vec<String>,
    pub length: Option<usize>,
    pub signature: String,
    pub names: Vec<String>,
    pub slots: Vec<String>,
    pub dim: Vec<usize>,
}

impl Native {
    pub(super) unsafe fn workspace(&self) -> Result<Workspace, Suppression> {
        let mut search = Vec::new();
        let mut env = (self.enclosing_env)(self.global);
        while env != self.empty_env {
            self.check_deadline()?;
            if search.len() >= 256 || (self.type_of)(env) != ENV { return Err(Suppression::InspectionLimit); }
            if env == self.base_env {
                search.push("package:base".to_owned());
            } else if let Some(name) = self.scalar_text(self.attribute(env, "name")?) {
                search.push(name);
            }
            env = (self.enclosing_env)(env);
        }
        // A known capacity limit must replace the old snapshot even if the
        // affected section cannot be published. Busy sessions and deadlines
        // still return unavailable, so the proxy can keep a valid snapshot.
        let namespaces = self.environment_names_with_limit(self.namespace_registry, MAX_WORKSPACE_BINDINGS)?
            .unwrap_or_default();
        // Reserve the entire current symbol set before collecting optional
        // metadata. A slow preview must never revive deleted bindings.
        let mut globals: Vec<_> = self.environment_names_with_limit(self.global, MAX_WORKSPACE_BINDINGS)?.unwrap_or_default()
            .into_iter().filter(|name| !name.starts_with('.'))
            .map(|name| Global { name, kind: "unknown", ..Global::default() }).collect();
        // Status byte, search and namespace counts, then eight length/count
        // prefixes per global with room for its type and decimal length.
        let required = 1 + 2 * 4 + search.iter().chain(&namespaces).map(|s| 4 + s.len()).sum::<usize>()
            + globals.iter().map(|item| 8 * 4 + item.name.len() + "active_binding".len() + 20).sum::<usize>();
        let Some(mut budget) = MAX_FRAME_BYTES.checked_sub(required) else {
            return Ok(Workspace { search, namespaces, globals: Vec::new() });
        };
        let mut lists = Vec::new();
        let mut length_dispatch = HashMap::new();
        for (index, item) in globals.iter_mut().enumerate() {
            match self.stored_binding(self.global, &item.name) {
                Err(Suppression::ActiveBinding) => item.kind = "active_binding",
                Err(Suppression::InspectionLimit) => break,
                Err(reason) => return Err(reason),
                Ok(None) => continue,
                Ok(Some(raw)) => match self.cached_value(raw) {
                    Some(value) => {
                        self.workspace_item(value, item);
                        // A preview describes stored fields. Its size is independent
                        // of the element count reported by the object's class.
                        if let ("list", Some(size)) = (item.kind, item.length) {
                            lists.push((size.min(MAX_NAMES), index));
                        }
                        if let Some(size) = item.length {
                            if (self.is_object)(value) != 0 {
                                item.length = self.workspace_length(value, &item.classes, size, &mut length_dispatch);
                            }
                        }
                    }
                    None => item.kind = "promise",
                },
            }
            let bytes = item.signature.len() + item.dim.len() * (4 + 20) +
                item.slots.iter().chain(&item.classes).map(|s| 4 + s.len()).sum::<usize>();
            if let Some(left) = budget.checked_sub(bytes) {
                budget = left;
            } else {
                *item = Global {
                    name: std::mem::take(&mut item.name), kind: item.kind, length: item.length,
                    ..Global::default()
                };
            }
        }
        self.workspace_list_names(&mut globals, lists, budget);
        Ok(Workspace { search, namespaces, globals })
    }

    unsafe fn workspace_length(&self, value: Sexp, classes: &[String], size: usize,
        dispatch: &mut HashMap<Vec<String>, bool>) -> Option<usize> {
        if classes.is_empty() || (self.is_s4)(value) != 0 { return None; }
        // Reuse the method identity check only within this idle snapshot.
        // A custom or unresolved length method can report an arbitrary size.
        let known = dispatch.entry(classes.to_vec()).or_insert_with(||
            self.ordinary_s3_dispatch(self.global, value, "length", true).unwrap_or(false));
        if !*known { return None; }
        if !classes.iter().any(|class| class == "POSIXlt") { return Some(size); }

        // Base length.POSIXlt takes the longest component, including when
        // components have different lengths. Never dispatch on a component.
        if (self.type_of)(value) != VECTOR || size == 0 || size > MAX_NAMES { return None; }
        let mut length = 0;
        for i in 0..size {
            self.check_deadline().ok()?;
            let part = (self.vector_elt)(value, i as isize);
            if !matches!((self.type_of)(part), INTEGER | REAL | STRING) ||
                (self.altrep)(part) != 0 || (self.is_object)(part) != 0 { return None; }
            length = length.max(usize::try_from((self.xlength)(part)).ok()?);
        }
        Some(length)
    }

    unsafe fn workspace_list_names(&self, globals: &mut [Global], mut lists: Vec<(usize, usize)>, mut budget: usize) {
        // Small schemas first, with the enumeration order breaking ties.
        // Recheck the binding instead of retaining unprotected R pointers.
        lists.sort_unstable();
        let mut remaining = MAX_WORKSPACE_LIST_NAMES;
        for (count, index) in lists {
            if count > remaining || count * 4 > budget || self.check_deadline().is_err() { break; }
            let item = &mut globals[index];
            let Ok(Some(value)) = self.binding(self.global, &item.name) else { continue; };
            if (self.type_of)(value) != VECTOR || (self.altrep)(value) != 0 { continue; }
            let names = (self.get_attrib)(value, self.names);
            if (self.type_of)(names) != STRING || (self.altrep)(names) != 0 ||
                (self.xlength)(names) < count as isize { continue; }
            let mut preview = Vec::with_capacity(count);
            let mut bytes = 0;
            for i in 0..count {
                if i % 32 == 0 && self.check_deadline().is_err() { break; }
                let name = self.text((self.string_elt)(names, i as isize)).unwrap_or_default();
                bytes += 4 + name.len();
                if bytes > budget { break; }
                preview.push(name);
            }
            if preview.len() != count { break; }
            budget -= bytes;
            remaining -= count;
            item.names = preview;
        }
    }

    unsafe fn workspace_item(&self, value: Sexp, item: &mut Global) {
        let kind = (self.type_of)(value);
        item.kind = match kind {
            0 => "NULL", 1 => "symbol", LIST => "pairlist", CLOSURE => "closure",
            ENV => "environment", LANGUAGE => "language", SPECIAL => "special",
            BUILTIN => "builtin", LOGICAL => "logical", INTEGER => "integer", REAL => "double",
            COMPLEX => "complex", STRING => "character", VECTOR => "list", EXPRESSION => "expression",
            22 => "externalptr", RAW => "raw", S4 => "S4", _ => "unknown",
        };
        item.classes = self.classes(value).unwrap_or_default();
        if (self.is_s4)(value) != 0 { item.slots = self.slot_names(value).unwrap_or_default(); }
        // ALTREP length and element access can enter external code. Read
        // only attributes and stored vector lengths for ordinary objects.
        if (self.altrep)(value) != 0 { return; }
        match kind {
            ENV if !self.custom_database(value).unwrap_or(true) => {
                item.length = self.envlength.and_then(|len| usize::try_from(len(value)).ok());
            }
            CLOSURE => {
                item.signature = self.workspace_signature(value).unwrap_or_default();
                item.length = Some(1);
            }
            SPECIAL | BUILTIN => item.length = Some(1),
            0 | LOGICAL | INTEGER | REAL | COMPLEX | STRING | VECTOR | EXPRESSION | RAW => {
                item.length = usize::try_from((self.xlength)(value)).ok();
            }
            _ => {}
        }
        if let Some(integer) = self.integer_elt {
            if kind == VECTOR && item.classes.iter().any(|class| class == "data.frame") {
                if let (Some(rows), Some(cols)) = (self.row_count(value), item.length) {
                    item.dim = vec![rows, cols];
                }
            } else {
                let Ok(dim) = self.attribute(value, "dim") else { return; };
                if (self.type_of)(dim) == INTEGER && (self.altrep)(dim) == 0 && (self.xlength)(dim) <= 128 {
                    item.dim = (0..(self.xlength)(dim)).map(|i| integer(dim, i) as usize).collect();
                }
            }
        }
    }

    // Rf_getAttrib expands compact row names. Read the stored count instead.
    unsafe fn row_count(&self, value: Sexp) -> Option<usize> {
        let tag = self.symbol("row.names")?;
        let mut attrs = (self.attrib)(value);
        for _ in 0..128 {
            if attrs == self.nil { break; }
            if (self.tag)(attrs) == tag {
                let rows = self.car?(attrs);
                let kind = (self.type_of)(rows);
                if !matches!(kind, INTEGER | STRING) || (self.altrep)(rows) != 0 { break; }
                let count = (self.xlength)(rows);
                if kind == INTEGER && count == 2 && self.integer_elt?(rows, 0) == i32::MIN {
                    return Some(self.integer_elt?(rows, 1).unsigned_abs() as usize);
                }
                return usize::try_from(count).ok();
            }
            attrs = (self.cdr)(attrs);
        }
        None
    }
}
