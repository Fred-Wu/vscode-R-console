// Shared class and accessor resolution for member lists, traversal and
// callable inspection. Every SEXP here is borrowed for one guarded request.
use super::*;

struct S3Method {
    index: usize,
    value: Sexp,
    namespace: Option<Sexp>,
}

enum Access {
    Storage,
    Slots,
    Definition { index: usize },
    Properties { index: usize, declarations: Sexp },
    Lookup { index: usize, sources: Vec<Source> },
    Unknown,
    Empty,
}

// S7 class definitions are themselves S7 objects. Their @ accessor accepts
// these public attributes even when the definition has no class descriptor.
const CLASS_PROPERTIES: &[&str] = &[
    "name", "parent", "package", "properties", "abstract", "constructor", "validator",
];

// Each source represents one name test and the corresponding read. A
// computed branch still shadows later sources for every name it accepts.
struct Source {
    storage: Sexp,
    include_hidden: bool,
    direct: bool,
}

fn alias_value(aliases: &[(Sexp, Sexp)], symbol: Sexp) -> Sexp {
    aliases.iter().find(|(var, _)| *var == symbol).map_or(symbol, |(_, value)| *value)
}

impl Native {
    unsafe fn class_access(&self, value: Sexp, classes: &[String], operator: &str)
        -> Result<Access, Suppression> {
        let slot = operator == "@";
        if (self.is_s4)(value) != 0 {
            return Ok(if slot { Access::Slots } else { Access::Unknown });
        }
        let default = if slot { Access::Empty } else { Access::Storage };
        if (self.is_object)(value) == 0 { return Ok(default); }

        let selected = match self.s3_method(classes, operator) {
            Ok(None) => return Ok(default),
            Ok(Some(selected)) if (self.type_of)(selected.value) == CLOSURE => selected,
            Ok(_) | Err(Suppression::UnsafeDispatch) => return Ok(Access::Unknown),
            Err(reason) => return Err(reason),
        };
        let S3Method { index, value: method, .. } = selected;
        if slot && classes[index] == "S7_object" {
            // Class metadata alone cannot identify the effective @ method.
            let Some(ns) = self.binding(self.namespace_registry, "S7")? else { return Ok(Access::Unknown); };
            if (self.type_of)(ns) != ENV || self.stored_binding(ns, "@.S7_object")?
                .and_then(|raw| self.cached_value(raw)) != Some(method) { return Ok(Access::Unknown); }
            return match self.property_declarations(value)? {
                Some(declarations) => Ok(Access::Properties { index, declarations }),
                None if (self.type_of)(value) == CLOSURE && classes.iter().any(|s| s == "S7_class") =>
                    Ok(Access::Definition { index }),
                None => Ok(Access::Unknown),
            };
        }
        Ok(self.lookup_branches(value, method, index).unwrap_or(Access::Unknown))
    }

    // Resolve in inheritance order. A delayed registration can prove the
    // package identity even when its target closure has never been loaded.
    unsafe fn s3_method(&self, classes: &[String], operator: &str) -> Result<Option<S3Method>, Suppression> {
        let mut selected: Option<S3Method> = None;
        let verified = self.check_s3_methods(self.global, classes, operator, |index, env, symbol| {
            if selected.as_ref().is_some_and(|prior| index > prior.index) { return Ok(true); }
            if index == classes.len() || (self.active)(symbol, env) != 0 { return Ok(false); }
            let raw = (self.find)(env, symbol);
            let (value, namespace) = match self.cached_value(raw) {
                Some(value) if (self.type_of)(value) == CLOSURE =>
                    (value, self.closure_env.map(|enclosing| enclosing(value))),
                None => {
                    let Some((method, home)) = self.registered_target(raw)? else { return Ok(false); };
                    (method, Some(home))
                }
                _ => return Ok(false),
            };
            if selected.as_ref().is_some_and(|prior| index == prior.index && prior.value != value) {
                return Ok(false);
            }
            selected = Some(S3Method { index, value, namespace });
            Ok(true)
        })?;
        if !verified { return Err(Suppression::UnsafeDispatch); }
        Ok(selected)
    }

    unsafe fn scalar_text(&self, value: Sexp) -> Option<String> {
        if (self.type_of)(value) != STRING || (self.altrep)(value) != 0 || (self.xlength)(value) != 1 {
            return None;
        }
        self.text((self.string_elt)(value, 0)).filter(|name| !name.is_empty())
    }

    // Only the stored prefix reaches R. Verify the effective accessor against
    // its namespace and exclude object-specific overrides before consulting Rd.
    pub(super) unsafe fn method_owner(&self, value: Sexp, step: &Step) -> Result<Vec<String>, Suppression> {
        let refuse = Suppression::UnsafeDispatch;
        let (Step::Field(name) | Step::Slot(name)) = step else { return Err(refuse); };
        if (self.is_s4)(value) != 0 || (self.is_object)(value) == 0 { return Err(refuse); }
        match (self.type_of)(value) {
            ENV if self.stored_binding(value, name)?.is_none() => {}
            VECTOR if (self.altrep)(value) == 0 && self.index_of(value, name, false)?.is_none() => {}
            _ => return Err(refuse),
        }
        let op = step.accessor();
        let classes = self.classes(value)?;
        let method = self.s3_method(&classes, op)?.ok_or(refuse)?;
        let ns = method.namespace.ok_or(refuse)?;
        let (info, spec, package) = self.namespace_info(ns).ok_or(refuse)?;
        let class = &classes[method.index];
        if (self.xlength)(spec) != 2 { return Err(refuse); }
        let version = self.text((self.string_elt)(spec, 1)).ok_or(refuse)?;
        let path = self.scalar_text(self.binding(info, "path")?.ok_or(refuse)?).ok_or(refuse)?;
        let mut identity = vec![package, version, path, class.clone()];

        // R uses either a character or list matrix for registrations. Only include
        // classes whose operator still selects this installation's binding.
        let methods = self.binding(info, "S3methods")?.ok_or(refuse)?;
        let dim = self.attribute(methods, "dim")?;
        let kind = (self.type_of)(methods);
        if !matches!(kind, VECTOR | STRING) || (self.altrep)(methods) != 0 ||
            (self.type_of)(dim) != INTEGER || (self.altrep)(dim) != 0 || (self.xlength)(dim) != 2 {
            return Err(refuse);
        }
        let integer = self.integer_elt.ok_or(refuse)?;
        let rows = integer(dim, 0) as usize;
        if rows > MAX_SCANNED_ENTRIES || integer(dim, 1) != 4 || (self.xlength)(methods) as usize != rows * 4 {
            return Err(refuse);
        }
        let entry = |index: usize| if kind == STRING {
            self.text((self.string_elt)(methods, index as isize)).filter(|s| !s.is_empty())
        } else {
            self.scalar_text((self.vector_elt)(methods, index as isize))
        };
        for i in 0..rows {
            self.check_deadline()?;
            if entry(i).as_deref() != Some(op) { continue; }
            let Some(candidate) = entry(rows + i) else { continue; };
            let Some(raw) = self.stored_binding(ns, &format!("{op}.{candidate}"))? else { continue; };
            let expected = self.cached_value(raw).unwrap_or(raw);
            if candidate == *class {
                if expected != method.value { return Err(refuse); }
            } else if !matches!(self.s3_method(std::slice::from_ref(&candidate), op),
                Ok(Some(found)) if found.value == expected) { continue; }
            if identity.len() >= 132 { return Err(Suppression::InspectionLimit); }
            identity.push(candidate);
        }
        if !identity[4..].contains(class) { return Err(refuse); }
        Ok(identity)
    }

    pub(super) unsafe fn class_members(&self, value: Sexp, target: Target, typed: bool)
        -> Result<Members, Suppression> {
        let operator = target.accessor();
        let classes = self.classes(value)?;
        let access = self.class_access(value, &classes, operator)?;
        let mut members = Members::empty();
        let accessor = match access {
            Access::Empty => Accessor::Unknown,
            Access::Slots => {
                // An S4 extension of basic storage has an implicit .Data
                // slot. Preserve the published schema for this case.
                if (self.type_of)(value) != S4 { return Err(Suppression::InspectionLimit); }
                for name in self.slot_names(value)? {
                    let stored = self.attribute(value, &name)?;
                    members.kinds.push(self.stored_kind(stored));
                    members.names.push(name);
                }
                Accessor::Slot
            }
            Access::Definition { index } => {
                for &name in CLASS_PROPERTIES {
                    let stored = self.attribute(value, name)?;
                    if stored == self.nil { continue; }
                    members.names.push(name.to_owned());
                    members.kinds.push(self.property_kind(Some(stored)));
                }
                Accessor::Method { operator, index }
            }
            Access::Properties { index, declarations } => {
                let count = self.list_size(declarations)?;
                for i in 0..count {
                    let name = self.name_at(declarations, i)?.ok_or(Suppression::UnsafeDispatch)?;
                    let stored = self.stored_property(value, declarations, i, &name)?;
                    members.kinds.push(self.property_kind(stored));
                    members.names.push(name);
                }
                Accessor::Method { operator, index }
            }
            Access::Unknown if target == Target::Slot => return Err(Suppression::UnsafeDispatch),
            Access::Unknown | Access::Storage if (self.type_of)(value) != ENV => {
                let direct = matches!(access, Access::Storage);
                members = self.storage_members(value, target, direct)?;
                if direct { Accessor::Dollar } else { Accessor::Unknown }
            }
            Access::Unknown => {
                members.names = self.environment_names(value)?;
                // Even if dispatch is still lazy, R exposes the active flag
                // without reading a binding. No callable is inferred here.
                for name in &members.names {
                    self.check_deadline()?;
                    let active = self.symbol(name).is_some_and(|symbol|
                        (self.exists)(value, symbol) != 0 && (self.active)(symbol, value) != 0);
                    members.kinds.push(if active { 2 } else { 0 });
                }
                Accessor::Unknown
            }
            Access::Storage => {
                members = self.environment_members(value, self.environment_names(value)?)?;
                Accessor::Dollar
            }
            Access::Lookup { index, sources } => {
                let mut seen = HashSet::new();
                for source in sources {
                    let found = self.exact_members(&source)?;
                    for (name, kind) in found.names.into_iter().zip(found.kinds) {
                        if !seen.insert(name.clone()) { continue; }
                        if members.names.len() >= MAX_NAMES { return Err(Suppression::InspectionLimit); }
                        self.check_deadline()?;
                        members.kinds.push(kind);
                        members.names.push(name);
                    }
                }
                Accessor::Method { operator, index }
            }
        };
        if typed { members.receiver = Some((classes, accessor)); }
        Ok(members)
    }

    pub(super) unsafe fn class_member(&self, value: Sexp, operator: &str, name: &str)
        -> Result<Option<Sexp>, Suppression> {
        let classes = self.classes(value)?;
        match self.class_access(value, &classes, operator)? {
            Access::Empty => Ok(None),
            Access::Slots => {
                if !self.slot_names(value)?.iter().any(|part| part == name) { return Ok(None); }
                Ok(Some(self.attribute(value, name)?))
            }
            Access::Definition { .. } => {
                if !CLASS_PROPERTIES.contains(&name) { return Ok(None); }
                Ok(Some(self.attribute(value, name)?))
            }
            Access::Properties { declarations, .. } => {
                let Some(index) = self.index_of(declarations, name, false)? else { return Ok(None); };
                self.stored_property(value, declarations, index, name)?
                    .map(Some).ok_or(Suppression::UnsafeDispatch)
            }
            Access::Storage => match (self.type_of)(value) {
                ENV => self.binding(value, name),
                VECTOR | EXPRESSION | LIST | LANGUAGE => {
                    let Some(index) = self.index_of(value, name, true)? else { return Ok(None); };
                    self.item(value, index)
                }
                _ => Ok(None),
            },
            Access::Unknown => Err(Suppression::UnsafeDispatch),
            Access::Lookup { sources, .. } => {
                for source in sources {
                    if !source.include_hidden && name.starts_with('.') { continue; }
                    if let Some(member) = self.exact_member(source.storage, name)? {
                        return if source.direct { Ok(Some(member)) } else { Err(Suppression::UnsafeDispatch) };
                    }
                }
                // The fallback may compute a column, call NextMethod, etc.
                Err(Suppression::UnsafeDispatch)
            }
        }
    }

    // Explicit name tests and [[ use exact keys, even for list receivers.
    unsafe fn exact_members(&self, source: &Source) -> Result<Members, Suppression> {
        let value = source.storage;
        if (self.type_of)(value) == VECTOR { return self.vector_members(value, source.direct); }
        let mut names = self.environment_names(value)?;
        if !source.include_hidden { names.retain(|name| !name.starts_with('.')); }
        if source.direct { return self.environment_members(value, names); }
        Ok(Members { kinds: vec![0; names.len()], names, ..Members::empty() })
    }

    unsafe fn exact_member(&self, value: Sexp, name: &str) -> Result<Option<Sexp>, Suppression> {
        if (self.type_of)(value) == ENV { return self.binding(value, name); }
        let Some(index) = self.index_of(value, name, false)? else { return Ok(None); };
        self.item(value, index)
    }

    unsafe fn attribute(&self, value: Sexp, name: &str) -> Result<Sexp, Suppression> {
        let symbol = self.symbol(name).ok_or(Suppression::UnsafeDispatch)?;
        Ok((self.get_attrib)(value, symbol))
    }

    unsafe fn list_size(&self, value: Sexp) -> Result<usize, Suppression> {
        if (self.type_of)(value) != VECTOR { return Err(Suppression::UnsafeDispatch); }
        if (self.altrep)(value) != 0 { return Err(Suppression::UnsafeAltRep); }
        let n = (self.xlength)(value) as usize;
        if n > MAX_NAMES { return Err(Suppression::InspectionLimit); }
        Ok(n)
    }

    // Read the class carried by this instance, including inherited and
    // computed properties. A global class symbol may since have been rebound.
    unsafe fn property_declarations(&self, value: Sexp) -> Result<Option<Sexp>, Suppression> {
        let mut class = self.attribute(value, "_S7_class")?;
        if class == self.nil { class = self.attribute(value, "S7_class")?; }
        if class == self.nil { return Ok(None); }
        if (self.type_of)(class) == ENV && self.classes(class)?.iter().any(|s| s == "S7_class_ref") {
            class = self.binding(class, "class")?.ok_or(Suppression::UnsafeDispatch)?;
        }
        if (self.type_of)(class) != CLOSURE || !self.classes(class)?.iter().any(|s| s == "S7_class") {
            return Err(Suppression::UnsafeDispatch);
        }
        let properties = self.attribute(class, "properties")?;
        self.list_size(properties)?;
        Ok(Some(properties))
    }

    unsafe fn property_kind(&self, stored: Option<Sexp>) -> u8 {
        match stored.map(|v| self.stored_kind(v)) {
            None | Some(0) => 2,
            Some(kind) => kind,
        }
    }

    unsafe fn stored_property(&self, value: Sexp, declarations: Sexp, index: usize, name: &str)
        -> Result<Option<Sexp>, Suppression> {
        let property = self.item(declarations, index)?.ok_or(Suppression::UnsafeDispatch)?;
        // A getter can replace even a stored callable. Check the descriptor
        // layout before reading the corresponding attribute.
        if self.list_size(property)? < 3 || self.name_at(property, 2)?.as_deref() != Some("getter") ||
            self.item(property, 2)? != Some(self.nil) { return Ok(None); }
        let stored = match name {
            "names" | "dim" | "dimnames" | "class" | "tsp" | "comment" | "row.names" => format!("_{name}"),
            _ => name.to_owned(),
        };
        Ok(Some(self.attribute(value, &stored)?))
    }

    // Only read exact call shapes, including argument tags. Symbols compare
    // by R identity. Ignore unrecognized branches without walking their AST.
    unsafe fn call<const N: usize>(&self, expr: Sexp, head: &str, tags: [&str; N]) -> Option<[Sexp; N]> {
        let car = self.car?;
        if (self.type_of)(expr) != LANGUAGE || car(expr) != self.symbol(head)? { return None; }
        let mut node = (self.cdr)(expr);
        let mut args = [self.nil; N];
        for (i, tag) in tags.iter().enumerate() {
            let tag = if tag.is_empty() { self.nil } else { self.symbol(tag)? };
            // Native pipe rewriting can leave language cons cells in the argument spine.
            if !matches!((self.type_of)(node), LIST | LANGUAGE) || (self.tag)(node) != tag { return None; }
            args[i] = car(node);
            node = (self.cdr)(node);
        }
        (node == self.nil).then_some(args)
    }

    unsafe fn symbol_name(&self, expr: Sexp) -> Option<String> {
        if (self.type_of)(expr) != 1 { return None; }
        self.text((self.printname)(expr)).filter(|name| !name.is_empty())
    }

    unsafe fn call_head(&self, expr: Sexp) -> Option<String> {
        if (self.type_of)(expr) != LANGUAGE { return None; }
        self.symbol_name(self.car?(expr))
    }

    unsafe fn logical_literal(&self, expr: Sexp, expected: bool) -> bool {
        (self.type_of)(expr) == LOGICAL && (self.altrep)(expr) == 0 &&
            (self.attrib)(expr) == self.nil && (self.xlength)(expr) == 1 &&
            self.logical_elt.is_some_and(|read| read(expr, 0) == i32::from(expected))
    }

    unsafe fn lexical_binding(&self, mut env: Sexp, name: &str) -> Option<Sexp> {
        for _ in 0..128 {
            if env == self.empty_env || (self.type_of)(env) != ENV { return None; }
            if let Some(value) = self.stored_binding(env, name).ok()? { return Some(value); }
            env = (self.enclosing_env)(env);
        }
        None
    }

    unsafe fn base_bindings(&self, scope: Sexp, names: &[&str]) -> Option<()> {
        for name in names {
            let raw = self.lexical_binding(scope, name)?;
            let base = self.stored_binding(self.base_namespace, name).ok()??;
            if raw != base && self.cached_value(raw)? != self.cached_value(base)? { return None; }
        }
        Some(())
    }

    unsafe fn single_statement(&self, expr: Sexp) -> Sexp {
        self.call(expr, "{", [""]).map_or(expr, |[statement]| statement)
    }

    // A common method binder copies a closure, changes only its enclosing
    // environment to provide the receiver, then returns that same function.
    // Require the full shape before reusing its original argument names.
    unsafe fn preserves_formals(&self, scope: Sexp, helper: &str) -> Option<()> {
        let f = self.cached_value(self.lexical_binding(scope, helper)?)?;
        if (self.type_of)(f) != CLOSURE { return None; }
        let [function, receiver]: [String; 2] = self.function_arguments(f).ok()?.names.try_into().ok()?;
        let function = self.symbol(&function)?;
        let receiver = self.symbol(&receiver)?;
        let [create, bind, set, result] = self.call(self.body?(f), "{", [""; 4])?;
        let [local, init] = self.call(create, "<-", [""; 2])?;
        self.symbol_name(local)?;
        let [parent] = self.call(init, "new.env", ["parent"])?;
        let [field, object] = self.call(bind, "<-", [""; 2])?;
        let [target, key] = self.call(field, "$", [""; 2])?;
        self.symbol_name(key)?;
        let [dest, source] = self.call(set, "<-", [""; 2])?;
        if local == function || local == receiver || target != local || object != receiver ||
            source != local || result != function || self.call(parent, "environment", [""])? != [function] ||
            self.call(dest, "environment", [""])? != [function] { return None; }
        self.base_bindings(self.closure_env?(f), &["{", "<-", "new.env", "environment", "$<-", "environment<-"])
    }

    // Local aliases are useful only for a membership test. Recognize
    // assignments to name sets, rejecting writes to either input.
    unsafe fn lookup_body(&self, body: Sexp, scope: Sexp, object: Sexp, key: Sexp)
        -> Option<(Vec<(Sexp, Sexp)>, Sexp)> {
        let mut aliases = Vec::new();
        self.base_bindings(scope, &["{"])?;
        if self.call_head(body).as_deref() != Some("{") { return Some((aliases, body)); }
        let mut node = (self.cdr)(body);
        for _ in 0..MAX_DEPTH {
            if !matches!((self.type_of)(node), LIST | LANGUAGE) || (self.tag)(node) != self.nil { return None; }
            let statement = self.car?(node);
            node = (self.cdr)(node);
            if node == self.nil { return Some((aliases, statement)); }
            let Some([var, expr]) = self.call(statement, "<-", [""; 2]) else {
                // Accept a package's leading key validation only when both
                // functions resolve to stored namespace closures.
                let assertion = self.call_head(statement)?;
                let [predicate] = self.call(statement, &assertion, [""])?;
                let test = self.call_head(predicate)?;
                if !aliases.is_empty() || !assertion.starts_with("assert") || !test.starts_with("is.") ||
                    self.call(predicate, &test, [""])? != [key] { return None; }
                self.namespace_info(scope)?;
                for name in [assertion, test] {
                    let helper = self.stored_function(scope, &name).ok()??;
                    if (self.type_of)(helper) != CLOSURE { return None; }
                    self.namespace_info(self.closure_env?(helper))?;
                }
                continue;
            };
            self.base_bindings(scope, &["<-"])?;
            self.symbol_name(var)?;
            if var == object || var == key || aliases.iter().any(|(prior, _)| *prior == var) { return None; }
            // Further dispatch may refer to additional name sets. Never
            // derive methods from a filtered set or run its filter.
            let source = if let Some([source, exclude]) = self.call(expr, "setdiff", [""; 2]) {
                self.symbol_name(exclude)?;
                self.base_bindings(scope, &["setdiff"])?;
                source
            } else { expr };
            if let Some([table]) = self.call(source, "names", [""]) {
                self.symbol_name(table)?;
            } else if self.call(source, "ls", [""]).is_none() &&
                self.call(source, "ls", ["", "all.names"]).is_none() { return None; }
            aliases.push((var, expr));
        }
        None
    }

    // A read is either direct or returned by a verified closure binder.
    unsafe fn lookup_read(&self, scope: Sexp, object: Sexp, key: Sexp, lookup: Sexp) -> Option<Sexp> {
        if let Some([assign, wrap]) = self.call(lookup, "{", [""; 2]) {
            let [local, read] = self.call(assign, "<-", [""; 2])?;
            self.symbol_name(local)?;
            let helper = self.call_head(wrap)?;
            if local == key || local == object || self.symbol(&helper)? == local ||
                self.call(wrap, &helper, [""; 2])? != [local, object] { return None; }
            self.base_bindings(scope, &["<-"])?;
            self.preserves_formals(scope, &helper)?;
            Some(read)
        } else { Some(self.single_statement(lookup)) }
    }

    unsafe fn lookup_storage(&self, value: Sexp, scope: Sexp, object: Sexp, key: Sexp,
        aliases: &[(Sexp, Sexp)], symbol: Sexp) -> Option<Sexp> {
        if symbol == key || alias_value(aliases, symbol) != symbol { return None; }
        let storage = if symbol == object { value } else {
            self.cached_value(self.lexical_binding(scope, &self.symbol_name(symbol)?)?)?
        };
        match (self.type_of)(storage) {
            ENV if !self.custom_database(storage).ok()? => Some(storage),
            VECTOR if (self.altrep)(storage) == 0 => Some(storage),
            _ => None,
        }
    }

    // Follow only a bounded chain of exact membership tests in dispatch
    // order. An opaque fallback ends the chain. Its body is never traversed.
    unsafe fn lookup_branches(&self, value: Sexp, method: Sexp, index: usize) -> Option<Access> {
        let scope = self.closure_env?(method);
        let formals = self.function_arguments(method).ok()?.names;
        if formals.len() != 2 && !(formals.len() == 3 && formals[2] == "...") { return None; }
        let object = self.symbol(&formals[0])?;
        let key = self.symbol(&formals[1])?;
        let (aliases, mut branch) = self.lookup_body(self.body?(method), scope, object, key)?;
        let mut sources = Vec::new();
        for _ in 0..MAX_DEPTH {
            let (test, read, next) = if let Some([test, yes, no]) = self.call(branch, "if", [""; 3]) {
                (Some(test), yes, Some(no))
            } else if let Some([test, yes]) = self.call(branch, "if", [""; 2]) {
                (Some(test), yes, None)
            } else { (None, branch, None) };
            let read = self.lookup_read(scope, object, key, read);
            let (symbol, include_hidden, names) = if let Some(test) = test {
                if self.base_bindings(scope, &["if", "%in%"]).is_none() { break; }
                let Some([needle, set]) = self.call(test, "%in%", [""; 2]) else { break; };
                if needle != key { break; }
                let fields = alias_value(&aliases, set);
                if let Some([table]) = self.call(fields, "names", [""]) {
                    (table, true, true)
                } else if let Some([table, all]) = self.call(fields, "ls", ["", "all.names"]) {
                    if !self.logical_literal(all, true) { break; }
                    (table, true, false)
                } else if let Some([table]) = self.call(fields, "ls", [""]).or_else(|| self.call(fields, "ls", ["envir"])) {
                    (table, false, false)
                } else { break; }
            } else {
                let Some(read) = read else { break; };
                if let Some([table, _]) = self.call(read, "[[", [""; 2]) {
                    (table, true, false)
                } else if let Some([_, table, _]) = self.call(read, "get", ["", "envir", "inherits"]) {
                    (table, true, false)
                } else { break; }
            };
            let Some(storage) = self.lookup_storage(value, scope, object, key, &aliases, symbol) else { break; };
            if names {
                if self.base_bindings(scope, &["names"]).is_none() ||
                    !self.ordinary_s3_dispatch(scope, storage, "names", false).ok()? { break; }
            } else if test.is_some() && ((self.type_of)(storage) != ENV ||
                self.base_bindings(scope, &["ls"]).is_none()) { break; }
            let direct = read.is_some_and(|read| self.direct_read(storage, scope, read, symbol, key, test.is_some()));
            if !direct && test.is_none() { break; }
            sources.push(Source { storage, include_hidden, direct });
            let Some(no) = next else { break; };
            branch = self.single_statement(no);
        }
        sources.iter().any(|source| source.direct).then_some(Access::Lookup { index, sources })
    }

    unsafe fn direct_read(&self, value: Sexp, scope: Sexp, getter: Sexp, object: Sexp,
        key: Sexp, known_local: bool) -> bool {
        if self.call(getter, "[[", [""; 2]) == Some([object, key]) {
            return self.base_bindings(scope, &["[["]).is_some() &&
                self.ordinary_s3_dispatch(scope, value, "[[", false).unwrap_or(false);
        }
        (self.type_of)(value) == ENV &&
            ((known_local && self.call(getter, "get", [""; 2]) == Some([key, object])) ||
            self.call(getter, "get", ["", "envir", "inherits"]).is_some_and(|[name, env, inherits]|
                name == key && env == object && self.logical_literal(inherits, false))) &&
            self.base_bindings(scope, &["get"]).is_some()
    }

    unsafe fn namespace_info(&self, scope: Sexp) -> Option<(Sexp, Sexp, String)> {
        let info = self.binding(scope, ".__NAMESPACE__.").ok()??;
        if (self.type_of)(info) != ENV { return None; }
        let spec = self.binding(info, "spec").ok()??;
        if (self.type_of)(spec) != STRING || (self.altrep)(spec) != 0 || (self.xlength)(spec) < 1 {
            return None;
        }
        let name = self.text((self.string_elt)(spec, 0))?;
        (self.binding(self.namespace_registry, &name).ok()? == Some(scope)).then_some((info, spec, name))
    }
}
