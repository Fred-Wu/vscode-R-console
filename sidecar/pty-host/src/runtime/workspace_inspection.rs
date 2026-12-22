// A workspace refresh is automatic. Build its metadata in a single guarded
// read on the R thread, including the binding check and the value read.
use super::*;
use crate::protocol::MAX_FRAME_BYTES;

// Whole environments have a larger enumeration budget than member completion.
const MAX_WORKSPACE_BINDINGS: usize = 10_000;
// Each name requires guarded R calls and a decoded string in the frontend.
// Bound this optional work independently of the per-list and byte limits.
const MAX_WORKSPACE_LIST_NAMES: usize = 64 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Workspace {
    pub search: Vec<String>,
    pub globals: Vec<Global>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Global {
    pub name: String,
    pub kind: &'static str,
    pub classes: Vec<String>,
    pub signature: String,
    pub names: Vec<String>,
    pub slots: Vec<String>,
}

impl Native {
    pub(super) unsafe fn workspace(&self, search_only: bool) -> Result<Workspace, Suppression> {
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
        if search_only { return Ok(Workspace { search, globals: Vec::new() }); }
        // A known capacity limit must replace the old snapshot even if the
        // affected section cannot be published. Busy sessions and deadlines
        // still return unavailable, so the proxy can keep a valid snapshot.
        // Reserve the entire current symbol set before collecting optional
        // metadata. A slow preview must never revive deleted bindings.
        let mut globals: Vec<_> = self.environment_names_with_limit(self.global, MAX_WORKSPACE_BINDINGS)?.unwrap_or_default()
            .into_iter().filter(|name| !name.starts_with('.'))
            .map(|name| Global { name, kind: "unknown", ..Global::default() }).collect();
        // Include the reserved protocol fields and the longest possible kind.
        let required = 1 + 2 * 4 + search.iter().map(|s| 4 + s.len()).sum::<usize>()
            + globals.iter().map(|item| 8 * 4 + item.name.len() + "active_binding".len()).sum::<usize>();
        let Some(mut budget) = MAX_FRAME_BYTES.checked_sub(required) else {
            return Ok(Workspace { search, globals: Vec::new() });
        };
        let mut lists = Vec::new();
        for (index, item) in globals.iter_mut().enumerate() {
            match self.stored_binding(self.global, &item.name) {
                Err(Suppression::ActiveBinding) => item.kind = "active_binding",
                Err(Suppression::InspectionLimit) => break,
                Err(reason) => return Err(reason),
                Ok(None) => continue,
                Ok(Some(raw)) => match self.cached_value(raw) {
                    Some(value) => {
                        self.workspace_item(value, item);
                        // Never ask an ALTREP object for its length or elements.
                        let kind = (self.type_of)(value);
                        if kind == LIST {
                            // Pairlists have no constant-time length. Defer
                            // their bounded walk until after smaller vectors.
                            lists.push((MAX_NAMES, index));
                        } else if kind == VECTOR && (self.altrep)(value) == 0 {
                            if let Ok(size) = usize::try_from((self.xlength)(value)) {
                                lists.push((size.min(MAX_NAMES), index));
                            }
                        }
                    }
                    None => item.kind = "promise",
                },
            }
            let bytes = item.signature.len() +
                item.slots.iter().chain(&item.classes).map(|s| 4 + s.len()).sum::<usize>();
            if let Some(left) = budget.checked_sub(bytes) {
                budget = left;
            } else {
                *item = Global {
                    name: std::mem::take(&mut item.name), kind: item.kind,
                    ..Global::default()
                };
            }
        }
        self.workspace_list_names(&mut globals, lists, budget);
        Ok(Workspace { search, globals })
    }

    unsafe fn workspace_list_names(&self, globals: &mut [Global], mut lists: Vec<(usize, usize)>, mut budget: usize) {
        // Small schemas first, with the enumeration order breaking ties.
        // Recheck the binding instead of retaining unprotected R pointers.
        lists.sort_unstable();
        let mut remaining = MAX_WORKSPACE_LIST_NAMES;
        for (count, index) in lists {
            if remaining == 0 || budget < 4 || self.check_deadline().is_err() { break; }
            let item = &mut globals[index];
            let Ok(Some(value)) = self.binding(self.global, &item.name) else { continue; };
            // If the class could not be read or fit in the snapshot, stored
            // names would be indistinguishable from ordinary list fields.
            if item.classes.is_empty() && (self.is_object)(value) != 0 { continue; }
            let mut cursor = value;
            let names = if (self.type_of)(value) == LIST {
                None
            } else {
                if count > remaining || count * 4 > budget { continue; }
                if (self.type_of)(value) != VECTOR || (self.altrep)(value) != 0 { continue; }
                let Ok(names) = self.vector_names(value) else { continue; };
                if (self.type_of)(names) != STRING ||
                    (self.xlength)(names) < count as isize { continue; }
                Some(names)
            };
            let mut preview = if names.is_some() { Vec::with_capacity(count) } else { Vec::new() };
            let mut bytes = 0;
            for i in 0..count {
                if i % 32 == 0 && self.check_deadline().is_err() { return; }
                let name = if let Some(names) = names {
                    self.text((self.string_elt)(names, i as isize))
                } else {
                    // Read tags directly. Asking R for the names attribute of
                    // a pairlist would allocate names for the entire chain.
                    if cursor == self.nil { break; }
                    if (self.type_of)(cursor) != LIST { return; }
                    let tag = (self.tag)(cursor);
                    cursor = (self.cdr)(cursor);
                    if tag == self.nil { None } else { self.text((self.printname)(tag)) }
                }.unwrap_or_default();
                bytes += 4 + name.len();
                if bytes > budget || i >= remaining { return; }
                preview.push(name);
            }
            if preview.iter().all(String::is_empty) { continue; }
            budget -= bytes;
            remaining -= preview.len();
            item.names = preview;
        }
    }

    unsafe fn workspace_item(&self, value: Sexp, item: &mut Global) {
        let kind = (self.type_of)(value);
        let is_s4 = (self.is_s4)(value) != 0;
        item.kind = match kind {
            0 => "NULL", 1 => "symbol", LIST => "pairlist", CLOSURE => "closure",
            ENV => "environment", LANGUAGE => "language", SPECIAL => "special",
            BUILTIN => "builtin", LOGICAL => "logical", INTEGER => "integer", REAL => "double",
            COMPLEX => "complex", STRING => "character", VECTOR => "list", EXPRESSION => "expression",
            // R uses the same storage code for S4 and ordinary OBJSXP
            // instances (including S7). typeof() distinguishes the S4 flag.
            22 => "externalptr", RAW => "raw", S4 if is_s4 => "S4", S4 => "object", _ => "unknown",
        };
        item.classes = self.classes(value).unwrap_or_default();
        if is_s4 { item.slots = self.slot_names(value).unwrap_or_default(); }
        if matches!(kind, CLOSURE | BUILTIN | SPECIAL) {
            item.signature = self.function_signature(value).unwrap_or_default();
        }
    }
}
