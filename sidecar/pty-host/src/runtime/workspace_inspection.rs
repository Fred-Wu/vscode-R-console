// A workspace refresh is automatic. Build its metadata in a single guarded
// read on the R thread, including the binding check and the value read.
use super::*;
use crate::protocol::MAX_FRAME_BYTES;

// Whole environments have a larger enumeration budget than member completion.
const MAX_WORKSPACE_BINDINGS: usize = 10_000;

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
        let namespaces = self.environment_names_with_limit(self.namespace_registry, MAX_WORKSPACE_BINDINGS)?;
        let mut globals = Vec::new();
        let mut budget = MAX_FRAME_BYTES;
        for name in self.environment_names_with_limit(self.global, MAX_WORKSPACE_BINDINGS)? {
            if name.starts_with('.') { continue; }
            let mut item = Global { name, ..Global::default() };
            match self.stored_binding(self.global, &item.name) {
                Err(Suppression::ActiveBinding) => item.kind = "active_binding",
                Err(reason) => return Err(reason),
                Ok(None) => continue,
                Ok(Some(raw)) => match self.cached_value(raw) {
                    Some(value) => self.workspace_item(value, &mut item)?,
                    None => item.kind = "promise",
                },
            }
            let bytes = item.name.len() + item.signature.len() + item.names.iter()
                .chain(&item.slots).chain(&item.classes).map(|s| 4 + s.len()).sum::<usize>();
            budget = budget.checked_sub(bytes).ok_or(Suppression::InspectionLimit)?;
            globals.push(item);
        }
        Ok(Workspace { search, namespaces, globals })
    }

    unsafe fn workspace_item(&self, value: Sexp, item: &mut Global) -> Result<(), Suppression> {
        let kind = (self.type_of)(value);
        item.kind = match kind {
            0 => "NULL", 1 => "symbol", LIST => "pairlist", CLOSURE => "closure",
            ENV => "environment", LANGUAGE => "language", SPECIAL => "special",
            BUILTIN => "builtin", LOGICAL => "logical", INTEGER => "integer", REAL => "double",
            COMPLEX => "complex", STRING => "character", VECTOR => "list", EXPRESSION => "expression",
            22 => "externalptr", RAW => "raw", S4 => "S4", _ => "unknown",
        };
        item.classes = self.classes(value).unwrap_or_default();
        // ALTREP length and element access can enter external code. Read
        // only attributes and stored vector lengths for ordinary objects.
        if (self.altrep)(value) != 0 { return Ok(()); }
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
        if (self.is_s4)(value) != 0 { item.slots = self.slot_names(value).unwrap_or_default(); }
        if kind == VECTOR {
            let names = (self.get_attrib)(value, self.names);
            if (self.type_of)(names) == STRING && (self.altrep)(names) == 0 {
                for i in 0..(self.xlength)(names).min(MAX_NAMES as isize) {
                    if i % 32 == 0 { self.check_deadline()?; }
                    item.names.push(self.text((self.string_elt)(names, i)).unwrap_or_default());
                }
            }
        }
        if let Some(integer) = self.integer_elt {
            if kind == VECTOR && item.classes.iter().any(|class| class == "data.frame") {
                if let (Some(rows), Some(cols)) = (self.row_count(value), item.length) {
                    item.dim = vec![rows, cols];
                }
            } else {
                let dim = self.attribute(value, "dim")?;
                if (self.type_of)(dim) == INTEGER && (self.altrep)(dim) == 0 && (self.xlength)(dim) <= 128 {
                    item.dim = (0..(self.xlength)(dim)).map(|i| integer(dim, i) as usize).collect();
                }
            }
        }
        Ok(())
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
