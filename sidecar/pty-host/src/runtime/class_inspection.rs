// Shared class and accessor resolution for member lists, traversal and
// callable inspection. Every SEXP here is borrowed for one guarded request.
use super::*;

struct S3Method {
    index: usize,
    value: Sexp,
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
enum Source {
    Table { storage: Sexp, include_hidden: bool, direct: bool },
    // The primitive $ fallback also allows unique partial matches on lists.
    Dollar,
}

enum NameSet {
    Names(Sexp),
    Bindings { table: Sexp, include_hidden: bool },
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
            Ok(Some(selected)) => selected,
            Err(Suppression::UnsafeDispatch) => return Ok(Access::Unknown),
            Err(reason) => return Err(reason),
        };
        let S3Method { index, value: method } = selected;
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
        // NextMethod resumes dispatch after the selected class. Only a verified
        // end of the class chain (including $.default) exposes raw storage.
        let mut sources = Vec::new();
        let mut current = method;
        let mut remaining = &classes[index + 1..];
        for _ in 0..MAX_DEPTH {
            let delegation = self.lookup_branches(value, current, &mut sources);
            if slot || delegation.is_none() { break; }
            match self.s3_method(remaining, "$") {
                Ok(Some(next)) => {
                    current = next.value;
                    remaining = &remaining[next.index + 1..];
                }
                Ok(None) => { sources.push(Source::Dollar); break; }
                Err(_) => break,
            }
        }
        Ok(if sources.iter().any(|s| matches!(s, Source::Dollar | Source::Table { direct: true, .. })) {
            Access::Lookup { index, sources }
        } else { Access::Unknown })
    }

    // At a console call site R checks the global method before the base
    // registry for each class. A child registration beats a global parent.
    // Resolve only the winning binding, leaving masked promises untouched.
    unsafe fn s3_method(&self, classes: &[String], operator: &str) -> Result<Option<S3Method>, Suppression> {
        let mut selected = None;
        let mut attached = false;
        self.check_s3_methods(self.global, classes, operator, |index, env, symbol, registered| {
            if selected.is_some_and(|(prior, _, _)| index >= prior) { return Ok(true); }
            if env != self.global && !registered {
                // An attached namesake alone cannot prove dispatch or storage.
                attached = true;
                return Ok(true);
            }
            if !registered && (self.active)(symbol, env) == 0 {
                if let Some(value) = self.cached_value((self.find)(env, symbol)) {
                    if !matches!((self.type_of)(value), CLOSURE | SPECIAL | BUILTIN) { return Ok(true); }
                }
            }
            selected = Some((index, env, symbol));
            Ok(true)
        })?;
        let Some((index, env, symbol)) = selected else {
            return if attached { Err(Suppression::UnsafeDispatch) } else { Ok(None) };
        };
        if index == classes.len() || (self.active)(symbol, env) != 0 { return Err(Suppression::UnsafeDispatch); }
        let raw = (self.find)(env, symbol);
        let value = match self.cached_value(raw) {
            Some(value) => value,
            None if env != self.global => self.registered_target(raw)?.ok_or(Suppression::UnsafeDispatch)?,
            None => return Err(Suppression::UnsafeDispatch),
        };
        if (self.type_of)(value) != CLOSURE { return Err(Suppression::UnsafeDispatch); }
        Ok(Some(S3Method { index, value }))
    }

    pub(super) unsafe fn scalar_text(&self, value: Sexp) -> Option<String> {
        if (self.type_of)(value) != STRING || (self.altrep)(value) != 0 || (self.xlength)(value) != 1 {
            return None;
        }
        self.text((self.string_elt)(value, 0)).filter(|name| !name.is_empty())
    }

    // R's methods package can already have a class definition in .classTable
    // while its namespace binding is still lazy. Match both name and package,
    // including when several packages define classes with the same name.
    unsafe fn cached_class(&self, name: &str, package: &str) -> Option<Sexp> {
        let methods = self.binding(self.namespace_registry, "methods").ok()??;
        if (self.type_of)(methods) != ENV { return None; }
        let table = self.binding(methods, ".classTable").ok()??;
        if (self.type_of)(table) != ENV { return None; }
        let mut def = self.binding(table, name).ok()??;
        if (self.type_of)(def) == VECTOR {
            self.list_size(def).ok()?;
            let index = self.index_of(def, package, false).ok()??;
            def = self.item(def, index).ok()??;
        }
        ((self.type_of)(def) == S4 &&
            self.scalar_text(self.attribute(def, "package").ok()?).as_deref() == Some(package)).then_some(def)
    }

    // Basic S4 extensions store their data in the object itself. Attributes
    // omit .Data and may include storage details such as a matrix's dim.
    pub(super) unsafe fn declared_slots(&self, value: Sexp) -> Result<Vec<String>, Suppression> {
        let class = (self.get_attrib)(value, self.class);
        let name = self.scalar_text(class).ok_or(Suppression::InspectionLimit)?;
        let package = self.scalar_text(self.attribute(class, "package")?).ok_or(Suppression::InspectionLimit)?;
        let definition = if let Some(def) = self.cached_class(&name, &package) { def } else {
            let env = if package == ".GlobalEnv" { self.global } else {
                self.binding(self.namespace_registry, &package)?
                    .filter(|env| (self.type_of)(*env) == ENV).ok_or(Suppression::InspectionLimit)?
            };
            self.binding(env, &format!(".__C__{name}"))?.ok_or(Suppression::InspectionLimit)?
        };
        if (self.type_of)(definition) != S4 ||
            self.scalar_text(self.attribute(definition, "className")?) != Some(name) ||
            self.scalar_text(self.attribute(definition, "package")?) != Some(package) {
            return Err(Suppression::InspectionLimit);
        }
        let slots = self.attribute(definition, "slots")?;
        let count = self.list_size(slots)?;
        let names = self.vector_members(slots, false)?.names;
        if names.len() != count { return Err(Suppression::InspectionLimit); }
        Ok(names)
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
                for name in self.slot_names(value)? {
                    let stored = if name == ".Data" { self.nil } else { self.attribute(value, &name)? };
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
            Access::Unknown if (self.type_of)(value) != ENV => {
                members = self.storage_members(value, target, false)?;
                Accessor::Unknown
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
                members = self.stored_members(value, true, true)?;
                Accessor::Dollar
            }
            Access::Lookup { index, sources } => {
                let mut seen = HashSet::new();
                for source in sources {
                    let (storage, include_hidden, direct) = match source {
                        Source::Dollar => (value, true, true),
                        Source::Table { storage, include_hidden, direct } => (storage, include_hidden, direct),
                    };
                    let found = self.stored_members(storage, include_hidden, direct)?;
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
                // Extracting the implicit data part would require an R method.
                if name == ".Data" { return Err(Suppression::UnsafeDispatch); }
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
            Access::Storage => self.stored_member(value, name, true),
            Access::Unknown => Err(Suppression::UnsafeDispatch),
            Access::Lookup { sources, .. } => {
                for source in sources {
                    let Source::Table { storage, include_hidden, direct } = source else {
                        return self.stored_member(value, name, true);
                    };
                    if !include_hidden && name.starts_with('.') { continue; }
                    if let Some(member) = self.stored_member(storage, name, false)? {
                        return if direct { Ok(Some(member)) } else { Err(Suppression::UnsafeDispatch) };
                    }
                }
                // An unverified fallback may compute the result.
                Err(Suppression::UnsafeDispatch)
            }
        }
    }

    pub(super) unsafe fn stored_members(&self, value: Sexp, include_hidden: bool, direct: bool)
        -> Result<Members, Suppression> {
        if (self.type_of)(value) != ENV { return self.storage_members(value, Target::Dollar, direct); }
        let mut names = self.environment_names(value)?;
        if !include_hidden { names.retain(|name| !name.starts_with('.')); }
        if direct { return self.environment_members(value, names); }
        Ok(Members { kinds: vec![0; names.len()], names, ..Members::empty() })
    }

    // Only primitive $ permits unique partial matches. Environment bindings,
    // explicit name tests and [[ always use exact keys.
    pub(super) unsafe fn stored_member(&self, value: Sexp, name: &str, partial: bool)
        -> Result<Option<Sexp>, Suppression> {
        match (self.type_of)(value) {
            ENV => self.binding(value, name),
            VECTOR | EXPRESSION | LIST | LANGUAGE => {
                let Some(index) = self.index_of(value, name, partial)? else { return Ok(None); };
                self.item(value, index)
            }
            _ => Ok(None),
        }
    }

    pub(super) unsafe fn attribute(&self, value: Sexp, name: &str) -> Result<Sexp, Suppression> {
        let symbol = self.symbol(name).ok_or(Suppression::UnsafeDispatch)?;
        if symbol == self.names { return self.vector_names(value); }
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
        // A getter can replace even a stored callable. Require an explicit
        // NULL getter in the descriptor before inspecting any storage.
        self.list_size(property)?;
        let Some(getter) = self.index_of(property, "getter", false)? else { return Ok(None); };
        if self.item(property, getter)? != Some(self.nil) { return Ok(None); }
        // S7 escapes only R's special attributes. An unrelated _name
        // attribute cannot override the declared property name.
        let stored = match name {
            "names" | "dim" | "dimnames" | "class" | "tsp" | "comment" | "row.names" => format!("_{name}"),
            _ => name.to_owned(),
        };
        Ok(Some(self.attribute(value, &stored)?))
    }

    // Only read exact call shapes, including argument tags. Symbols compare
    // by R identity. Ignore unrecognized branches without walking their AST.
    unsafe fn call<const N: usize>(&self, expr: Sexp, head: &str, tags: [&str; N]) -> Option<[Sexp; N]> {
        if (self.type_of)(expr) != LANGUAGE || self.car?(expr) != self.symbol(head)? { return None; }
        self.call_args(expr, tags)
    }

    // A qualified call bypasses a local namesake, but :: itself may be masked.
    // Check the stored syntax and binding identities without resolving exports.
    unsafe fn base_call<const N: usize>(&self, scope: Sexp, expr: Sexp, name: &str, tags: [&str; N])
        -> Option<[Sexp; N]> {
        if (self.type_of)(expr) != LANGUAGE { return None; }
        let head = self.car?(expr);
        let expected = self.symbol(name)?;
        let binding = if head == expected { name } else {
            if self.call(head, "::", [""; 2])? != [self.symbol("base")?, expected] { return None; }
            "::"
        };
        let args = self.call_args(expr, tags)?;
        self.base_bindings(scope, &[binding])?;
        Some(args)
    }

    unsafe fn call_args<const N: usize>(&self, expr: Sexp, tags: [&str; N]) -> Option<[Sexp; N]> {
        let car = self.car?;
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

    // Only peel one-expression wrappers in return position. An assignment,
    // another statement or a masked wrapper can change the returned value.
    unsafe fn tail_expression(&self, scope: Sexp, mut expr: Sexp) -> Option<Sexp> {
        for _ in 0..MAX_DEPTH {
            if let Some([inner]) = self.call(expr, "{", [""]) {
                // lookup_body already verified the brace binding in this scope.
                expr = inner;
            } else if let Some([inner]) = self.base_call(scope, expr, "return", [""])
                .or_else(|| self.base_call(scope, expr, "(", [""])) {
                expr = inner;
            } else { return Some(expr); }
        }
        None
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

    // A local alias and an inline membership test must describe the same
    // set of names. Only ls() filters hidden environment bindings.
    unsafe fn name_set(&self, scope: Sexp, expr: Sexp) -> Option<NameSet> {
        if let Some([table]) = self.base_call(scope, expr, "names", [""]) {
            return Some(NameSet::Names(table));
        }
        for tag in ["", "envir"] {
            if let Some([table]) = self.base_call(scope, expr, "ls", [tag]) {
                return Some(NameSet::Bindings { table, include_hidden: false });
            }
            if let Some([table, all]) = self.base_call(scope, expr, "ls", [tag, "all.names"]) {
                let include_hidden = self.logical_literal(all, true);
                if !include_hidden && !self.logical_literal(all, false) { return None; }
                return Some(NameSet::Bindings { table, include_hidden });
            }
        }
        None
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
            let table = match self.name_set(scope, source)? {
                NameSet::Names(table) | NameSet::Bindings { table, .. } => table,
            };
            self.symbol_name(table)?;
            aliases.push((var, expr));
        }
        None
    }

    // A read is either direct or returned by a verified closure binder.
    unsafe fn lookup_read(&self, scope: Sexp, object: Sexp, key: Sexp, lookup: Sexp) -> Option<Sexp> {
        let lookup = self.tail_expression(scope, lookup)?;
        if let Some([assign, wrap]) = self.call(lookup, "{", [""; 2]) {
            let [local, read] = self.call(assign, "<-", [""; 2])?;
            self.symbol_name(local)?;
            let helper = self.call_head(wrap)?;
            if local == key || local == object || self.symbol(&helper)? == local ||
                self.call(wrap, &helper, [""; 2])? != [local, object] { return None; }
            self.base_bindings(scope, &["<-"])?;
            self.preserves_formals(scope, &helper)?;
            Some(read)
        } else { Some(lookup) }
    }

    // unclass(list) preserves stored keys and values but bypasses S3 dispatch
    // for the operation on that copy. Never construct the copy in live R.
    unsafe fn table_symbol(&self, scope: Sexp, expr: Sexp) -> Option<(Sexp, bool)> {
        if (self.type_of)(expr) == 1 { return Some((expr, false)); }
        let [symbol] = self.base_call(scope, expr, "unclass", [""])?;
        self.symbol_name(symbol)?;
        Some((symbol, true))
    }

    // Both primitives default to exact key matching. Only .subset2 bypasses
    // dispatch on a classed table. Never evaluate an index or exact argument.
    unsafe fn exact_index(&self, scope: Sexp, read: Sexp, key: Sexp) -> Option<(Sexp, bool)> {
        for op in ["[[", ".subset2"] {
            let [table, index] = if let Some(args) = self.base_call(scope, read, op, [""; 2]) {
                args
            } else if let Some([table, index, exact]) = self.base_call(scope, read, op, ["", "", "exact"])
                .or_else(|| self.base_call(scope, read, op, ["", "exact", ""])
                    .map(|[table, exact, index]| [table, index, exact])) {
                if !self.logical_literal(exact, true) { return None; }
                [table, index]
            } else { continue; };
            return (index == key).then_some((table, op == ".subset2"));
        }
        None
    }

    unsafe fn lookup_storage(&self, value: Sexp, scope: Sexp, object: Sexp, key: Sexp,
        aliases: &[(Sexp, Sexp)], symbol: Sexp) -> Option<Sexp> {
        if symbol == key || alias_value(aliases, symbol) != symbol { return None; }
        let storage = if symbol == object { value } else {
            self.cached_value(self.lexical_binding(scope, &self.symbol_name(symbol)?)?)?
        };
        match (self.type_of)(storage) {
            ENV if !self.custom_database(storage).ok()? => Some(storage),
            VECTOR | EXPRESSION | LIST | LANGUAGE if (self.altrep)(storage) == 0 => Some(storage),
            _ => None,
        }
    }

    // Append exact membership tests in dispatch order. Return Some only for
    // an unchanged tail call to base NextMethod, allowing a later class.
    unsafe fn lookup_branches(&self, value: Sexp, method: Sexp, sources: &mut Vec<Source>) -> Option<()> {
        let scope = self.closure_env?(method);
        let formals = self.function_arguments(method).ok()?.names;
        if formals.len() != 2 && !(formals.len() == 3 && formals[2] == "...") { return None; }
        let object = self.symbol(&formals[0])?;
        let key = self.symbol(&formals[1])?;
        let (aliases, mut branch) = self.lookup_body(self.body?(method), scope, object, key)?;
        for _ in sources.len()..MAX_DEPTH {
            branch = self.tail_expression(scope, branch)?;
            if self.base_call(scope, branch, "NextMethod", []).is_some() ||
                self.base_call(scope, branch, "NextMethod", [""])
                    .or_else(|| self.base_call(scope, branch, "NextMethod", ["generic"]))
                    .is_some_and(|[op]| self.scalar_text(op).as_deref() == Some("$")) {
                return Some(());
            }
            let (test, read, next) = if let Some([test, yes, no]) = self.call(branch, "if", [""; 3]) {
                (Some(test), yes, Some(no))
            } else if let Some([test, yes]) = self.call(branch, "if", [""; 2]) {
                (Some(test), yes, None)
            } else { (None, branch, None) };
            let read = self.lookup_read(scope, object, key, read);
            let indexed = read.and_then(|expr| self.exact_index(scope, expr, key));
            let get = read.and_then(|expr| self.get_table(scope, expr, key, test.is_some()));
            let (symbol, include_hidden, names) = if let Some(test) = test {
                if self.base_bindings(scope, &["if", "%in%"]).is_none() { break; }
                let Some([needle, set]) = self.call(test, "%in%", [""; 2]) else { break; };
                if needle != key { break; }
                match self.name_set(scope, alias_value(&aliases, set))? {
                    NameSet::Names(table) => (table, true, true),
                    NameSet::Bindings { table, include_hidden } => (table, include_hidden, false),
                }
            } else {
                (indexed.map(|(table, _)| table).or(get)?, true, false)
            };
            let (symbol, unclassed) = self.table_symbol(scope, symbol)?;
            let Some(storage) = self.lookup_storage(value, scope, object, key, &aliases, symbol) else { break; };
            if unclassed && ((self.type_of)(storage) != VECTOR || (self.is_s4)(storage) != 0) { break; }
            if names {
                if !unclassed && !self.ordinary_s3_dispatch(scope, storage, "names", false).ok()? { break; }
            } else if test.is_some() && (self.type_of)(storage) != ENV { break; }
            let direct = if let Some((table, bypass)) = indexed {
                self.table_symbol(scope, table).is_some_and(|(target, unclassed)| {
                    if target != symbol || (self.is_s4)(storage) != 0 { return false; }
                    if unclassed { return (self.type_of)(storage) == VECTOR; }
                    bypass || self.ordinary_s3_dispatch(scope, storage, "[[", false).unwrap_or(false)
                })
            } else {
                (self.type_of)(storage) == ENV && get == Some(symbol)
            };
            if !direct && test.is_none() { break; }
            sources.push(Source::Table { storage, include_hidden, direct });
            let Some(no) = next else { break; };
            branch = no;
        }
        None
    }

    // With inherited lookup, the membership test must prove the key is local.
    unsafe fn get_table(&self, scope: Sexp, expr: Sexp, key: Sexp, known_local: bool) -> Option<Sexp> {
        for tag in ["", "envir"] {
            if known_local {
                if let Some([name, table]) = self.base_call(scope, expr, "get", ["", tag]) {
                    return (name == key).then_some(table);
                }
            }
            if let Some([name, table, inherits]) = self.base_call(scope, expr, "get", ["", tag, "inherits"]) {
                return (name == key && self.logical_literal(inherits, false)).then_some(table);
            }
        }
        None
    }

    unsafe fn namespace_info(&self, scope: Sexp) -> Option<()> {
        let info = self.binding(scope, ".__NAMESPACE__.").ok()??;
        if (self.type_of)(info) != ENV { return None; }
        let spec = self.binding(info, "spec").ok()??;
        if (self.type_of)(spec) != STRING || (self.altrep)(spec) != 0 || (self.xlength)(spec) < 1 {
            return None;
        }
        let name = self.text((self.string_elt)(spec, 0))?;
        (self.binding(self.namespace_registry, &name).ok()? == Some(scope)).then_some(())
    }
}
